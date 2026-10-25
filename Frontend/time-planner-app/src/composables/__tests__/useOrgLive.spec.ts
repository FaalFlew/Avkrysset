/**
 * Live organization updates end to end (hub → stores), with a fake HubConnection and mocked REST
 * services — no network. Raw payloads are shaped like the server's (camelCase, Z instants).
 * What these protect:
 * - the lazy-load rule: no connection (so no @microsoft/signalr download) for guests or users
 *   without an organization; the connection ends with the last org;
 * - the session epoch: a logout stops the connection and nothing it still delivers reaches the
 *   next session;
 * - echoes of my own changes: no duplicate task (create, Undo re-create), no task jumping back
 *   while my newer change is in flight;
 * - Q6 / D7: unassigned → gone from My planner and the schedule; assigned → appears, with my role's
 *   permissions (hub payloads have none);
 * - self events: removed → the org, its data and its page go (with the reason); my role → role,
 *   codes and the schedule follow;
 * - reconnect → re-Subscribe + refetch (and an org lost meanwhile leaves); Subscribe refused →
 *   membership re-check; the token is refreshed before connecting; the "paused" pill timing;
 * - invitations events refetch the lists.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { createMemoryHistory, createRouter, type Router } from "vue-router";
import type { Task } from "@/types";
import type { Organization, OrgRole } from "@/types/org";

vi.mock("@/services/apiService", () => ({
  default: {},
  abortSessionRequests: vi.fn(),
  onForbidden: vi.fn(() => () => undefined),
  onOrganizationNotFound: vi.fn(() => () => undefined),
  refreshSessionOrEnd: vi.fn(async () => "refreshed"),
}));
vi.mock("@/services/authService", () => ({ authService: { revokeRefreshToken: vi.fn() } }));
vi.mock("@/services/orgService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/orgService")>();
  return {
    ...actual,
    orgService: {
      getMyOrganizations: vi.fn(),
      getMyInvitations: vi.fn(),
      getMyMembership: vi.fn(),
      getOrganization: vi.fn(),
      getOrganizationTasks: vi.fn(),
      createOrganizationTask: vi.fn(),
      updateOrganizationTask: vi.fn(),
      getMembers: vi.fn(),
      getOrganizationInvitations: vi.fn(),
      getJoinCodes: vi.fn(),
      getSelectableMembers: vi.fn(),
      leaveOrganization: vi.fn(),
    },
  };
});
vi.mock("@/services/apiDataService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/apiDataService")>();
  return {
    ...actual,
    apiDataService: {
      getTasks: vi.fn(),
      getTasksForDay: vi.fn(),
      getMyProfile: vi.fn(),
      deleteOrganizationTask: vi.fn(),
      createOrganizationTask: vi.fn(),
    },
  };
});

const memory = new Map<string, string>();
Object.assign(globalThis, {
  localStorage: {
    getItem: (key: string) => memory.get(key) ?? null,
    setItem: (key: string, value: string) => void memory.set(key, String(value)),
    removeItem: (key: string) => void memory.delete(key),
    clear: () => memory.clear(),
  },
});
(globalThis as { window?: unknown }).window ??= globalThis;

import { orgService } from "@/services/orgService";
import { apiDataService } from "@/services/apiDataService";
import { refreshSessionOrEnd } from "@/services/apiService";
import { isJwtExpired } from "@/lib/jwt";
import { liveUpdatesPaused, PAUSED_AFTER_MS, RESTART_AFTER_MS, type HubConnectionLike } from "@/services/orgHub";
import { resetCurrentUserCache } from "@/composables/useCurrentUser";
import { useAuthStore } from "@/stores/authStore";
import { onMembershipLost, setupOrgStoreSubscribers, useOrgStore } from "@/stores/orgStore";
import { useTaskStore } from "@/stores/taskStore";
import { useOrgScheduleStore } from "@/stores/orgScheduleStore";
import { useOrgMembersStore } from "@/stores/orgMembersStore";
import { useUIStore } from "@/stores/uiStore";
import { installOrgLive } from "../useOrgLive";

const orgApi = vi.mocked(orgService);
const personalApi = vi.mocked(apiDataService);

const ACME = "9f0c2b4e-1d2a-4c3b-8e7f-0a1b2c3d4e5f";
const GLOBEX = "5d1e7a90-2b3c-4d5e-8f60-718293a4b5c6";
const ME = "3f2504e0-4f89-11d3-9a0c-0305e82c3301";
const OTHER_USER = "3f2504e0-4f89-11d3-9a0c-0305e82c3399";
const KARI = "6a1b2c3d-0000-4000-8000-0000000000b1";
const ADA = "6a1b2c3d-0000-4000-8000-0000000000a1";
const WEEK = { start: "2026-10-05T00:00:00.000Z", end: "2026-10-12T00:00:00.000Z" };
const IN_WEEK = "2026-10-06T09:00:00.000Z";

// ---------------------------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------------------------

class FakeConnection implements HubConnectionLike {
  handlers = new Map<string, (payload: unknown) => void>();
  invocations: [string, unknown[]][] = [];
  started = 0;
  stopped = 0;
  refuseSubscribe = false;
  private reconnecting: (() => void) | null = null;
  private reconnected: (() => void) | null = null;
  private closed: (() => void) | null = null;

  readonly accessTokenFactory: () => Promise<string>;

  constructor(accessTokenFactory: () => Promise<string>) {
    this.accessTokenFactory = accessTokenFactory;
  }

  /** Like negotiate: asks for the token, and the server refuses an expired one (401). */
  async start() {
    this.started += 1;
    const token = await this.accessTokenFactory();
    if (isJwtExpired(token, Date.now())) throw Object.assign(new Error("Unauthorized: Status code '401'"), { statusCode: 401 });
  }
  async stop() {
    this.stopped += 1;
  }
  async invoke<T>(name: string, ...args: unknown[]): Promise<T> {
    this.invocations.push([name, args]);
    return { organizationId: args[0], role: this.refuseSubscribe ? null : "Admin" } as T;
  }
  on(name: string, handler: (payload: unknown) => void) {
    this.handlers.set(name, handler);
  }
  onreconnecting(callback: () => void) {
    this.reconnecting = callback;
  }
  onreconnected(callback: () => void) {
    this.reconnected = callback;
  }
  onclose(callback: () => void) {
    this.closed = callback;
  }

  emit(name: string, payload: unknown) {
    this.handlers.get(name)?.(payload);
  }
  lose() {
    this.reconnecting?.();
  }
  regain() {
    this.reconnected?.();
  }
  close() {
    this.closed?.();
  }
  subscribed(): unknown[] {
    return this.invocations.filter(([name]) => name === "Subscribe").map(([, args]) => args[0]);
  }
}

