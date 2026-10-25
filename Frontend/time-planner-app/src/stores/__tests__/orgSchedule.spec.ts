/**
 * The organization schedule (3C):
 * - the org PlannerSource never blocks an overlap but warns about tasks of the same people, while
 *   My planner's source still blocks (Q3);
 * - orgScheduleStore drops answers nobody asks for any more (week, member filter or org switched
 *   mid-load, logout) and re-asks when a change was made mid-load;
 * - failed changes roll back; Undo of a delete re-creates the task for the same people;
 * - My planner follows changes made in the schedule (syncPersonalCopy);
 * - a paste into an org schedule creates an org task for the people §8 Q-C names, while My planner
 *   keeps pasting personal copies.
 * The API layer is mocked; no network.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import type { Task, TaskCapabilities } from "@/types";
import type { Organization, OrgRole } from "@/types/org";

vi.mock("@/services/orgService", () => ({
  orgService: {
    getOrganizationTasks: vi.fn(),
    createOrganizationTask: vi.fn(),
    createOwnOrganizationTask: vi.fn(),
    updateOrganizationTask: vi.fn(),
    setTaskAssignees: vi.fn(),
    deleteOrganizationTask: vi.fn(),
    getSelectableMembers: vi.fn(),
  },
}));
vi.mock("@/services/apiDataService", () => ({
  apiDataService: {
    getTasks: vi.fn(),
    getTasksForDay: vi.fn(),
    createTask: vi.fn(),
    getMyProfile: vi.fn(),
    deleteOrganizationTask: vi.fn(),
    createOrganizationTask: vi.fn(),
  },
}));
vi.mock("@/services/authService", () => ({ authService: { revokeRefreshToken: vi.fn() } }));

import { orgService } from "@/services/orgService";
import { apiDataService } from "@/services/apiDataService";
import { resetCurrentUserCache } from "@/composables/useCurrentUser";
import { createPersonalPlannerSource } from "@/components/planner/plannerSource";
import { createOrgPlannerSource, orgPasteContext } from "@/components/planner/orgPlannerSource";
import { resolveOrgPasteAssignees, type OrgPasteContext } from "@/lib/taskClipboard";
import { useAuthStore } from "../authStore";
import { useTaskStore } from "../taskStore";
import { useUIStore } from "../uiStore";
import { useOrgStore } from "../orgStore";
import { useOrgScheduleStore } from "../orgScheduleStore";
import { useClipboardStore } from "../clipboardStore";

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

const orgApi = vi.mocked(orgService);
const personalApi = vi.mocked(apiDataService);
const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const b64url = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const jwt = (claims: Record<string, unknown>) => `${b64url({ alg: "HS256", typ: "JWT" })}.${b64url(claims)}.signature`;

const ACME = "9f0c2b4e-1d2a-4c3b-8e7f-0a1b2c3d4e5f";
const GLOBEX = "5d1e7a90-2b3c-4d5e-8f60-718293a4b5c6";
const ME = "3f2504e0-4f89-11d3-9a0c-0305e82c3301";
const KARI = "6a1b2c3d-0000-4000-8000-0000000000b1";
const OLA = "6a1b2c3d-0000-4000-8000-0000000000b2";
const FORMER = "6a1b2c3d-0000-4000-8000-0000000000b9";
const NAMES: Record<string, string> = { [ME]: "Mia Admin", [KARI]: "Kari Nordmann", [OLA]: "Ola Hansen" };

const CATEGORY = { id: "c1", name: "Work", color: "#2F7FE0" };
const ADMIN: TaskCapabilities = { canEdit: true, canDelete: true, canReassign: true };
const MEMBER_OWN: TaskCapabilities = { canEdit: true, canDelete: true, canReassign: false };
const WEEK1 = { start: "2026-10-05T00:00:00.000Z", end: "2026-10-12T00:00:00.000Z" };
const WEEK2 = { start: "2026-10-12T00:00:00.000Z", end: "2026-10-19T00:00:00.000Z" };

function orgTask(
  id: string,
  start: string,
  assigneeIds: string[],
  options: { title?: string; duration?: number; org?: string; caps?: TaskCapabilities; categoryId?: string } = {}
): Task {
  return {
    id,
    title: options.title ?? id,
    start,
    duration: options.duration ?? 1,
    categoryId: options.categoryId ?? CATEGORY.id,
    categoryName: CATEGORY.name,
    categoryColor: CATEGORY.color,
    organizationId: options.org ?? ACME,
    organizationName: options.org === GLOBEX ? "Globex" : "Acme",
    assignees: assigneeIds.map((userId) => ({ userId, displayName: NAMES[userId] ?? "", email: `${userId}@example.test` })),
    createdBy: { userId: ME, displayName: NAMES[ME]! },
    capabilities: options.caps ?? ADMIN,
  };
}

function organization(id: string, name: string, myRole: OrgRole): Organization {
  return {
    id,
    name,
    ownerId: "owner",
    timeZoneId: "America/New_York",
    color: "#2F7FE0",
    myRole,
    memberJoinCode: null,
    memberJoinCodeExpiryUtc: null,
    adminJoinCode: null,
    adminJoinCodeExpiryUtc: null,
  };
}

function setup(role: OrgRole = "Admin") {
  memory.clear();
  const token = jwt({ sub: ME });
  memory.set("accessToken", token);
  memory.set("refreshToken", "refresh");
  setActivePinia(createPinia());
  resetCurrentUserCache();
  const auth = useAuthStore();
  auth.accessToken = token;
  auth.refreshToken = "refresh";
  const orgStore = useOrgStore();
  orgStore.orgs = [organization(ACME, "Acme", role), organization(GLOBEX, "Globex", role)];
  const taskStore = useTaskStore();
  taskStore.categories = [CATEGORY];
  return { auth, orgStore, taskStore, store: useOrgScheduleStore(), ui: useUIStore(), clipboard: useClipboardStore() };
}

/** Load ACME's WEEK1 (everyone) with `tasks`. */
async function loaded(store: ReturnType<typeof useOrgScheduleStore>, tasks: Task[]) {
  orgApi.getOrganizationTasks.mockResolvedValueOnce(tasks);
  await store.load(ACME, WEEK1, null);
}

