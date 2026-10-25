// src/stores/orgStore.ts — the signed-in user's organizations, their invitation inbox, and
// membership checks for org pages.
//
// Session safety (docs/plans/auth-session-race.md): every request runs in sessionBound(), so an
// answer that arrives after a logout / new login is dropped (SessionChangedError) and never
// written into the next session; the whole state is reset when the session epoch changes
// (setupOrgStoreSubscribers). A 403 from an /organizations/{id}/… endpoint re-checks that
// membership (the role may have changed, or the membership ended), and so does a 404
// "Organization not found." from one (the server's answer to someone who is no longer a member);
// a 404 for a task or issue that is gone does not.
//
// Errors of user actions (create, join, accept, …) are thrown to the caller, which shows them
// inline (apiErrorMessage). SessionChangedError must be ignored by callers.

import { defineStore } from "pinia";
import { watch } from "vue";
import { sessionBound, useAuthStore } from "./authStore";
import { orgService } from "@/services/orgService";
import { onForbidden, onOrganizationNotFound } from "@/services/apiService";
import { apiErrorMessage, httpStatus, isSessionChangedError } from "@/lib/apiErrors";
import type { MembershipCheck } from "@/lib/orgAccess";
import { applyOrgListEvent, type OrgEvent } from "@/lib/orgEvents";
import type {
  CreateOrganizationInput,
  Invitation,
  Membership,
  OrgRole,
  Organization,
  SelectableMember,
} from "@/types/org";

export const ORGS_LOAD_ERROR = "Couldn't load your organizations.";

/** Accept/decline an invitation by its id (inbox) or by the token of the email link. */
export type InvitationRef = { id: string } | { token: string };

const byName = (a: Organization, b: Organization) =>
  a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

const sameId = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

// Request bookkeeping (not reactive state), keyed by the session epoch so a new session never
// joins a request of the previous one.
let mineRequest: { epoch: number; promise: Promise<void> } | null = null;
/** Local list changes (create, join, accept, decline, leave, removal); a list load that started before one is outdated. */
let localChanges = 0;
const membershipRequests = new Map<string, { epoch: number; promise: Promise<MembershipCheck> }>();
const selectableRequests = new Map<string, { epoch: number; promise: Promise<SelectableMember[]> }>();

/**
 * Told about a membership that is gone. `message` is what to tell the user (a live event: "You were
 * removed from Acme."); without one, the page says "You're not a member of that organization."
 * Return `true` when the user was told (OrgLayout of that org: toast + /orgs); anything else
 * means "not told".
 */
type MembershipLostListener = (orgId: string, message?: string) => unknown;
const membershipLostListeners = new Set<MembershipLostListener>();

/**
 * Be told when a membership turns out to be gone (a re-check after a 403, a list reload that no
 * longer has the org, or a live event): OrgLayout uses it to leave the org's pages, the live
 * updates (useOrgLive) to drop the org's data. Returns the unsubscribe function.
 */
export function onMembershipLost(listener: MembershipLostListener): () => void {
  membershipLostListeners.add(listener);
  return () => membershipLostListeners.delete(listener);
}

/** Tell every listener; true when one of them told the user. */
function notifyMembershipLost(orgId: string, message?: string): boolean {
  let told = false;
  for (const listener of [...membershipLostListeners]) {
    try {
      if (listener(orgId, message) === true) told = true;
    } catch (error) {
      console.error("Membership listener failed:", error);
    }
  }
  return told;
}

let invitationsSeq = 0;
/** Orgs this tab is leaving or deleting right now (their live "left"/"deleted" echo is this page's own). */
const exiting = new Set<string>();

/** 404 (and a 403 that reached a membership check) means "not a member". */
function isMissing(error: unknown): boolean {
  const status = httpStatus(error);
  return status === 404 || status === 403;
}