let connections: FakeConnection[] = [];
const connect = vi.fn(async (_url: string, accessTokenFactory: () => Promise<string>) => {
  const connection = new FakeConnection(accessTokenFactory);
  connections.push(connection);
  return connection;
});
const last = () => connections[connections.length - 1]!;

const flush = async () => {
  for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const b64url = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const token = (sub: string, expiresInSeconds = 3600) =>
  `${b64url({ alg: "HS256" })}.${b64url({ sub, exp: Math.floor(Date.now() / 1000) + expiresInSeconds })}.sig`;

function organization(id: string, name: string, myRole: OrgRole): Organization {
  const codes = myRole !== "Member";
  return {
    id,
    name,
    ownerId: ADA,
    timeZoneId: "America/New_York",
    color: "#2F7FE0",
    myRole,
    memberJoinCode: codes ? "ABCD2345" : null,
    memberJoinCodeExpiryUtc: codes ? "2026-11-01T00:00:00.000Z" : null,
    adminJoinCode: codes ? "WXYZ6789" : null,
    adminJoinCodeExpiryUtc: codes ? "2026-11-01T00:00:00.000Z" : null,
  };
}

/** A TaskItemDto as the hub sends it (capabilities null), created by Ada (an admin). */
function rawTask(id: string, assigneeIds: string[], options: { start?: string; org?: string } = {}) {
  return {
    id,
    organizationId: options.org ?? ACME,
    organizationName: (options.org ?? ACME) === ACME ? "Acme" : "Globex",
    title: id,
    start: options.start ?? IN_WEEK,
    duration: 1,
    categoryId: "c1",
    categoryName: "Work",
    categoryColor: "#2F7FE0",
    templateId: null,
    assignees: assigneeIds.map((userId) => ({ userId, displayName: userId.slice(-2), email: `${userId.slice(-2)}@x.test` })),
    createdBy: { userId: ADA, displayName: "Ada" },
    capabilities: null,
  };
}

/** The same task as a REST answer gives it (with the capabilities of `role`). */
function restTask(id: string, assigneeIds: string[], role: OrgRole, options: { start?: string; org?: string } = {}): Task {
  const raw = rawTask(id, assigneeIds, options);
  const admin = role !== "Member";
  return { ...raw, templateId: undefined, capabilities: { canEdit: admin, canDelete: admin, canReassign: admin } };
}

// ---------------------------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------------------------

let router: Router;
let uninstall: (() => void) | null = null;
let stopSubscribers: (() => void) | null = null;

async function start(options: { role?: OrgRole; orgs?: Organization[]; signedIn?: boolean; path?: string } = {}) {
  const role = options.role ?? "Admin";
  orgApi.getMyOrganizations.mockResolvedValue(options.orgs ?? [organization(ACME, "Acme", role)]);
  router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/", component: { render: () => null } },
      { path: "/orgs", component: { render: () => null } },
      { path: "/orgs/:orgId/schedule", name: "OrgSchedule", component: { render: () => null } },
    ],
  });
  await router.push(options.path ?? `/orgs/${ACME}/schedule`);
  const auth = useAuthStore();
  stopSubscribers = setupOrgStoreSubscribers();
  uninstall = installOrgLive(router, { connect, url: "http://api.test/hubs/organization" });
  if (options.signedIn ?? true) auth._startSession(token(ME), "refresh-me");
  await flush();
  return {
    auth,
    orgStore: useOrgStore(),
    taskStore: useTaskStore(),
    schedule: useOrgScheduleStore(),
    members: useOrgMembersStore(),
    ui: useUIStore(),
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  memory.clear();
  connections = [];
  setActivePinia(createPinia());
  resetCurrentUserCache();
  connect.mockImplementation(async (_url, accessTokenFactory) => {
    const connection = new FakeConnection(accessTokenFactory);
    connections.push(connection);
    return connection;
  });
  vi.mocked(refreshSessionOrEnd).mockResolvedValue("refreshed");
  orgApi.getMyInvitations.mockResolvedValue([]);
  orgApi.getOrganizationTasks.mockResolvedValue([]);
  orgApi.getOrganization.mockImplementation(async (id) => organization(id, id === ACME ? "Acme" : "Globex", "Admin"));
  orgApi.getSelectableMembers.mockResolvedValue([]);
  personalApi.getTasks.mockResolvedValue([]);
  personalApi.getTasksForDay.mockResolvedValue([]);
});