const ids = (tasks: readonly Task[]) => tasks.map((t) => t.id);

beforeEach(() => {
  vi.resetAllMocks();
  orgApi.updateOrganizationTask.mockResolvedValue(undefined);
  orgApi.setTaskAssignees.mockResolvedValue(undefined);
  orgApi.deleteOrganizationTask.mockResolvedValue(undefined);
  orgApi.getOrganizationTasks.mockResolvedValue([]);
  orgApi.createOrganizationTask.mockImplementation(async (orgId, input) => ({
    ...orgTask("created", input.start, input.assigneeIds, { org: orgId }),
    title: input.title,
    duration: input.duration,
    categoryId: input.categoryId,
  }));
  orgApi.createOwnOrganizationTask.mockImplementation(async (orgId, input) => ({
    ...orgTask("created-own", input.start, [ME], { org: orgId, caps: MEMBER_OWN }),
    title: input.title,
    duration: input.duration,
    categoryId: input.categoryId,
  }));
  personalApi.getTasks.mockResolvedValue([]);
  personalApi.getTasksForDay.mockResolvedValue([]);
  personalApi.createTask.mockImplementation(async (data) => ({
    ...data,
    id: "personal-copy",
    categoryName: CATEGORY.name,
    categoryColor: CATEGORY.color,
  }));
  personalApi.deleteOrganizationTask.mockResolvedValue(undefined);
  personalApi.createOrganizationTask.mockImplementation(async (orgId, data, assigneeIds) => ({
    ...orgTask("recreated", data.start, assigneeIds ?? [ME], { org: orgId }),
    title: data.title,
    duration: data.duration,
    categoryId: data.categoryId,
  }));
});

