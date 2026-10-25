// src/services/orgHub.ts — the connection to the organization hub (SignalR, §3 of
// docs/plans/organizations-phase3.md). One hub per signed-in session (composables/useOrgLive.ts
// creates it and stops it when the session changes).
//
// - `@microsoft/signalr` is loaded lazily (import()) the first time a hub starts, which only
//   happens for a signed-in user with at least one organization: guests and users without orgs
//   never download it.
// - URL: the API origin + /hubs/organization (VITE_API_BASE_URL without /api). The access token
//   comes from `accessToken()` (the browser sends it as ?access_token= on WebSockets/SSE).
// - Lost connection: SignalR retries after 0, 2, 5, 10 and 30 s; when it gives up (or the first
//   start fails, e.g. the API is down) the hub tries again every 30 s, and at once when the
//   browser comes back online (retryNow). Every successful start after the first one counts as a
//   reconnect: the owner refetches what it may have missed.
// - "Live updates paused": `liveUpdatesPaused` turns true after 10 s without a connection (once it
//   had one or the first start failed) and false again when connected or stopped.
// - Once stopped, a hub ignores everything its connection still delivers.

import { readonly, ref, type Ref } from "vue";
import type { Task } from "@/types";
import { normalizeTask } from "./apiDataService";
import { normalizeIssue, normalizeMembership, normalizeOrganization, normalizePanel, toRole } from "./orgService";
import { ORG_EVENT_TYPES, type OrgEvent, type OrgEventType } from "@/lib/orgEvents";

export const HUB_PATH = "/hubs/organization";
export const RECONNECT_DELAYS_MS: readonly number[] = [0, 2000, 5000, 10000, 30000];
/** No connection for this long → "Live updates paused". */
export const PAUSED_AFTER_MS = 10_000;
/** After SignalR gave up reconnecting, or a start failed: try again this often. */
export const RESTART_AFTER_MS = 30_000;

/** What the client uses of a SignalR HubConnection (the real one, or a fake in tests). */
export interface HubConnectionLike {
  start(): Promise<void>;
  stop(): Promise<void>;
  invoke<T = unknown>(methodName: string, ...args: unknown[]): Promise<T>;
  on(methodName: string, handler: (...args: any[]) => void): void;
  onreconnecting(callback: (error?: Error) => void): void;
  onreconnected(callback: (connectionId?: string) => void): void;
  onclose(callback: (error?: Error) => void): void;
}

/** Build (not start) a connection to `url`. */
export type ConnectHub = (url: string, accessTokenFactory: () => Promise<string>) => Promise<HubConnectionLike>;

/** The real connection: loads @microsoft/signalr on first use. */
export const connectSignalR: ConnectHub = async (url, accessTokenFactory) => {
  const signalR = await import("@microsoft/signalr");
  return new signalR.HubConnectionBuilder()
    .withUrl(url, { accessTokenFactory })
    .withAutomaticReconnect([...RECONNECT_DELAYS_MS])
    // Warnings and errors only (connection URLs stay out of the console).
    .configureLogging(signalR.LogLevel.Warning)
    .build();
};

/** `{API origin}/hubs/organization` for an API base URL like "https://api.example.com/api". */
export function hubUrl(apiBaseUrl: string | null | undefined, pageUrl: string): string {
  const base = new URL(apiBaseUrl || "/api", pageUrl);
  const path = base.pathname.replace(/\/+$/, "").replace(/\/api$/i, "");
  return `${base.origin}${path}${HUB_PATH}`;
}

// ---------------------------------------------------------------------------------------------
// Payloads → events (normalized like REST answers: canonical instants, org shapes)
// ---------------------------------------------------------------------------------------------

type Raw = Record<string, unknown>;
const str = (value: unknown) => (typeof value === "string" ? value : value == null ? "" : String(value));