export const useOrgStore = defineStore("orgs", {
  state: () => ({
    /** Active memberships, by name. */
    orgs: [] as Organization[],
    /** Inbox: pending, unexpired invitations to my email. */
    invitations: [] as Invitation[],
    /** The list has been loaded in this session. */
    loaded: false,
    isLoading: false,
    loadError: null as string | null,
    /** Assignable members per org (O/A), cached for the session. */
    selectable: {} as Record<string, SelectableMember[]>,
  }),

  getters: {
    orgById:
      (state) =>
      (orgId: string | null | undefined): Organization | undefined =>
        orgId ? state.orgs.find((o) => sameId(o.id, orgId)) : undefined,
    roleIn(): (orgId: string | null | undefined) => OrgRole | null {
      return (orgId) => this.orgById(orgId)?.myRole ?? null;
    },
    pendingInvitationCount: (state) => state.invitations.length,
  },

  actions: {
    /** Forget everything (the session changed). */
    reset() {
      this.orgs = [];
      this.invitations = [];
      this.loaded = false;
      this.isLoading = false;
      this.loadError = null;
      this.selectable = {};
      mineRequest = null;
      membershipRequests.clear();
      selectableRequests.clear();
    },

    /**
     * My organizations + invitation inbox. One request at a time per session (callers share the
     * one in flight). Fired after sign-in; pages may call it again to refresh.
     */
    loadMine(): Promise<void> {
      const auth = useAuthStore();
      if (!auth.isAuthenticated) return Promise.resolve();
      const epoch = auth.sessionEpoch;
      if (mineRequest && mineRequest.epoch === epoch) return mineRequest.promise;

      const changesAtStart = localChanges;
      const knownAtStart = new Set(this.orgs.map((o) => o.id.toLowerCase()));
      let outdated = false;
      const run = async () => {
        this.isLoading = true;
        try {
          const [orgs, invitations] = await Promise.allSettled([
            sessionBound(() => orgService.getMyOrganizations()),
            sessionBound(() => orgService.getMyInvitations()),
          ]);
          if (auth.sessionEpoch !== epoch) return;
          // Created/joined/accepted/left meanwhile: this answer predates it. Keep the local state
          // and ask again (below) instead of dropping the change from the lists.
          if (localChanges !== changesAtStart) {
            outdated = true;
            return;
          }
          if (orgs.status === "fulfilled") {
            const before = this.orgs;
            const listed = (id: string) => orgs.value.some((o) => sameId(o.id, id));
            // An org confirmed by a membership check after this request left (OrgLayout opening
            // it) is newer than this answer: keep it.
            const newer = before.filter((o) => !knownAtStart.has(o.id.toLowerCase()) && !listed(o.id));
            this.orgs = [...orgs.value, ...newer].sort(byName);
            this.loaded = true;
            this.loadError = null;
            // An org I listed is gone from the server's list (removed or deleted while offline, left
            // in another tab): its pages and data must not stay up as if nothing happened.
            for (const lost of before.filter((o) => knownAtStart.has(o.id.toLowerCase()) && !listed(o.id))) {
              this.removeLocal(lost.id);
              notifyMembershipLost(lost.id);
            }
          } else if (!isSessionChangedError(orgs.reason)) {
            this.loadError = apiErrorMessage(orgs.reason, ORGS_LOAD_ERROR);
          }
          if (invitations.status === "fulfilled") {
            this.invitations = invitations.value.filter((i) => i.status === "Pending");
          }
        } finally {
          if (auth.sessionEpoch === epoch) this.isLoading = false;
        }
      };

      const promise: Promise<void> = run()
        .finally(() => {
          if (mineRequest?.promise === promise) mineRequest = null;
        })
        .then(() => (outdated && auth.sessionEpoch === epoch ? this.loadMine() : undefined));
      mineRequest = { epoch, promise };
      return promise;
    },

    /**
     * Is the signed-in user an active member of `orgId`? The cached list answers first (when it
     * knows my role), else `GET …/members/me`. Never throws:
     * - "active"  — the org (with my role) is in `orgs`;
     * - "missing" — never joined, left, removed, or no such org (404); dropped from `orgs`;
     * - "error"   — network/server trouble (or the session changed): show Retry;
     * - "signed-out" — no session (it just ended): nothing is checked, dropped or reported.
     */
    ensureMembership(orgId: string): Promise<MembershipCheck> {
      if (this.orgById(orgId)?.myRole) return Promise.resolve("active");
      return this.checkMembership(orgId);
    },

    /**
     * Re-check a membership with the server (after a 403, or a 404 "Organization not found."):
     * updates my role or drops the org.
     */
    refreshMembership(orgId: string): Promise<MembershipCheck> {
      return this.checkMembership(orgId);
    },

    /** Shared by ensureMembership/refreshMembership: one check per org at a time. */
    checkMembership(orgId: string): Promise<MembershipCheck> {
      const auth = useAuthStore();
      // Signed out says nothing about the membership: "missing" here would toast "You're not a
      // member" and leave for /orgs, cancelling the session-end redirect to the login page.
      if (!auth.isAuthenticated) return Promise.resolve("signed-out");
      const epoch = auth.sessionEpoch;
      const key = orgId.toLowerCase();
      const pending = membershipRequests.get(key);
      if (pending && pending.epoch === epoch) return pending.promise;

      const run = async (): Promise<MembershipCheck> => {
        let membership: Membership;
        try {
          membership = await sessionBound(() => orgService.getMyMembership(orgId));
        } catch (error) {
          if (isSessionChangedError(error)) return "error";
          if (isMissing(error)) {
            this.handleMembershipLost(orgId);
            return "missing";
          }
          return "error";
        }
        if (membership.status !== "Active") {
          this.handleMembershipLost(orgId);
          return "missing";
        }

        const cached = this.orgById(orgId);
        if (cached) {
          this.setRole(cached.id, membership.role);
          return "active";
        }
        try {
          const org = await sessionBound(() => orgService.getOrganization(orgId));
          this.upsertLocal({ ...org, myRole: org.myRole ?? membership.role });
          return "active";
        } catch (error) {
          if (isSessionChangedError(error)) return "error";
          if (isMissing(error)) {
            this.handleMembershipLost(orgId);
            return "missing";
          }
          return "error";
        }
      };

      const promise = run().finally(() => {
        if (membershipRequests.get(key)?.promise === promise) membershipRequests.delete(key);
      });
      membershipRequests.set(key, { epoch, promise });
      return promise;
    },

    /**
     * The membership is gone: drop the org and tell OrgLayout (toast + leave its pages). `message`
     * says why (a live event). Returns true when a listener told the user.
     */
    handleMembershipLost(orgId: string, message?: string): boolean {
      const known = !!this.orgById(orgId);
      this.removeLocal(orgId);
      return known ? notifyMembershipLost(orgId, message) : false;
    },

    /** Create an organization (I become its owner). The zone defaults to mine on the server. */
    async create(input: CreateOrganizationInput): Promise<Organization> {
      const org = await sessionBound(() => orgService.createOrganization(input));
      localChanges += 1;
      this.upsertLocal({ ...org, myRole: org.myRole ?? "Owner" });
      return this.orgById(org.id) ?? org;
    },

    /** Join with a code. Resolves with the new membership; the org is added to `orgs`. */
    async joinWithCode(code: string): Promise<Membership> {
      const membership = await sessionBound(() => orgService.joinOrganization(code));
      await this.adoptMembership(membership);
      return membership;
    },

    /** Accept an invitation (inbox: by id; email link: by token). */
    async acceptInvitation(ref: InvitationRef): Promise<Membership> {
      const membership = await sessionBound(() =>
        "id" in ref ? orgService.acceptInvitationById(ref.id) : orgService.acceptInvitationByToken(ref.token)
      );
      this.invitations = this.invitations.filter((i) =>
        "id" in ref ? !sameId(i.id, ref.id) : !sameId(i.organizationId, membership.organizationId)
      );
      await this.adoptMembership(membership);
      return membership;
    },

    async declineInvitation(ref: InvitationRef): Promise<void> {
      await sessionBound(() =>
        "id" in ref ? orgService.declineInvitationById(ref.id) : orgService.declineInvitationByToken(ref.token)
      );
      if ("id" in ref) this.removeInvitationLocal(ref.id);
    },

    /** A membership I just got (join/accept): load the org into the list. */
    async adoptMembership(membership: Membership): Promise<void> {
      localChanges += 1;
      try {
        const org = await sessionBound(() => orgService.getOrganization(membership.organizationId));
        this.upsertLocal({ ...org, myRole: org.myRole ?? membership.role });
      } catch (error) {
        if (isSessionChangedError(error)) throw error;
        // The membership exists; the list just couldn't be refreshed right now.
        void this.loadMine();
      }
    },

    /** Leave an organization (not allowed for the owner). Already gone (404) counts as left. */
    async leave(orgId: string): Promise<void> {
      try {
        await this.runExit(orgId, () => sessionBound(() => orgService.leaveOrganization(orgId)));
      } catch (error) {
        // 404: not an active member any more (left already — a double click, another tab — or
        // removed meanwhile). That is what leaving wanted: carry on as if it just happened.
        if (httpStatus(error) !== 404) throw error;
      }
      this.removeLocal(orgId);
    },

    /**
     * Run this tab's own leave/delete of `orgId`. While it runs, `isExiting(orgId)` is true: the
     * live event about it that may beat the answer is this page's own (it shows its own toast).
     */
    async runExit<T>(orgId: string, work: () => Promise<T>): Promise<T> {
      const key = orgId.toLowerCase();
      exiting.add(key);
      try {
        return await work();
      } finally {
        exiting.delete(key);
      }
    },

    isExiting(orgId: string): boolean {
      return exiting.has(orgId.toLowerCase());
    },

    /** Drop an org from the local state (left, deleted, removed). */
    removeLocal(orgId: string) {
      localChanges += 1;
      this.orgs = this.orgs.filter((o) => !sameId(o.id, orgId));
      const selectable = { ...this.selectable };
      delete selectable[orgId];
      this.selectable = selectable;
      selectableRequests.delete(orgId.toLowerCase());
    },

    /**
     * Insert or replace an org (kept sorted by name). A payload without my role (hub events) keeps
     * the role and join codes already known.
     */
    upsertLocal(org: Organization) {
      const existing = this.orgById(org.id);
      const merged: Organization =
        existing && org.myRole === null
          ? {
              ...org,
              myRole: existing.myRole,
              memberJoinCode: existing.memberJoinCode,
              memberJoinCodeExpiryUtc: existing.memberJoinCodeExpiryUtc,
              adminJoinCode: existing.adminJoinCode,
              adminJoinCodeExpiryUtc: existing.adminJoinCodeExpiryUtc,
            }
          : org;
      this.orgs = [...this.orgs.filter((o) => !sameId(o.id, org.id)), merged].sort(byName);
    },

    /**
     * My role changed (re-check, or a role event): members never keep the join codes, and a
     * member promoted to admin/owner gets them (the org is fetched again in the background).
     */
    setRole(orgId: string, role: OrgRole) {
      const org = this.orgById(orgId);
      if (!org || org.myRole === role) return;
      const codes =
        role === "Member"
          ? { memberJoinCode: null, memberJoinCodeExpiryUtc: null, adminJoinCode: null, adminJoinCodeExpiryUtc: null }
          : {};
      this.upsertLocal({ ...org, ...codes, myRole: role });
      if (org.myRole === "Member" && role !== "Member") void this.reloadOrg(orgId);
    },

    /** Fetch a cached org again (e.g. its join codes after a promotion). Quiet on failure. */
    async reloadOrg(orgId: string): Promise<void> {
      try {
        const fresh = await sessionBound(() => orgService.getOrganization(orgId));
        const known = this.orgById(orgId);
        if (!known) return; // dropped meanwhile (left, removed)
        this.upsertLocal({ ...fresh, myRole: fresh.myRole ?? known.myRole });
      } catch (error) {
        if (!isSessionChangedError(error)) console.warn("Couldn't refresh the organization:", error);
      }
    },

    removeInvitationLocal(inviteId: string) {
      localChanges += 1;
      this.invitations = this.invitations.filter((i) => !sameId(i.id, inviteId));
    },

    /**
     * My invitation inbox again (live event MyInvitationsChanged). Only the newest answer is
     * applied; failures are quiet (the list stays as it was).
     */
    async reloadInvitations(): Promise<void> {
      if (!useAuthStore().isAuthenticated) return;
      const seq = ++invitationsSeq;
      try {
        const invitations = await sessionBound(() => orgService.getMyInvitations());
        if (seq !== invitationsSeq) return;
        this.invitations = invitations.filter((i) => i.status === "Pending");
      } catch (error) {
        if (!isSessionChangedError(error)) console.warn("Couldn't refresh the invitations:", error);
      }
    },

    /**
     * A live event (useOrgLive): name, zone, colour and owner of an org I list (never my role or
     * the codes, which the payload doesn't carry), and the assignee pickers' cached members.
     * My own role and lost memberships go through setRole / handleMembershipLost.
     */
    applyLive(event: OrgEvent) {
      const orgs = applyOrgListEvent(this.orgs, event);
      if (orgs !== this.orgs) {
        localChanges += 1; // a list request in flight predates this
        this.orgs = [...orgs];
      }
      const eventOrg = event.type === "MyInvitationsChanged" ? null : event.organizationId;
      // Cached under the id the page asked with (the route's spelling).
      const orgId = eventOrg ? Object.keys(this.selectable).find((key) => sameId(key, eventOrg)) : undefined;
      const cached = orgId ? this.selectable[orgId] : undefined;
      if (!orgId || !cached) return;
      let next = cached;
      if (event.type === "MemberJoined" && event.membership.status === "Active") {
        const m = event.membership;
        if (!cached.some((s) => sameId(s.userId, m.userId))) {
          next = [...cached, { userId: m.userId, userEmail: m.userEmail, displayName: m.displayName }];
        }
      } else if (event.type === "MemberLeft" || event.type === "MemberRemoved") {
        next = cached.filter((s) => !sameId(s.userId, event.userId));
      }
      if (next.length !== cached.length) this.selectable = { ...this.selectable, [orgId]: next };
    },

    /** Assignable (active) members of an org, cached per session; `force` refetches. O/A only. */
    selectableMembers(orgId: string, options: { force?: boolean } = {}): Promise<SelectableMember[]> {
      const auth = useAuthStore();
      const epoch = auth.sessionEpoch;
      const cached = this.selectable[orgId];
      if (cached && !options.force) return Promise.resolve(cached);
      const key = orgId.toLowerCase();
      const pending = selectableRequests.get(key);
      if (pending && pending.epoch === epoch) return pending.promise;

      const promise = sessionBound(() => orgService.getSelectableMembers(orgId))
        .then((members) => {
          if (this.orgById(orgId)) this.selectable = { ...this.selectable, [orgId]: members };
          return members;
        })
        .finally(() => {
          if (selectableRequests.get(key)?.promise === promise) selectableRequests.delete(key);
        });
      selectableRequests.set(key, { epoch, promise });
      return promise;
    },
  },
});