// ---------------------------------------------------------------------------------------------
describe("PlannerSource: overlaps (Q3)", () => {
  it("org schedule: an overlap never blocks; only tasks of the same people are warnings", async () => {
    const { store } = setup();
    const standup = orgTask("standup", "2026-10-05T09:30:00.000Z", [KARI, ME]); // overlaps, shares Kari
    const ops = orgTask("ops", "2026-10-05T09:00:00.000Z", [OLA]); // overlaps, someone else
    const review = orgTask("review", "2026-10-05T10:00:00.000Z", [KARI]); // only touches (half-open)
    const call = orgTask("call", "2026-10-05T14:00:00.000Z", [KARI]);
    await loaded(store, [standup, ops, review, call]);
    const source = createOrgPlannerSource(ACME);

    const moved = { ...call, start: "2026-10-05T09:00:00.000Z" };
    expect(source.conflictOf(moved)).toBeUndefined();
    expect(ids(source.warningsOf(moved))).toEqual(["standup"]);
  });

  it("My planner still blocks a personal task on any loaded task, an assigned org task too", () => {
    const { taskStore } = setup();
    const gym: Task = { ...orgTask("gym", "2026-10-05T07:00:00.000Z", []), organizationId: null, assignees: [], capabilities: undefined };
    const assigned = orgTask("assigned", "2026-10-05T09:00:00.000Z", [ME]);
    taskStore.tasks = [gym, assigned];
    const source = createPersonalPlannerSource();

    const moved: Task = { ...gym, start: "2026-10-05T09:30:00.000Z" };
    expect(source.conflictOf(moved)?.id).toBe("assigned");
    expect(source.conflictOf({ ...gym, start: "2026-10-05T10:00:00.000Z" })).toBeUndefined(); // touching is fine
    expect(source.warningsOf(moved)).toEqual([]);
  });

  it("a move onto a task of the same person is saved (no client refusal) and the toast says so", async () => {
    const { store, ui } = setup();
    const standup = orgTask("standup", "2026-10-05T09:30:00.000Z", [KARI, ME], { title: "Standup" });
    const call = orgTask("call", "2026-10-05T14:00:00.000Z", [KARI], { title: "Customer call" });
    await loaded(store, [standup, call]);

    const ok = await store.move({ ...call, start: "2026-10-05T09:00:00.000Z" }, call);

    expect(ok).toBe(true);
    expect(orgApi.updateOrganizationTask).toHaveBeenCalledWith(ACME, "call", {
      title: "Customer call",
      start: "2026-10-05T09:00:00.000Z",
      duration: 1,
      categoryId: CATEGORY.id,
    });
    expect(store.tasks.find((t) => t.id === "call")?.start).toBe("2026-10-05T09:00:00.000Z");
    expect(ui.toast.message).toBe("Overlaps “Standup” for Kari Nordmann");
  });
});