/** The event a hub message stands for, or null for a malformed/unknown one. */
export function parseOrgEvent(type: string, payload: unknown): OrgEvent | null {
  const p = (payload && typeof payload === "object" ? payload : {}) as Raw;
  const organizationId = str(p.organizationId);
  switch (type as OrgEventType) {
    case "TaskCreated":
    case "TaskUpdated": {
      const task = normalizeTask(p as unknown as Task);
      if (!task?.id || !task.organizationId) return null;
      return { type: type as "TaskCreated" | "TaskUpdated", organizationId: task.organizationId, task };
    }
    case "TaskDeleted":
      return organizationId && p.taskId ? { type: "TaskDeleted", organizationId, taskId: str(p.taskId) } : null;
    case "IssueCreated":
    case "IssueUpdated": {
      const issue = normalizeIssue(p);
      if (!issue.id || !issue.organizationId) return null;
      return { type: type as "IssueCreated" | "IssueUpdated", organizationId: issue.organizationId, issue };
    }
    case "IssueDeleted":
      return organizationId && p.issueId
        ? { type: "IssueDeleted", organizationId, panelId: str(p.panelId), issueId: str(p.issueId) }
        : null;
    case "IssueMoved":
      return organizationId && p.issueId && p.newPanelId
        ? {
            type: "IssueMoved",
            organizationId,
            issueId: str(p.issueId),
            oldPanelId: str(p.oldPanelId),
            newPanelId: str(p.newPanelId),
          }
        : null;
    case "PanelCreated":
    case "PanelUpdated": {
      const panel = normalizePanel(p);
      if (!panel.id || !panel.organizationId) return null;
      return { type: type as "PanelCreated" | "PanelUpdated", organizationId: panel.organizationId, panel };
    }
    case "PanelDeleted":
      return organizationId && p.panelId ? { type: "PanelDeleted", organizationId, panelId: str(p.panelId) } : null;
    case "OrganizationUpdated": {
      // OrganizationDto: the id is `id`; role and codes are null in hub payloads (3F note 2).
      const organization = normalizeOrganization(p);
      if (!organization.id) return null;
      return {
        type: "OrganizationUpdated",
        organizationId: organization.id,
        organization: {
          ...organization,
          myRole: null,
          memberJoinCode: null,
          memberJoinCodeExpiryUtc: null,
          adminJoinCode: null,
          adminJoinCodeExpiryUtc: null,
        },
      };
    }
    case "OrganizationDeleted":
      return organizationId ? { type: "OrganizationDeleted", organizationId } : null;
    case "MemberJoined":
    case "MemberSettingsUpdated": {
      const membership = normalizeMembership(p);
      if (!membership.userId || !membership.organizationId) return null;
      return { type: type as "MemberJoined" | "MemberSettingsUpdated", organizationId: membership.organizationId, membership };
    }
    case "MemberLeft":
      return organizationId && p.leftUserId ? { type: "MemberLeft", organizationId, userId: str(p.leftUserId) } : null;
    case "MemberRemoved":
      return organizationId && p.removedUserId
        ? { type: "MemberRemoved", organizationId, userId: str(p.removedUserId), tasksDeleted: p.tasksDeleted === true }
        : null;
    case "MemberRoleUpdated": {
      const role = toRole(p.newRole);
      return organizationId && p.memberUserId && role
        ? { type: "MemberRoleUpdated", organizationId, userId: str(p.memberUserId), role }
        : null;
    }
    case "OwnershipTransferred":
      return organizationId && p.newOwnerId && p.oldOwnerId
        ? { type: "OwnershipTransferred", organizationId, newOwnerId: str(p.newOwnerId), oldOwnerId: str(p.oldOwnerId) }
        : null;
    case "InvitationsChanged":
      return organizationId ? { type: "InvitationsChanged", organizationId } : null;
    case "MyInvitationsChanged":
      return { type: "MyInvitationsChanged" };
    default:
      return null;
  }
}

/** The hub refused the access token (negotiate or connect answered 401). */
export function isUnauthorized(error: unknown): boolean {
  const e = error as { statusCode?: unknown; message?: unknown } | null;
  return e?.statusCode === 401 || (typeof e?.message === "string" && /status code '401'/i.test(e.message));
}

/** An older server's HubException for Subscribe to an org I'm not (or no longer) an active member of. */
export function isOrganizationNotFound(error: unknown): boolean {
  const message = (error as { message?: unknown } | null)?.message;
  return typeof message === "string" && /organization not found/i.test(message);
}

// ---------------------------------------------------------------------------------------------
// The hub
// ---------------------------------------------------------------------------------------------

export type HubState = "idle" | "connecting" | "connected" | "reconnecting" | "disconnected" | "stopped";

const paused = ref(false);
/** "Live updates paused": no connection for 10 s (OrgLayout shows a pill). */
export const liveUpdatesPaused: Readonly<Ref<boolean>> = readonly(paused);

export interface OrgHubOptions {
  url: string;
  /** The access token for the next (re)connect (refreshed when it is about to expire). */
  accessToken: () => Promise<string>;
  /** Builds the connection; the default loads @microsoft/signalr lazily. */
  connect?: ConnectHub;
  onEvent: (event: OrgEvent) => void;
  /** After each successful start; `reconnected` for every one after the first (refetch, re-Subscribe). */
  onConnected: (info: { reconnected: boolean }) => void;
  /** Subscribe(orgId) answered without a role: not an active member (any more). */
  onSubscribeRefused: (orgId: string) => void;
  /** The hub refused the access token: the next `accessToken()` should refresh it first. */
  onUnauthorized?: () => void;
}