/**
 * Wire the org store to the session (main.ts, once): reset on every session change, load my
 * organizations once a session starts, and re-check a membership whenever one of its endpoints
 * answers 403, or 404 "Organization not found." (a member removed meanwhile gets that, not a 403).
 * Returns the function that stops all of it.
 */
export function setupOrgStoreSubscribers(): () => void {
  const auth = useAuthStore();
  const store = useOrgStore();
  const stopReset = watch(
    () => auth.sessionEpoch,
    () => store.reset(),
    { flush: "sync" }
  );
  const stopLoad = watch(
    () => [auth.isAuthenticated, auth.sessionEpoch] as const,
    ([isAuthenticated]) => {
      if (isAuthenticated) void store.loadMine();
    },
    { immediate: true }
  );
  const stopForbidden = onForbidden((info) => {
    if (info.organizationId && auth.isAuthenticated) void store.refreshMembership(info.organizationId);
  });
  // Only for an org I still list. The re-check's own requests answer 404 for a lost membership
  // too; at that point the re-check is either still running (this call shares it) or has dropped
  // the org, so it can never loop.
  const stopNotFound = onOrganizationNotFound((info) => {
    if (auth.isAuthenticated && store.orgById(info.organizationId)) void store.refreshMembership(info.organizationId);
  });
  return () => {
    stopReset();
    stopLoad();
    stopForbidden();
    stopNotFound();
  };
}