afterEach(() => {
  uninstall?.();
  stopSubscribers?.();
  uninstall = null;
  stopSubscribers = null;
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------------------------
describe("connection lifecycle", () => {
  it("connects only for a signed-in user with an organization, and stops with the last one", async () => {
    // Guest: nothing at all.
    const { auth, orgStore } = await start({ signedIn: false });
    expect(connect).not.toHaveBeenCalled();

    // Signed in without organizations: still nothing (SignalR is never downloaded).
    orgApi.getMyOrganizations.mockResolvedValue([]);
    auth._startSession(token(ME), "refresh-me");
    await flush();
    expect(connect).not.toHaveBeenCalled();

    // The first org (created here): one connection, and the new org is subscribed (the server
    // doesn't add the creator's connections).
    orgStore.upsertLocal(organization(ACME, "Acme", "Owner"));
    await flush();
    expect(connect).toHaveBeenCalledTimes(1);
    expect(last().started).toBe(1);
    orgStore.upsertLocal(organization(GLOBEX, "Globex", "Owner"));
    await flush();
    expect(last().subscribed()).toContain(GLOBEX);

    // Left them all: the connection stops.
    orgStore.removeLocal(ACME);
    orgStore.removeLocal(GLOBEX);
    await flush();
    expect(last().stopped).toBe(1);
  });

  it("a session change stops the connection; what it still delivers never reaches the next session", async () => {
    const { auth, schedule } = await start();
    const old = last();
    expect(old.subscribed()).toContain(ACME); // the org being viewed, right after connecting

    auth._startSession(token(OTHER_USER), "refresh-other"); // another account signs in
    await flush();
    expect(old.stopped).toBe(1);
    expect(connections).toHaveLength(2); // the new session's own connection

    await schedule.load(ACME, WEEK, null);
    old.emit("TaskCreated", rawTask("from-old-session", [ME]));
    expect(schedule.tasks).toEqual([]);
    last().emit("TaskCreated", rawTask("for-this-session", [OTHER_USER]));
    expect(schedule.tasks.map((t) => t.id)).toEqual(["for-this-session"]);
  });

  it("refreshes an access token that expires within 30 s before (re)connecting", async () => {
    const { auth } = await start();
    expect(await last().accessTokenFactory()).toBe(auth.accessToken);
    expect(refreshSessionOrEnd).not.toHaveBeenCalled();

    auth.accessToken = token(ME, 10);
    vi.mocked(refreshSessionOrEnd).mockImplementation(async () => {
      auth.accessToken = token(ME, 900);
      return "refreshed";
    });
    const fresh = await last().accessTokenFactory();
    expect(refreshSessionOrEnd).toHaveBeenCalledTimes(1);
    expect(fresh).toBe(auth.accessToken);
  });
});

// ---------------------------------------------------------------------------------------------
describe("a dead session", () => {
  it("a refresh the server refuses ends the session and the hub stops trying", async () => {
    const { auth } = await start();
    vi.useFakeTimers();
    auth.accessToken = token(ME, -60); // expired while the connection was up
    vi.mocked(refreshSessionOrEnd).mockImplementation(async () => {
      await auth.logout(); // what apiService does for a refused refresh (session-expired login)
      return "ended";
    });
    last().close();
    await vi.advanceTimersByTimeAsync(RESTART_AFTER_MS);
    expect(auth.isAuthenticated).toBe(false);
    const attempts = connect.mock.calls.length;
    await vi.advanceTimersByTimeAsync(RESTART_AFTER_MS * 3);
    expect(connect.mock.calls.length).toBe(attempts); // no endless 401 retries
  });

  it("a cold or unreachable server keeps the session and the hub retries until a refresh works", async () => {
    const { auth } = await start();
    vi.useFakeTimers();
    auth.accessToken = token(ME, -60);
    vi.mocked(refreshSessionOrEnd).mockResolvedValue("unavailable");
    last().close();
    await vi.advanceTimersByTimeAsync(RESTART_AFTER_MS * 2);
    expect(auth.isAuthenticated).toBe(true);
    expect(connections.length).toBeGreaterThanOrEqual(3);
    expect(liveUpdatesPaused.value).toBe(true);

    vi.mocked(refreshSessionOrEnd).mockImplementation(async () => {
      auth.accessToken = token(ME, 900);
      return "refreshed";
    });
    await vi.advanceTimersByTimeAsync(RESTART_AFTER_MS);
    expect(liveUpdatesPaused.value).toBe(false);
  });
});

describe("tasks", () => {
  it("the echo of my own create (even before its answer) gives one task in the schedule and My planner", async () => {
    const { schedule, taskStore } = await start();
    await taskStore.fetchTasksForRange(WEEK);
    await schedule.load(ACME, WEEK, null);
    const answer = deferred<Task>();
    orgApi.createOrganizationTask.mockReturnValueOnce(answer.promise);

    const creating = schedule.create(ACME, { title: "t1", start: IN_WEEK, duration: 1, categoryId: "c1" }, [ME, KARI]);
    last().emit("TaskCreated", rawTask("t1", [ME, KARI])); // the hub is faster than the HTTP answer
    answer.resolve(restTask("t1", [ME, KARI], "Admin"));
    await creating;
    last().emit("TaskCreated", rawTask("t1", [ME, KARI])); // and once more, for good measure

    expect(schedule.tasks.map((t) => t.id)).toEqual(["t1"]);
    expect(taskStore.tasks.map((t) => t.id)).toEqual(["t1"]);
  });

  it("Undo of a deleted task in My planner: its live echo and the answer give one copy", async () => {
    const { taskStore } = await start();
    taskStore.categories = [{ id: "c1", name: "Work", color: "#2F7FE0" }];
    personalApi.getTasks.mockResolvedValueOnce([restTask("old", [ME], "Admin")]);
    await taskStore.fetchTasksForRange(WEEK);
    personalApi.deleteOrganizationTask.mockResolvedValue(undefined);
    await taskStore.deleteTask("old", { undo: false });
    const answer = deferred<Task>();
    personalApi.createOrganizationTask.mockReturnValueOnce(answer.promise);

    const restoring = taskStore.restoreOrganizationTask(restTask("old", [ME], "Admin"));
    last().emit("TaskCreated", rawTask("recreated", [ME]));
    answer.resolve(restTask("recreated", [ME], "Admin"));
    await restoring;
    expect(taskStore.tasks.map((t) => t.id)).toEqual(["recreated"]);
  });

  it("an older echo never makes a task jump back while my newer change is in flight; refetched after", async () => {
    const { schedule } = await start();
    orgApi.getOrganizationTasks.mockResolvedValueOnce([restTask("t", [KARI], "Admin")]);
    await schedule.load(ACME, WEEK, null);
    const saved = deferred<void>();
    orgApi.updateOrganizationTask.mockReturnValueOnce(saved.promise);
    const loadsBefore = orgApi.getOrganizationTasks.mock.calls.length;

    const moving = schedule.update({ ...schedule.tasks[0]!, start: "2026-10-06T11:00:00.000Z" });
    last().emit("TaskUpdated", rawTask("t", [KARI], { start: "2026-10-06T10:00:00.000Z" })); // an earlier step
    expect(schedule.tasks[0]!.start).toBe("2026-10-06T11:00:00.000Z");

    orgApi.getOrganizationTasks.mockResolvedValueOnce([restTask("t", [KARI], "Admin", { start: "2026-10-06T11:00:00.000Z" })]);
    saved.resolve();
    await moving;
    await flush();
    expect(orgApi.getOrganizationTasks.mock.calls.length).toBe(loadsBefore + 1);
    expect(schedule.tasks[0]!.start).toBe("2026-10-06T11:00:00.000Z");
  });

  it("a member unassigned from a task loses it in My planner and the org schedule (Q6)", async () => {
    const { schedule, taskStore } = await start({ role: "Member" });
    const shared = restTask("shared", [ME, KARI], "Member");
    personalApi.getTasks.mockResolvedValueOnce([shared]);
    await taskStore.fetchTasksForRange(WEEK);
    orgApi.getOrganizationTasks.mockResolvedValueOnce([shared]);
    await schedule.load(ACME, WEEK, null);

    last().emit("TaskUpdated", rawTask("shared", [KARI]));
    expect(taskStore.tasks).toEqual([]);
    expect(schedule.tasks).toEqual([]);
  });

  it("a task assigned to me in My planner's week appears, with what my role may do with it", async () => {
    const { taskStore } = await start({ role: "Admin" });
    await taskStore.fetchTasksForRange(WEEK);

    last().emit("TaskCreated", rawTask("next-week", [ME], { start: "2026-10-13T09:00:00.000Z" }));
    last().emit("TaskCreated", rawTask("for-kari", [KARI]));
    last().emit("TaskCreated", rawTask("for-me", [ME])); // created by another admin
    expect(taskStore.tasks.map((t) => t.id)).toEqual(["for-me"]);
    // Hub payloads carry no capabilities; without my role's, My planner would make it read-only.
    expect(taskStore.tasks[0]!.capabilities).toEqual({ canEdit: true, canDelete: true, canReassign: true });
  });
});

// ---------------------------------------------------------------------------------------------
describe("me", () => {
  it("removed from the org I'm viewing: it goes with its tasks, and its page says why", async () => {
    const { orgStore, taskStore, ui } = await start({
      orgs: [organization(ACME, "Acme", "Member"), organization(GLOBEX, "Globex", "Member")],
    });
    personalApi.getTasks.mockResolvedValueOnce([restTask("a", [ME], "Member"), restTask("g", [ME], "Member", { org: GLOBEX })]);
    await taskStore.fetchTasksForRange(WEEK);
    const told: [string, string | undefined][] = [];
    const stop = onMembershipLost((orgId, message) => {
      if (orgId !== ACME) return false;
      told.push([orgId, message]); // OrgLayout of Acme: toast + /orgs
      return true;
    });

    last().emit("MemberRemoved", { organizationId: ACME, removedUserId: ME, tasksDeleted: false });
    expect(orgStore.orgById(ACME)).toBeUndefined();
    expect(told).toEqual([[ACME, "You were removed from Acme."]]);
    expect(taskStore.tasks.map((t) => t.id)).toEqual(["g"]);
    expect(ui.toast.isVisible).toBe(false); // the page told the user

    // Not on Globex's pages: a toast says it.
    last().emit("OrganizationDeleted", { organizationId: GLOBEX });
    expect(orgStore.orgs).toEqual([]);
    expect(ui.toast.message).toBe("Globex was deleted.");
    stop();
  });

  it("the echo of my own leave that beats its answer adds no second toast", async () => {
    const { orgStore, taskStore, ui } = await start({ role: "Member" });
    personalApi.getTasks.mockResolvedValueOnce([restTask("a", [ME], "Member")]);
    await taskStore.fetchTasksForRange(WEEK);
    const told: string[] = [];
    const stop = onMembershipLost((orgId) => void told.push(orgId));
    const answer = deferred<void>();
    orgApi.leaveOrganization.mockReturnValueOnce(answer.promise);

    const leaving = orgStore.leave(ACME);
    last().emit("MemberLeft", { organizationId: ACME, leftUserId: ME });
    expect(ui.toast.isVisible).toBe(false); // the settings page says "You left Acme." itself
    expect(told).toEqual([]);
    expect(taskStore.tasks).toEqual([]); // its tasks leave My planner at once
    answer.resolve();
    await leaving;
    expect(orgStore.orgById(ACME)).toBeUndefined();
    stop();
  });

  it("someone else's removal changes no membership of mine", async () => {
    const { orgStore } = await start();
    last().emit("MemberRemoved", { organizationId: ACME, removedUserId: KARI, tasksDeleted: true });
    expect(orgStore.roleIn(ACME)).toBe("Admin");
  });

  it("joins and leaves keep the member list of the schedule filter and assignee pickers current", async () => {
    const { orgStore } = await start();
    orgApi.getSelectableMembers.mockResolvedValueOnce([{ userId: KARI, userEmail: "kari@x.test", displayName: "Kari" }]);
    await orgStore.selectableMembers(ACME.toUpperCase()); // cached under the route's spelling
    const cached = () => (orgStore.selectable[ACME.toUpperCase()] ?? []).map((m) => m.displayName);

    last().emit("MemberJoined", {
      membershipId: "m-ada",
      organizationId: ACME,
      organizationName: "Acme",
      userId: ADA,
      userEmail: "ada@x.test",
      displayName: "Ada",
      role: "Member",
      status: "Active",
      statusMessage: null,
    });
    expect(cached()).toEqual(["Kari", "Ada"]);
    last().emit("MemberLeft", { organizationId: ACME, leftUserId: KARI });
    expect(cached()).toEqual(["Ada"]);
  });

  it("promoted: my role and the codes follow, and the schedule is asked again", async () => {
    const { orgStore, schedule } = await start({ role: "Member" });
    await schedule.load(ACME, WEEK, null);
    const loadsBefore = orgApi.getOrganizationTasks.mock.calls.length;

    last().emit("MemberRoleUpdated", { organizationId: ACME, memberUserId: ME, newRole: "Admin" });
    await flush();
    expect(orgStore.roleIn(ACME)).toBe("Admin");
    expect(orgStore.orgById(ACME)?.memberJoinCode).toBe("ABCD2345"); // fetched again (reloadOrg)
    expect(orgApi.getOrganizationTasks.mock.calls.length).toBe(loadsBefore + 1);
  });

  it("Subscribe answers without a role (not a member any more): the membership is re-checked and the org dropped", async () => {
    orgApi.getMyMembership.mockRejectedValue(Object.assign(new Error("HTTP 404"), { response: { status: 404 } }));
    const { orgStore } = await start({ path: "/" });
    last().refuseSubscribe = true;
    await router.push(`/orgs/${ACME}/schedule`);
    await flush();
    expect(orgApi.getMyMembership).toHaveBeenCalledWith(ACME);
    expect(orgStore.orgById(ACME)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------------------------
describe("reconnect", () => {
  it("re-Subscribes the org being viewed, then refetches; an org I lost meanwhile leaves", async () => {
    const { orgStore, schedule, taskStore } = await start({
      orgs: [organization(ACME, "Acme", "Admin"), organization(GLOBEX, "Globex", "Admin")],
    });
    await taskStore.fetchTasksForRange(WEEK);
    await schedule.load(ACME, WEEK, null);
    const lost: string[] = [];
    const stop = onMembershipLost((orgId) => void lost.push(orgId));
    const before = {
      orgs: orgApi.getMyOrganizations.mock.calls.length,
      week: personalApi.getTasks.mock.calls.length,
      schedule: orgApi.getOrganizationTasks.mock.calls.length,
    };

    const conn = last();
    const subscribedBefore = conn.subscribed().length;
    conn.lose();
    orgApi.getMyOrganizations.mockResolvedValue([organization(ACME, "Acme", "Admin")]); // removed from Globex meanwhile
    conn.regain();
    await flush();

    expect(conn.subscribed().slice(subscribedBefore)).toEqual([ACME]);
    expect(orgApi.getMyOrganizations.mock.calls.length).toBe(before.orgs + 1);
    expect(personalApi.getTasks.mock.calls.length).toBe(before.week + 1);
    expect(orgApi.getOrganizationTasks.mock.calls.length).toBe(before.schedule + 1);
    expect(orgStore.orgById(GLOBEX)).toBeUndefined();
    expect(lost).toEqual([GLOBEX]);
    stop();
  });

  it("'Live updates paused' after 10 s without a connection; a new connection 30 s after SignalR gave up", async () => {
    await start();
    vi.useFakeTimers();
    const conn = last();
    conn.lose();
    await vi.advanceTimersByTimeAsync(PAUSED_AFTER_MS - 100);
    expect(liveUpdatesPaused.value).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(liveUpdatesPaused.value).toBe(true);

    conn.close(); // automatic reconnect gave up
    await vi.advanceTimersByTimeAsync(RESTART_AFTER_MS);
    expect(connections).toHaveLength(2);
    expect(last().started).toBe(1);
    expect(liveUpdatesPaused.value).toBe(false);
    expect(last().subscribed()).toEqual([ACME]);
  });
});

// ---------------------------------------------------------------------------------------------
describe("invitations", () => {
  it("InvitationsChanged refetches an admin's pending list; MyInvitationsChanged the inbox", async () => {
    const { members, orgStore } = await start();
    orgApi.getMembers.mockResolvedValue([]);
    orgApi.getOrganizationInvitations.mockResolvedValue([]);
    orgApi.getJoinCodes.mockResolvedValue({
      organizationId: ACME,
      memberJoinCode: "ABCD2345",
      memberJoinCodeExpiryUtc: "2026-11-01T00:00:00.000Z",
      adminJoinCode: "WXYZ6789",
      adminJoinCodeExpiryUtc: "2026-11-01T00:00:00.000Z",
    });
    await members.load(ACME, { manage: true });
    const invite = {
      id: "inv1",
      organizationId: ACME,
      organizationName: "Acme",
      invitedUserEmail: "kari@x.test",
      role: "Member" as const,
      status: "Pending" as const,
      expiryUtc: "2026-11-01T00:00:00.000Z",
      invitedByDisplayName: "Mia",
      createdOnUtc: "2026-10-20T00:00:00.000Z",
    };
    orgApi.getOrganizationInvitations.mockResolvedValue([invite]);
    last().emit("InvitationsChanged", { organizationId: ACME });
    await flush();
    expect(members.invitations.map((i) => i.id)).toEqual(["inv1"]);

    orgApi.getMyInvitations.mockResolvedValue([{ ...invite, id: "inv2", organizationId: GLOBEX, organizationName: "Globex" }]);
    last().emit("MyInvitationsChanged", {});
    await flush();
    expect(orgStore.invitations.map((i) => i.id)).toEqual(["inv2"]);
  });
});