export interface OrgHub {
  readonly state: Readonly<Ref<HubState>>;
  start(): void;
  /** Stop for good (session change, no orgs left). Whatever arrives afterwards is ignored. */
  stop(): Promise<void>;
  /**
   * Join `orgId`'s groups on the current connection (after entering an org, creating one, a
   * reconnect). Resolves true when the server confirmed; false when not connected or refused.
   */
  subscribe(orgId: string): Promise<boolean>;
  /** Not connected and waiting for the next attempt: try now (the browser came back online). */
  retryNow(): void;
}

export function createOrgHub(options: OrgHubOptions): OrgHub {
  const connect = options.connect ?? connectSignalR;
  const state = ref<HubState>("idle");
  let started = false;
  let stopped = false;
  let opening = false;
  let connectedOnce = false;
  let connection: HubConnectionLike | null = null;
  let restartTimer: ReturnType<typeof setTimeout> | null = null;
  let pausedTimer: ReturnType<typeof setTimeout> | null = null;

  const isCurrent = (conn: HubConnectionLike) => !stopped && connection === conn;

  function clearPaused(): void {
    if (pausedTimer !== null) clearTimeout(pausedTimer);
    pausedTimer = null;
    paused.value = false;
  }

  function setState(next: HubState): void {
    state.value = next;
    if (next === "connected" || next === "stopped") {
      clearPaused();
    } else if ((next === "reconnecting" || next === "disconnected") && pausedTimer === null && !paused.value) {
      pausedTimer = setTimeout(() => {
        pausedTimer = null;
        if (!stopped) paused.value = true;
      }, PAUSED_AFTER_MS);
    }
  }

  function scheduleRestart(): void {
    if (stopped || restartTimer !== null) return;
    restartTimer = setTimeout(() => {
      restartTimer = null;
      void open();
    }, RESTART_AFTER_MS);
  }

  function failed(): void {
    setState("disconnected");
    scheduleRestart();
  }

  function receive(conn: HubConnectionLike, type: string, payload: unknown): void {
    if (!isCurrent(conn)) return;
    const event = parseOrgEvent(type, payload);
    if (!event) return;
    try {
      options.onEvent(event);
    } catch (error) {
      console.error(`Couldn't apply the live update ${type}:`, error);
    }
  }

  function connected(): void {
    const reconnected = connectedOnce;
    connectedOnce = true;
    setState("connected");
    try {
      options.onConnected({ reconnected });
    } catch (error) {
      console.error("Live updates: after-connect work failed:", error);
    }
  }

  async function open(): Promise<void> {
    if (stopped || connection || opening) return;
    opening = true;
    setState("connecting");
    let conn: HubConnectionLike;
    try {
      conn = await connect(options.url, options.accessToken);
    } catch (error) {
      opening = false;
      if (stopped) return;
      console.warn("Live updates are unavailable right now:", error);
      failed();
      return;
    }
    if (stopped) {
      opening = false;
      return;
    }
    connection = conn;
    for (const type of ORG_EVENT_TYPES) conn.on(type, (payload: unknown) => receive(conn, type, payload));
    conn.onreconnecting(() => {
      if (isCurrent(conn)) setState("reconnecting");
    });
    conn.onreconnected(() => {
      if (isCurrent(conn)) connected();
    });
    conn.onclose((error) => {
      if (!isCurrent(conn)) return;
      connection = null;
      if (isUnauthorized(error)) options.onUnauthorized?.();
      failed();
    });
    try {
      await conn.start();
    } catch (error) {
      opening = false;
      if (!isCurrent(conn)) return;
      connection = null;
      if (isUnauthorized(error)) options.onUnauthorized?.();
      failed();
      return;
    }
    opening = false;
    if (!isCurrent(conn)) {
      void conn.stop().catch(() => undefined);
      return;
    }
    connected();
  }

  return {
    state: readonly(state),

    start() {
      if (started || stopped) return;
      started = true;
      void open();
    },

    async stop() {
      if (stopped) return;
      stopped = true;
      if (restartTimer !== null) clearTimeout(restartTimer);
      restartTimer = null;
      const conn = connection;
      connection = null;
      setState("stopped");
      if (conn) await conn.stop().catch(() => undefined);
    },

    async subscribe(orgId: string) {
      const conn = connection;
      if (!conn || state.value !== "connected") return false;
      try {
        // `{ organizationId, role }`; no role = not an active member (an answer, not an error).
        const answer = await conn.invoke<{ role?: unknown } | null>("Subscribe", orgId);
        if (!isCurrent(conn)) return false;
        if (typeof answer?.role === "string" && answer.role) return true;
        options.onSubscribeRefused(orgId);
        return false;
      } catch (error) {
        // An older server threw HubException("Organization not found.") instead.
        if (isCurrent(conn) && isOrganizationNotFound(error)) options.onSubscribeRefused(orgId);
        return false;
      }
    },

    retryNow() {
      if (!started || stopped || connection || opening) return;
      if (restartTimer !== null) clearTimeout(restartTimer);
      restartTimer = null;
      void open();
    },
  };
}