// ---------------------------------------------------------------------------------------------
describe("orgScheduleStore: answers nobody asks for any more are dropped", () => {
  it("week switched mid-load: the earlier week's late answer never replaces the new week", async () => {
    const { store } = setup();
    const week1 = deferred<Task[]>();
    orgApi.getOrganizationTasks.mockReturnValueOnce(week1.promise);
    orgApi.getOrganizationTasks.mockResolvedValueOnce([orgTask("w2", "2026-10-13T09:00:00.000Z", [KARI])]);

    const first = store.load(ACME, WEEK1, null);
    await store.load(ACME, WEEK2, null);
    week1.resolve([orgTask("w1", "2026-10-06T09:00:00.000Z", [KARI])]);
    await first;

    expect(ids(store.tasks)).toEqual(["w2"]);
    expect(store.range).toEqual(WEEK2);
    expect(store.isLoading).toBe(false);
  });

  it("member filter switched mid-load: the others go at once and the late 'everyone' answer is dropped", async () => {
    const { store } = setup();
    const kari = orgTask("kari", "2026-10-06T09:00:00.000Z", [KARI]);
    const ola = orgTask("ola", "2026-10-06T11:00:00.000Z", [OLA]);
    await loaded(store, [kari, ola]);

    const everyone = deferred<Task[]>();
    const onlyOla = deferred<Task[]>();
    orgApi.getOrganizationTasks.mockReturnValueOnce(everyone.promise).mockReturnValueOnce(onlyOla.promise);
    const retry = store.reload();
    const filtered = store.load(ACME, WEEK1, OLA);
    expect(ids(store.tasks)).toEqual(["ola"]); // hidden before the answer arrives
    expect(orgApi.getOrganizationTasks).toHaveBeenLastCalledWith(ACME, WEEK1, OLA);

    onlyOla.resolve([ola]);
    await filtered;
    everyone.resolve([kari, ola]);
    await retry;

    expect(ids(store.tasks)).toEqual(["ola"]);
    expect(store.memberId).toBe(OLA);
  });

  it("org switched mid-load: the old org's tasks go at once and its late answer is dropped", async () => {
    const { store } = setup();
    await loaded(store, [orgTask("acme-1", "2026-10-06T09:00:00.000Z", [KARI])]);

    const acmeAgain = deferred<Task[]>();
    orgApi.getOrganizationTasks.mockReturnValueOnce(acmeAgain.promise);
    const stale = store.reload();
    const globex = deferred<Task[]>();
    orgApi.getOrganizationTasks.mockReturnValueOnce(globex.promise);
    const next = store.load(GLOBEX, WEEK1, null);
    expect(store.tasks).toEqual([]); // never another org's tasks on this org's grid
    expect(createOrgPlannerSource(ACME).tasks()).toEqual([]);

    globex.resolve([orgTask("globex-1", "2026-10-06T10:00:00.000Z", [KARI], { org: GLOBEX })]);
    await next;
    acmeAgain.resolve([orgTask("acme-1", "2026-10-06T09:00:00.000Z", [KARI])]);
    await stale;

    expect(store.orgId).toBe(GLOBEX);
    expect(ids(store.tasks)).toEqual(["globex-1"]);
  });

  it("an answer that arrives after logout is dropped: nothing of the old session stays", async () => {
    const { auth, store } = setup();
    const answer = deferred<Task[]>();
    orgApi.getOrganizationTasks.mockReturnValueOnce(answer.promise);
    const pending = store.load(ACME, WEEK1, null);

    await auth.logout();
    answer.resolve([orgTask("acme-1", "2026-10-06T09:00:00.000Z", [KARI])]);
    await pending;

    expect(store.tasks).toEqual([]);
    expect(store.orgId).toBeNull();
    expect(store.isLoading).toBe(false);
    expect(store.error).toBeNull();
  });

  it("a change made mid-load is kept: the possibly older answer is asked again", async () => {
    const { store } = setup();
    const call = orgTask("call", "2026-10-05T14:00:00.000Z", [KARI]);
    await loaded(store, [call]);

    const stale = deferred<Task[]>();
    orgApi.getOrganizationTasks.mockReturnValueOnce(stale.promise);
    const reload = store.reload();
    const moved = { ...call, start: "2026-10-05T09:00:00.000Z" };
    expect(await store.move(moved, call)).toBe(true);

    orgApi.getOrganizationTasks.mockResolvedValueOnce([moved]);
    stale.resolve([call]); // the server answered before it saved the move
    await reload;
    expect(store.tasks[0]!.start).toBe("2026-10-05T09:00:00.000Z"); // not overwritten
    await flush();

    expect(orgApi.getOrganizationTasks).toHaveBeenCalledTimes(3);
    expect(store.tasks.map((t) => t.start)).toEqual(["2026-10-05T09:00:00.000Z"]);
  });
});

