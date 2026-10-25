// src/stores/orgMembersStore.ts — the Members page of ONE organization at a time: its members
// (O/A: every status; members: Active only), pending invitations and join codes (O/A).
//
// Loads are race-guarded: an answer is dropped when a newer load started, the page moved to another
// org, or the session changed (sessionBound + the epoch watch below). An answer that started before
// a local change (role change, removal, invite, rescind) is outdated and asked again, so it never
// undoes that change on screen.
//
// Mutations are optimistic where a rollback is cheap (role, removal, rescind) and roll back on
// failure; the error is rethrown so the page can show it (apiErrorMessage). SessionChangedError is
// rethrown too and must be ignored by callers. Transfer of ownership waits for the server (it
// changes my own role).

import { defineStore } from "pinia";
import { computed, ref, watch } from "vue";
import { sessionBound, useAuthStore } from "./authStore";
import { useOrgStore } from "./orgStore";
import { orgService } from "@/services/orgService";
import { apiErrorMessage, httpStatus, isSessionChangedError } from "@/lib/apiErrors";
import { applyMembersEvent, type OrgEvent } from "@/lib/orgEvents";
import type { AssignableRole, Invitation, InviteInput, JoinCodes, Membership, Organization } from "@/types/org";

export const MEMBERS_LOAD_ERROR = "Couldn't load the members.";
export const INVITATIONS_LOAD_ERROR = "Couldn't load the pending invitations.";
export const CODES_LOAD_ERROR = "Couldn't load the join codes.";

const sameId = (a: string | null | undefined, b: string | null | undefined) =>
  !!a && !!b && a.toLowerCase() === b.toLowerCase();

export interface LoadOptions {
  /** The viewer may manage invitations and see the codes (Owner/Admin): load those too. */
  manage: boolean;
}

