// src/composables/useOrgLive.ts — live organization updates (3G): connects the organization hub
// (services/orgHub.ts) to the stores. Installed once (main.ts).
//
// - Connected only while signed in with at least one organization (so @microsoft/signalr is only
//   downloaded then), and tied to the session epoch: a session change (logout here or in another
//   tab, a new login) stops the connection and everything it still delivers is dropped; the next
//   session gets a new one.
// - Subscribe(orgId) (3F note 1): the org being viewed after every (re)connect and when the route
//   enters an org, and every org that newly appears in my list (e.g. one I just created — the
//   server doesn't add the creator's connections). "Organization not found." → membership re-check.
// - Events go to every slice (lib/orgEvents.ts reducers via the stores' applyLive): the org list,
//   the org schedule, My planner (taskStore.syncPersonalCopy), the board, the members page; plus
//   refetches for invitations. My own changes echo back and are absorbed by the upserts.
// - Me: removed / left / org deleted → the org and its data go, a toast says why, and its pages
//   leave for /orgs (OrgLayout, onMembershipLost). My role changed → the role updates (nav and
//   permissions react; promoted → the codes are fetched) and the schedule + My planner refetch
//   (their task permissions changed).
// - After a reconnect: re-Subscribe, then refetch the org list + inbox, My planner's week, and the
//   loaded data of the org being viewed (events may have been missed meanwhile).

import { computed, watch } from "vue";
import type { Router } from "vue-router";
import { useAuthStore } from "@/stores/authStore";
import { onMembershipLost, useOrgStore } from "@/stores/orgStore";
import { useTaskStore } from "@/stores/taskStore";
import { useOrgScheduleStore } from "@/stores/orgScheduleStore";
import { useIssueBoardStore } from "@/stores/issueBoardStore";
import { useOrgMembersStore } from "@/stores/orgMembersStore";
import { useUIStore } from "@/stores/uiStore";
import { useCurrentUserId } from "@/composables/useCurrentUser";
import { refreshSessionOrEnd } from "@/services/apiService";
import { createOrgHub, hubUrl, type ConnectHub, type OrgHub } from "@/services/orgHub";
import { isJwtExpired } from "@/lib/jwt";
import {
  eventOrgId,
  lostMembershipMessage,
  personalPlannerChange,
  roleChangedMessage,
  selfChangeOf,
  type OrgEvent,
} from "@/lib/orgEvents";
import type { OrgRole } from "@/types/org";

/** An access token expiring within this is refreshed before a (re)connect. */
export const TOKEN_REFRESH_MARGIN_MS = 30_000;

export interface OrgLiveOptions {
  /** Builds the hub connection (tests: a fake); default: @microsoft/signalr, loaded lazily. */
  connect?: ConnectHub;
  /** Hub URL; default: the API origin + /hubs/organization. */
  url?: string;
}

const sameId = (a: string | null | undefined, b: string | null | undefined) =>
  !!a && !!b && a.toLowerCase() === b.toLowerCase();
const isAdminOrOwner = (role: OrgRole | null) => role === "Owner" || role === "Admin";