// ---------------------------------------------------------------------------------------------
describe("orgScheduleStore: rollback and Undo", () => {
  it("a refused move goes back where it was", async () => {
    const { store, ui } = setup();
    const call = orgTask("call", "2026-10-05T14:00:00.000Z", [KARI]);
    await loaded(store, [call]);
    orgApi.updateOrganizationTask.mockRejectedValueOnce({ response: { status: 500, data: { message: "Boom" } } });

    expect(await store.move({ ...call, start: "2026-10-05T09:00:00.000Z" }, call)).toBe(false);

    expect(store.tasks.map((t) => t.start)).toEqual(["2026-10-05T14:00:00.000Z"]);
    expect(ui.toast.type).toBe("error");
  });

  it("a 403 reloads the week: the server's version (and capabilities) replace the local one", async () => {
    const { store } = setup();
    const call = orgTask("call", "2026-10-05T14:00:00.000Z", [KARI]);
    await loaded(store, [call]);
    const nowReadOnly = { ...call, capabilities: { canEdit: false, canDelete: false, canReassign: false } };
    orgApi.getOrganizationTasks.mockResolvedValueOnce([nowReadOnly]);
    orgApi.updateOrganizationTask.mockRejectedValueOnce({ response: { status: 403, data: { message: "Forbidden" } } });

    expect(await store.move({ ...call, start: "2026-10-05T09:00:00.000Z" }, call)).toBe(false);
    await flush();

    expect(orgApi.getOrganizationTasks).toHaveBeenCalledTimes(2);
    expect(store.tasks.map((t) => t.start)).toEqual(["2026-10-05T14:00:00.000Z"]);
    expect(createOrgPlannerSource(ACME).canEdit(store.tasks[0]!)).toBe(false);
  });

  it("a task deleted meanwhile (404) leaves the schedule and My planner", async () => {
    const { store, taskStore, ui } = setup();
    const call = orgTask("call", "2026-10-05T14:00:00.000Z", [ME, KARI]);
    personalApi.getTasks.mockResolvedValueOnce([call]);
    await taskStore.fetchTasksForRange(WEEK1);
    await loaded(store, [call]);
    orgApi.updateOrganizationTask.mockRejectedValueOnce({ response: { status: 404, data: { message: "Task not found." } } });

    expect(await store.move({ ...call, start: "2026-10-05T09:00:00.000Z" }, call)).toBe(false);

    expect(store.tasks).toEqual([]);
    expect(taskStore.tasks).toEqual([]);
    expect(ui.toast.message).toBe("This task was deleted in the meantime.");
  });

  it("a refused delete puts the task back", async () => {
    const { store, ui } = setup();
    const a = orgTask("a", "2026-10-05T09:00:00.000Z", [KARI]);
    const b = orgTask("b", "2026-10-05T11:00:00.000Z", [KARI]);
    await loaded(store, [a, b]);
    orgApi.deleteOrganizationTask.mockRejectedValueOnce({ response: { status: 500, data: { message: "Boom" } } });
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    expect(await store.remove("a")).toBe(false);

    expect(ids(store.tasks)).toEqual(["a", "b"]);
    expect(ui.toast.type).toBe("error");
  });

  it("Undo of a delete re-creates the task for the same people, in a category of mine", async () => {
    const { store, ui } = setup("Admin");
    // Created by another admin, in their category (not mine).
    const review = orgTask("review", "2026-10-06T09:00:00.000Z", [KARI, OLA], { title: "Review", duration: 1.5, categoryId: "their-category" });
    await loaded(store, [review]);

    await store.remove("review");
    expect(orgApi.deleteOrganizationTask).toHaveBeenCalledWith(ACME, "review");
    expect(store.tasks).toEqual([]);
    expect(ui.runToastUndo()).toBe(true);
    await flush();

    expect(orgApi.createOrganizationTask).toHaveBeenCalledWith(ACME, {
      title: "Review",
      start: "2026-10-06T09:00:00.000Z",
      duration: 1.5,
      categoryId: CATEGORY.id,
      assigneeIds: [KARI, OLA],
    });
    expect(orgApi.createOwnOrganizationTask).not.toHaveBeenCalled();
    expect(ids(store.tasks)).toEqual(["created"]);
  });

  it("My planner's Undo of a deleted org task also re-creates it in a category of mine", async () => {
    const { taskStore, ui } = setup("Admin");
    // Assigned to me by another admin, in their category: the server refuses it on create.
    const review = orgTask("review", "2026-10-06T09:00:00.000Z", [ME, KARI], { title: "Review", categoryId: "their-category" });
    taskStore.tasks = [review];

    await taskStore.deleteTask("review");
    expect(ui.runToastUndo()).toBe(true);
    await flush();

    expect(personalApi.createOrganizationTask).toHaveBeenCalledWith(
      ACME,
      { title: "Review", start: "2026-10-06T09:00:00.000Z", duration: 1, categoryId: CATEGORY.id },
      [ME, KARI]
    );
    expect(ids(taskStore.tasks)).toEqual(["recreated"]);
  });

  it("a member's Undo re-creates their own task for themselves (/tasks/personal)", async () => {
    const { store, ui } = setup("Member");
    const prep = orgTask("prep", "2026-10-06T13:00:00.000Z", [ME], { title: "Prep", caps: MEMBER_OWN });
    await loaded(store, [prep]);

    await store.remove("prep");
    expect(ui.runToastUndo()).toBe(true);
    await flush();

    expect(orgApi.createOwnOrganizationTask).toHaveBeenCalledWith(ACME, {
      title: "Prep",
      start: "2026-10-06T13:00:00.000Z",
      duration: 1,
      categoryId: CATEGORY.id,
    });
    expect(orgApi.createOrganizationTask).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------------------------
describe("syncPersonalCopy: My planner follows the org schedule (D7)", () => {
  async function plannerWeek1() {
    const ctx = setup();
    await ctx.taskStore.fetchTasksForRange(WEEK1);
    return ctx;
  }

  it("assigned to me in the loaded week: shown once, and replaced by later changes", async () => {
    const { taskStore } = await plannerWeek1();
    const standup = orgTask("standup", "2026-10-06T09:00:00.000Z", [KARI, ME], { title: "Standup" });

    taskStore.syncPersonalCopy(standup, ME);
    taskStore.syncPersonalCopy({ ...standup, title: "Daily standup" }, ME.toUpperCase());

    expect(taskStore.tasks.map((t) => [t.id, t.title])).toEqual([["standup", "Daily standup"]]);
  });

  it("moved to another week, or I'm no longer assigned: it leaves My planner", async () => {
    const { taskStore } = await plannerWeek1();
    const standup = orgTask("standup", "2026-10-06T09:00:00.000Z", [KARI, ME]);
    taskStore.syncPersonalCopy(standup, ME);

    taskStore.syncPersonalCopy({ ...standup, start: "2026-10-13T09:00:00.000Z" }, ME);
    expect(taskStore.tasks).toEqual([]);

    taskStore.syncPersonalCopy(standup, ME); // moved back
    expect(ids(taskStore.tasks)).toEqual(["standup"]);
    taskStore.syncPersonalCopy({ ...standup, assignees: standup.assignees!.filter((a) => a.userId !== ME) }, ME);
    expect(taskStore.tasks).toEqual([]);
  });

  it("someone else's task never enters My planner", async () => {
    const { taskStore } = await plannerWeek1();
    taskStore.syncPersonalCopy(orgTask("ops", "2026-10-06T09:00:00.000Z", [OLA]), ME);
    expect(taskStore.tasks).toEqual([]);
  });

  it("reassigning in the schedule: adding me shows the task in My planner, taking me off removes it", async () => {
    const { store, taskStore } = await plannerWeek1();
    const review = orgTask("review", "2026-10-06T09:00:00.000Z", [KARI]);
    await loaded(store, [review]);

    expect(await store.setAssignees(review, [KARI, ME])).toBe(true);
    expect(orgApi.setTaskAssignees).toHaveBeenCalledWith(ACME, "review", [KARI, ME]);
    expect(ids(taskStore.tasks)).toEqual(["review"]);

    expect(await store.setAssignees(store.tasks[0]!, [KARI])).toBe(true);
    expect(taskStore.tasks).toEqual([]);
    expect(ids(store.tasks)).toEqual(["review"]); // still on the org schedule (everyone)
  });
});

// ---------------------------------------------------------------------------------------------
describe("paste into an org schedule (§8 Q-C)", () => {
  const context = (overrides: Partial<OrgPasteContext> = {}): OrgPasteContext => ({
    orgId: ACME,
    role: "Admin",
    meId: ME,
    filterMemberId: null,
    activeMemberIds: [ME, KARI, OLA],
    ...overrides,
  });

  it("Owner/Admin, copied in this org: for the copied people who are still members", () => {
    const copied = { sourceOrgId: ACME.toUpperCase(), assigneeIds: [KARI, FORMER, KARI.toUpperCase()] };
    expect(resolveOrgPasteAssignees(copied, context({ filterMemberId: OLA }))).toEqual([KARI]);
    // Nobody of them is still a member: the filtered member instead.
    expect(resolveOrgPasteAssignees({ sourceOrgId: ACME, assigneeIds: [FORMER] }, context({ filterMemberId: OLA }))).toEqual([OLA]);
  });

  it("Owner/Admin, copied elsewhere (another org, My planner): the filtered member, else me", () => {
    const fromGlobex = { sourceOrgId: GLOBEX, assigneeIds: [KARI] };
    expect(resolveOrgPasteAssignees(fromGlobex, context({ filterMemberId: OLA }))).toEqual([OLA]);
    expect(resolveOrgPasteAssignees(fromGlobex, context({ role: "Owner" }))).toEqual([ME]);
    expect(resolveOrgPasteAssignees({ sourceOrgId: null, assigneeIds: [] }, context())).toEqual([ME]);
  });

  it("a Member always pastes for themselves (null = /tasks/personal)", () => {
    const copied = { sourceOrgId: ACME, assigneeIds: [KARI] };
    expect(resolveOrgPasteAssignees(copied, context({ role: "Member", filterMemberId: KARI }))).toBeNull();
  });

  it("the same copy: My planner pastes a personal task, the org schedule an org task for the same people, overlap or not", async () => {
    const { store, clipboard, orgStore, taskStore, ui } = setup("Admin");
    orgStore.selectable = { [ACME]: [ME, KARI, OLA].map((userId) => ({ userId, userEmail: `${userId}@example.test`, displayName: NAMES[userId]! })) };
    const standup = orgTask("standup", "2026-10-06T09:00:00.000Z", [KARI], { title: "Standup" });
    await loaded(store, [standup]);
    clipboard.copy(standup);

    const personal = await clipboard.paste("2026-10-07T09:00:00.000Z");
    expect(personal?.id).toBe("personal-copy");
    expect(personalApi.createTask).toHaveBeenCalledWith(expect.objectContaining({ title: "Standup", start: "2026-10-07T09:00:00.000Z" }));
    expect(personalApi.createTask.mock.calls[0]![0]).not.toHaveProperty("organizationId");
    expect(orgApi.createOrganizationTask).not.toHaveBeenCalled();
    expect(ids(taskStore.tasks)).toEqual(["personal-copy"]);

    // Onto Kari's standup: an org task for Kari, saved and mentioned, never refused.
    const pasted = await clipboard.pasteToOrg("2026-10-06T09:30:00.000Z", orgPasteContext(ACME));
    expect(pasted?.id).toBe("created");
    expect(orgApi.createOrganizationTask).toHaveBeenCalledWith(ACME, {
      title: "Standup",
      start: "2026-10-06T09:30:00.000Z",
      duration: 1,
      categoryId: CATEGORY.id,
      assigneeIds: [KARI],
    });
    expect(ids(store.tasks)).toEqual(["standup", "created"]);
    expect(ui.toast.message).toBe("Pasted “Standup” · Overlaps “Standup” for Kari Nordmann");
  });

  it("a Member's paste into the schedule is their own org task", async () => {
    const { store, clipboard } = setup("Member");
    const prep = orgTask("prep", "2026-10-06T13:00:00.000Z", [ME], { title: "Prep", caps: MEMBER_OWN });
    await loaded(store, [prep]);
    clipboard.copy(prep);

    await clipboard.pasteToOrg("2026-10-07T13:00:00.000Z", orgPasteContext(ACME));

    expect(orgApi.createOwnOrganizationTask).toHaveBeenCalledWith(ACME, expect.objectContaining({ title: "Prep", start: "2026-10-07T13:00:00.000Z" }));
    expect(orgApi.createOrganizationTask).not.toHaveBeenCalled();
  });
});