export const useOrgMembersStore = defineStore("orgMembers", () => {
  const auth = useAuthStore();
  const orgStore = useOrgStore();

  /** The organization the state belongs to. */
  const orgId = ref<string | null>(null);
  const members = ref<Membership[]>([]);
  const invitations = ref<Invitation[]>([]);
  const codes = ref<JoinCodes | null>(null);
  /** Members were loaded for `orgId` (at least once). */
  const loaded = ref(false);
  const isLoading = ref(false);
  const error = ref<string | null>(null);
  const invitationsError = ref<string | null>(null);
  const codesError = ref<string | null>(null);

  // Request bookkeeping (not reactive).
  let loadSeq = 0;
  let localChanges = 0;

  const activeMembers = computed(() => members.value.filter((m) => m.status === "Active"));
  const formerMembers = computed(() => members.value.filter((m) => m.status !== "Active"));
  const activeAdmins = computed(() => activeMembers.value.filter((m) => m.role === "Admin"));

  function reset(): void {
    loadSeq += 1;
    orgId.value = null;
    members.value = [];
    invitations.value = [];
    codes.value = null;
    loaded.value = false;
    isLoading.value = false;
    error.value = null;
    invitationsError.value = null;
    codesError.value = null;
  }

  // Never show one session's members in the next one.
  watch(
    () => auth.sessionEpoch,
    () => reset(),
    { flush: "sync" }
  );

  const isCurrent = (id: string) => sameId(orgId.value, id);

  /** Make `id` the current org (dropping another org's state). */
  function useOrg(id: string): void {
    if (isCurrent(id)) return;
    reset();
    orgId.value = id;
  }

  /**
   * Load the members (and, for O/A, invitations + codes) of `id`. Keeps what is on screen while it
   * refreshes the same org. Never throws: failures land in `error` / `invitationsError` / `codesError`.
   */
  async function load(id: string, options: LoadOptions): Promise<void> {
    useOrg(id);
    const seq = ++loadSeq;
    const epoch = auth.sessionEpoch;
    const changesAtStart = localChanges;
    isLoading.value = true;

    const [membersResult, invitationsResult, codesResult] = await Promise.allSettled([
      sessionBound(() => orgService.getMembers(id)),
      options.manage ? sessionBound(() => orgService.getOrganizationInvitations(id)) : Promise.resolve(null),
      options.manage ? sessionBound(() => orgService.getJoinCodes(id)) : Promise.resolve(null),
    ]);

    if (seq !== loadSeq || !isCurrent(id) || auth.sessionEpoch !== epoch) return;
    if (localChanges !== changesAtStart) {
      // Changed meanwhile: this answer predates it. Ask again instead of undoing the change.
      return load(id, options);
    }
    isLoading.value = false;

    if (membersResult.status === "fulfilled") {
      members.value = membersResult.value;
      loaded.value = true;
      error.value = null;
    } else if (!isSessionChangedError(membersResult.reason)) {
      error.value = apiErrorMessage(membersResult.reason, MEMBERS_LOAD_ERROR);
    }

    if (invitationsResult.status === "fulfilled") {
      invitations.value = invitationsResult.value ?? [];
      invitationsError.value = null;
    } else if (!isSessionChangedError(invitationsResult.reason)) {
      invitationsError.value = apiErrorMessage(invitationsResult.reason, INVITATIONS_LOAD_ERROR);
    }

    if (codesResult.status === "fulfilled") {
      codes.value = codesResult.value;
      codesError.value = null;
    } else if (!isSessionChangedError(codesResult.reason)) {
      codesError.value = apiErrorMessage(codesResult.reason, CODES_LOAD_ERROR);
    }
  }

  function memberIndex(userId: string): number {
    return members.value.findIndex((m) => sameId(m.userId, userId));
  }

  function patchMember(userId: string, patch: Partial<Membership>): Membership | null {
    const index = memberIndex(userId);
    if (index < 0) return null;
    const previous = members.value[index]!;
    const next = [...members.value];
    next[index] = { ...previous, ...patch };
    members.value = next;
    return previous;
  }

  /** Put a member row back as it was, unless it changed again meanwhile. */
  function restoreMember(previous: Membership, applied: Partial<Membership>): void {
    const index = memberIndex(previous.userId);
    if (index < 0) return;
    const current = members.value[index]!;
    const stillApplied = (Object.keys(applied) as (keyof Membership)[]).every((key) => current[key] === applied[key]);
    if (!stillApplied) return;
    const next = [...members.value];
    next[index] = previous;
    members.value = next;
  }

  /** Optimistic role change (Admin ⇄ Member). 404 = they're no longer an active member: refetch. */
  async function changeRole(id: string, userId: string, newRole: AssignableRole): Promise<void> {
    if (!isCurrent(id)) return;
    const applied = { role: newRole };
    const previous = patchMember(userId, applied);
    localChanges += 1;
    try {
      await sessionBound(() => orgService.updateMemberRole(id, userId, newRole));
    } catch (e) {
      if (isSessionChangedError(e)) throw e;
      if (previous && isCurrent(id)) restoreMember(previous, applied);
      if (httpStatus(e) === 404 && isCurrent(id)) void load(id, { manage: true });
      throw e;
    }
  }

  /**
   * Optimistic removal (the row moves to Former). `hardDeleteTasks`: their tasks in the org are
   * deleted; tasks shared with others just lose them as an assignee.
   */
  async function removeMember(id: string, userId: string, options: { hardDeleteTasks: boolean }): Promise<void> {
    if (!isCurrent(id)) return;
    const applied = { status: "Removed" as const };
    const previous = patchMember(userId, applied);
    localChanges += 1;
    try {
      await sessionBound(() => orgService.removeMember(id, userId, { hardDeleteTasks: options.hardDeleteTasks }));
    } catch (e) {
      if (isSessionChangedError(e)) throw e;
      if (previous && isCurrent(id)) restoreMember(previous, applied);
      throw e;
    }
    // The assignee pickers (schedule, board) must not offer them any more.
    const cached = orgStore.selectable[id];
    if (cached) orgStore.selectable = { ...orgStore.selectable, [id]: cached.filter((m) => !sameId(m.userId, userId)) };
  }

  /**
   * Make an active admin the owner. I become an admin: my role in orgStore follows (nav and
   * permissions react), and the rows swap roles.
   */
  async function transferOwnership(id: string, newOwnerId: string, meId: string | null): Promise<void> {
    await sessionBound(() => orgService.transferOwnership(id, newOwnerId));
    localChanges += 1;
    if (isCurrent(id)) {
      members.value = members.value.map((m) =>
        sameId(m.userId, newOwnerId)
          ? { ...m, role: "Owner" }
          : m.role === "Owner" || sameId(m.userId, meId)
            ? { ...m, role: "Admin" }
            : m
      );
    }
    const org = orgStore.orgById(id);
    if (org) orgStore.upsertLocal({ ...org, ownerId: newOwnerId });
    orgStore.setRole(id, "Admin");
  }

  /** Invite by email. Errors (409 already invited / already a member, 400) are thrown for inline display. */
  async function invite(id: string, input: InviteInput): Promise<Invitation> {
    const invitation = await sessionBound(() => orgService.inviteMember(id, input));
    localChanges += 1;
    if (isCurrent(id)) invitations.value = [invitation, ...invitations.value.filter((i) => !sameId(i.id, invitation.id))];
    return invitation;
  }

  /**
   * Withdraw a pending invitation (optimistic). A 404 (not in this org) or 409 (expired / already
   * answered) means it isn't pending any more, so it stays off the list; anything else puts it back.
   */
  async function rescind(id: string, inviteId: string): Promise<void> {
    if (!isCurrent(id)) return;
    const index = invitations.value.findIndex((i) => sameId(i.id, inviteId));
    const previous = index >= 0 ? invitations.value[index]! : null;
    if (previous) invitations.value = invitations.value.filter((i) => !sameId(i.id, inviteId));
    localChanges += 1;
    try {
      await sessionBound(() => orgService.rescindInvitation(id, inviteId));
    } catch (e) {
      if (isSessionChangedError(e)) throw e;
      const status = httpStatus(e);
      const gone = status === 404 || status === 409;
      if (!gone && previous && isCurrent(id) && !invitations.value.some((i) => sameId(i.id, inviteId))) {
        const next = [...invitations.value];
        next.splice(Math.min(index, next.length), 0, previous);
        invitations.value = next;
      }
      throw e;
    }
  }

  /** New join codes valid for `expiryDays` (Owner). The old codes stop working. */
  async function regenerateCodes(id: string, expiryDays: number): Promise<Organization> {
    const org = await sessionBound(() => orgService.regenerateJoinCodes(id, expiryDays));
    const known = orgStore.orgById(id);
    orgStore.upsertLocal({ ...org, myRole: org.myRole ?? known?.myRole ?? "Owner" });
    if (isCurrent(id) && org.memberJoinCode && org.adminJoinCode) {
      codes.value = {
        organizationId: org.id,
        memberJoinCode: org.memberJoinCode,
        memberJoinCodeExpiryUtc: org.memberJoinCodeExpiryUtc ?? codes.value?.memberJoinCodeExpiryUtc ?? "",
        adminJoinCode: org.adminJoinCode,
        adminJoinCodeExpiryUtc: org.adminJoinCodeExpiryUtc ?? codes.value?.adminJoinCodeExpiryUtc ?? "",
      };
      codesError.value = null;
    }
    return org;
  }

  // ------------------------------------------------------------------ live events (3G)
  let invitationsSeq = 0;

  /**
   * The pending invitations again (live InvitationsChanged: invite, rescind, accept, decline).
   * Owner/Admin only; the newest answer wins; failures land in `invitationsError`.
   */
  async function refreshInvitations(id: string): Promise<void> {
    if (!isCurrent(id)) return;
    const seq = ++invitationsSeq;
    const epoch = auth.sessionEpoch;
    try {
      const list = await sessionBound(() => orgService.getOrganizationInvitations(id));
      if (seq !== invitationsSeq || !isCurrent(id) || auth.sessionEpoch !== epoch) return;
      invitations.value = list;
      invitationsError.value = null;
    } catch (e) {
      if (isSessionChangedError(e) || seq !== invitationsSeq || !isCurrent(id)) return;
      invitationsError.value = apiErrorMessage(e, INVITATIONS_LOAD_ERROR);
    }
  }

  /**
   * A member event from the organization hub (useOrgLive), applied with lib/orgEvents
   * applyMembersEvent: Owner/Admin keep former members as Left/Removed, members only list active
   * ones. Idempotent, so the echo of my own optimistic change is absorbed.
   */
  function applyLive(event: OrgEvent): void {
    if (!orgId.value || !loaded.value) return;
    const role = orgStore.roleIn(orgId.value);
    const next = applyMembersEvent(members.value, event, {
      orgId: orgId.value,
      manage: role === "Owner" || role === "Admin",
    });
    if (next === members.value) return;
    members.value = [...next];
    localChanges += 1; // a list request in flight predates this event: it is asked again
  }

  /** My status message (≤ 150 characters; empty clears it). Updates my row when the list is loaded. */
  async function updateMyStatus(id: string, meId: string | null, statusMessage: string | null): Promise<void> {
    const message = statusMessage?.trim() || null;
    await sessionBound(() => orgService.updateMySettings(id, message));
    if (isCurrent(id) && meId) patchMember(meId, { statusMessage: message });
  }

  return {
    orgId,
    members,
    invitations,
    codes,
    loaded,
    isLoading,
    error,
    invitationsError,
    codesError,
    activeMembers,
    formerMembers,
    activeAdmins,
    reset,
    load,
    changeRole,
    removeMember,
    transferOwnership,
    invite,
    rescind,
    regenerateCodes,
    updateMyStatus,
    refreshInvitations,
    applyLive,
  };
});