/** Wire the hub to the stores. Returns the function that undoes it (stops the connection). */
export function installOrgLive(router: Router, options: OrgLiveOptions = {}): () => void {
  const auth = useAuthStore();
  const orgStore = useOrgStore();
  const taskStore = useTaskStore();
  const schedule = useOrgScheduleStore();
  const board = useIssueBoardStore();
  const members = useOrgMembersStore();
  const ui = useUIStore();
  const meId = useCurrentUserId();
  const url = options.url ?? hubUrl(import.meta.env.VITE_API_BASE_URL, window.location.href);

  let hub: OrgHub | null = null;
  let hubEpoch = -1;

  const routeOrgId = computed(() => {
    const raw = router.currentRoute.value.params.orgId;
    const id = Array.isArray(raw) ? raw[0] : raw;
    return typeof id === "string" && id ? id : null;
  });

  /** A notice that never hides a toast with an action (Undo stays reachable). */
  function notify(message: string): void {
    if (ui.toast.isVisible && ui.toast.action) ui.announce(message);
    else ui.showToast(message, "info", 5000);
  }

  // ------------------------------------------------------------------ the connection

  /** The hub refused the token (401) although it looked valid: refresh before the next attempt. */
  let refreshBeforeNextConnect = false;

  /**
   * The token for a (re)connect, refreshed first when it expires within 30 s (or the hub refused
   * it). A refresh the server refuses ends the session the normal way (session-expired login),
   * which stops the hub; a cold or unreachable server keeps the session and the hub tries again.
   */
  function accessTokenFor(epoch: number): () => Promise<string> {
    return async () => {
      if (auth.sessionEpoch !== epoch) throw new Error("The session changed.");
      if (refreshBeforeNextConnect || isJwtExpired(auth.accessToken, Date.now() + TOKEN_REFRESH_MARGIN_MS)) {
        refreshBeforeNextConnect = false;
        if ((await refreshSessionOrEnd()) === "ended") throw new Error("The session ended.");
      }
      if (auth.sessionEpoch !== epoch || !auth.accessToken) throw new Error("Signed out.");
      return auth.accessToken;
    };
  }

  function startHub(epoch: number): void {
    refreshBeforeNextConnect = false;
    const created: OrgHub = createOrgHub({
      url,
      accessToken: accessTokenFor(epoch),
      connect: options.connect,
      onEvent: (event) => {
        if (hub === created && auth.sessionEpoch === epoch) dispatch(event);
      },
      onConnected: ({ reconnected }) => {
        if (hub === created && auth.sessionEpoch === epoch) afterConnect(created, reconnected);
      },
      onSubscribeRefused: (orgId) => {
        if (hub === created && auth.sessionEpoch === epoch) void orgStore.refreshMembership(orgId);
      },
      onUnauthorized: () => {
        if (hub === created && auth.sessionEpoch === epoch) refreshBeforeNextConnect = true;
      },
    });
    hub = created;
    hubEpoch = epoch;
    created.start();
  }

  function stopHub(): void {
    const current = hub;
    hub = null;
    if (current) void current.stop();
  }

  // Synchronous, so a logout stops the connection before anything else runs.
  const stopConnectionWatch = watch(
    () => [auth.isAuthenticated && orgStore.orgs.length > 0, auth.sessionEpoch] as const,
    ([wanted, epoch]) => {
      if (hub && (!wanted || hubEpoch !== epoch)) stopHub();
      if (wanted && !hub) startHub(epoch);
    },
    { immediate: true, flush: "sync" }
  );

  function afterConnect(current: OrgHub, reconnected: boolean): void {
    const orgId = routeOrgId.value;
    const subscribed = orgId ? current.subscribe(orgId) : Promise.resolve(false);
    if (!reconnected) return;
    // Groups first (Subscribe guarantees them), then ask for what may have been missed.
    void subscribed.finally(() => {
      if (hub === current) refetchAfterReconnect(orgId);
    });
  }

  function refetchAfterReconnect(orgId: string | null): void {
    void orgStore.loadMine();
    taskStore.refreshAfterConflict(); // My planner's week + Today
    if (!orgId) return;
    if (sameId(schedule.orgId, orgId)) void schedule.reload();
    if (sameId(board.orgId, orgId)) void board.load();
    if (sameId(members.orgId, orgId) && members.loaded) {
      void members.load(orgId, { manage: isAdminOrOwner(orgStore.roleIn(orgId)) });
    }
  }

  // The org being viewed (also right after a deep link) and orgs that newly appear in my list.
  const stopRouteWatch = watch(routeOrgId, (orgId) => {
    if (orgId && hub) void hub.subscribe(orgId);
  });
  const stopOrgsWatch = watch(
    () => orgStore.orgs.map((o) => o.id.toLowerCase()),
    (ids, previous) => {
      if (!hub) return;
      const known = new Set(previous ?? []);
      for (const id of ids) if (!known.has(id)) void hub.subscribe(id);
    }
  );

  const onOnline = () => hub?.retryNow();
  const canListen = typeof window !== "undefined" && typeof window.addEventListener === "function";
  if (canListen) window.addEventListener("online", onOnline);

  // ------------------------------------------------------------------ events

  function dispatch(event: OrgEvent): void {
    const me = meId.value;
    const orgId = eventOrgId(event);
    const viewer = { meId: me, role: orgStore.roleIn(orgId) };

    orgStore.applyLive(event);
    schedule.applyLive(event);
    board.applyLive(event);
    members.applyLive(event);
    const personal = personalPlannerChange(event, viewer);
    if (personal?.kind === "sync") taskStore.syncPersonalCopy(personal.task, me);
    else if (personal?.kind === "remove") taskStore.removePersonalCopy(personal.taskId);

    if (event.type === "InvitationsChanged" && isAdminOrOwner(viewer.role) && sameId(members.orgId, orgId)) {
      void members.refreshInvitations(event.organizationId);
    }
    if (event.type === "MyInvitationsChanged") void orgStore.reloadInvitations();

    const self = selfChangeOf(event, me);
    if (self?.kind === "lost") lose(self.orgId, self.reason);
    else if (self?.kind === "role") roleChanged(self.orgId, self.role);
  }

  function lose(orgId: string, reason: "removed" | "left" | "deleted"): void {
    const org = orgStore.orgById(orgId);
    // Already gone here, or being left/deleted by this tab right now (the event beat the answer):
    // that page drops the org and says so itself — only its data goes now (one toast, not two).
    if (!org || (reason !== "removed" && orgStore.isExiting(orgId))) {
      dropOrgData(orgId);
      return;
    }
    const message = lostMembershipMessage(reason, org.name, org.myRole);
    // OrgLayout of that org shows it and leaves for /orgs; anywhere else a toast says it.
    if (!orgStore.handleMembershipLost(orgId, message)) notify(message);
  }

  function roleChanged(orgId: string, role: OrgRole): void {
    const before = orgStore.roleIn(orgId);
    if (!before || before === role) return; // not listed, or my own change already applied
    orgStore.setRole(orgId, role);
    notify(roleChangedMessage(role, orgStore.orgById(orgId)?.name));
    // What I may see and do with its tasks changed (the server computes it).
    if (sameId(schedule.orgId, orgId)) void schedule.reload();
    taskStore.refreshAfterConflict();
  }

  /** A membership ended (live event, re-check or list reload): its data goes everywhere. */
  function dropOrgData(orgId: string): void {
    taskStore.dropOrganizationTasks(orgId);
    if (sameId(schedule.orgId, orgId)) schedule.reset();
    if (sameId(board.orgId, orgId)) board.reset();
    if (sameId(members.orgId, orgId)) members.reset();
  }
  const stopLostListener = onMembershipLost((orgId) => {
    dropOrgData(orgId);
  });

  return () => {
    stopConnectionWatch();
    stopRouteWatch();
    stopOrgsWatch();
    stopLostListener();
    if (canListen) window.removeEventListener("online", onOnline);
    stopHub();
  };
}
