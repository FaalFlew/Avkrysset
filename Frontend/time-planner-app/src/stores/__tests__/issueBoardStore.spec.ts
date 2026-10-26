/**
 * issueBoardStore: optimistic moves/deletes roll back on network and server errors, a 404 removes
 * the issue (a delete's 404 is "already gone", not an error), a 409 refetches so the board shows
 * what the server has, Undo re-creates a deleted issue, a promote of an already converted issue
 * (another tab) leaves the board consistent, and answers that arrive after an org switch, a logout
 * or a local change never overwrite the newer state. The services are mocked; no network.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import type { Issue, IssueBoard } from "@/types/org";
import type { Task } from "@/types";

vi.mock("@/services/apiService", () => ({
  default: {},
  abortSessionRequests: vi.fn(),
  onForbidden: vi.fn(() => () => undefined),
}));
vi.mock("@/services/authService", () => ({ authService: { revokeRefreshToken: vi.fn() } }));
vi.mock("@/services/orgService", () => ({
  orgService: {
    getIssueBoard: vi.fn(),
    moveIssue: vi.fn(),
    deleteIssue: vi.fn(),
    createIssue: vi.fn(),
    promoteIssue: vi.fn(),
    deletePanel: vi.fn(),
    getMyMembership: vi.fn(),
    getOrganization: vi.fn(),
  },
}));

import { orgService } from "@/services/orgService";
import { useAuthStore } from "../authStore";
import { useIssueBoardStore } from "../issueBoardStore";
import { useTaskStore } from "../taskStore";
import { useUIStore } from "../uiStore";
import { findIssue, findPanel } from "@/lib/board";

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

const api = vi.mocked(orgService);
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

const ACME = "9f0c2b4e-1d2a-4c3b-8e7f-0a1b2c3d4e5f";
const BETA = "1b2c3d4e-5f60-4718-9a0b-c1d2e3f40516";

function issue(id: string, panelId: string, minute: number, extra: Partial<Issue> = {}): Issue {
  return {
    id,
    title: `Issue ${id}`,
    notes: null,
    categoryId: "cat-mine",
    categoryName: "Work",
    categoryColor: "#2F7FE0",
    organizationId: ACME,
    issuePanelId: panelId,
    convertedToTaskId: null,
    createdOnUtc: `2026-10-20T10:${String(minute).padStart(2, "0")}:00.000Z`,
    ...extra,
  };
}

function boardOf(panels: Record<string, Issue[]>, orgId = ACME, name = "Acme"): IssueBoard {
  return {
    organizationId: orgId,
    organizationName: name,
    panels: Object.entries(panels).map(([id, issues]) => ({ id, name: id === "todo" ? "To do" : "Doing", issues })),
  };
}

const serverBoard = () => boardOf({ todo: [issue("i1", "todo", 1), issue("i2", "todo", 2)], doing: [issue("i3", "doing", 3)] });

const panelIds = (store: ReturnType<typeof useIssueBoardStore>, panelId: string) =>
  findPanel(store.board!, panelId)?.issues.map((i) => i.id);

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const httpError = (status: number, message?: string) =>
  Object.assign(new Error(`HTTP ${status}`), { response: { status, data: message ? { message } : undefined } });
const networkError = () => Object.assign(new Error("Network Error"), { code: "ERR_NETWORK", request: {} });

function signIn(user: string) {
  useAuthStore()._startSession(`access-${user}`, `refresh-${user}`);
}

async function openAcme() {
  api.getIssueBoard.mockResolvedValueOnce(serverBoard());
  const store = useIssueBoardStore();
  await store.open(ACME);
  return store;
}

beforeEach(() => {
  memory.clear();
  vi.clearAllMocks();
  setActivePinia(createPinia());
  signIn("admin");
});

describe("optimistic move", () => {
  it.each([
    ["network", networkError()],
    ["5xx", httpError(503)],
  ])("rolls back to the exact position on a %s error and says so", async (_label, error) => {
    const store = await openAcme();
    const request = deferred<void>();
    api.moveIssue.mockReturnValueOnce(request.promise);

    const moving = store.moveIssue("i1", "doing");
    expect(panelIds(store, "doing")).toEqual(["i1", "i3"]); // shown at once
    expect(store.isBusy("i1")).toBe(true);

    request.reject(error);
    expect(await moving).toBe(false);
    expect(panelIds(store, "todo")).toEqual(["i1", "i2"]);
    expect(panelIds(store, "doing")).toEqual(["i3"]);
    expect(store.isBusy("i1")).toBe(false);
    expect(useUIStore().toast).toMatchObject({ type: "error", isVisible: true });
  });

  it("404: the issue is gone — removed, toast, and the board is refetched", async () => {
    const store = await openAcme();
    api.moveIssue.mockRejectedValueOnce(httpError(404, "Issue not found in this organization."));
    api.getIssueBoard.mockResolvedValueOnce(boardOf({ todo: [issue("i2", "todo", 2)], doing: [issue("i3", "doing", 3)] }));

    expect(await store.moveIssue("i1", "doing")).toBe(false);
    expect(findIssue(store.board!, "i1")).toBeNull();
    expect(useUIStore().toast.message).toBe("Issue not found in this organization.");
    await flush();
    expect(api.getIssueBoard).toHaveBeenCalledTimes(2);
  });

  it("404 for a deleted target panel: the refetch brings the issue back where it really is", async () => {
    const store = await openAcme();
    api.moveIssue.mockRejectedValueOnce(httpError(404, "The target issue panel does not exist in this organization."));
    api.getIssueBoard.mockResolvedValueOnce(boardOf({ todo: [issue("i1", "todo", 1), issue("i2", "todo", 2)] }));

    await store.moveIssue("i1", "doing");
    await flush();
    expect(panelIds(store, "todo")).toEqual(["i1", "i2"]);
    expect(findPanel(store.board!, "doing")).toBeUndefined();
  });

  it("409: rolls back, shows the server's reason and refetches the server's board", async () => {
    const store = await openAcme();
    api.moveIssue.mockRejectedValueOnce(httpError(409, "Cannot move an issue that has already been converted to a task."));
    // Someone promoted i1 meanwhile: the server's board no longer lists it.
    api.getIssueBoard.mockResolvedValueOnce(boardOf({ todo: [issue("i2", "todo", 2)], doing: [issue("i3", "doing", 3)] }));

    expect(await store.moveIssue("i1", "doing")).toBe(false);
    expect(useUIStore().toast.message).toBe("Cannot move an issue that has already been converted to a task.");
    await flush();
    expect(panelIds(store, "todo")).toEqual(["i2"]);
    expect(panelIds(store, "doing")).toEqual(["i3"]);
  });

  it("Undo moves it back through the same request path", async () => {
    const store = await openAcme();
    api.moveIssue.mockResolvedValue(undefined);
    expect(await store.moveIssue("i1", "doing")).toBe(true);

    expect(useUIStore().runToastUndo()).toBe(true);
    await flush();
    expect(api.moveIssue).toHaveBeenLastCalledWith(ACME, "i1", "todo");
    expect(panelIds(store, "todo")).toEqual(["i1", "i2"]);
  });

  it("a board load that overlaps the move never puts the card back; it is asked again afterwards", async () => {
    const store = await openAcme();
    const move = deferred<void>();
    api.moveIssue.mockReturnValueOnce(move.promise);
    const staleLoad = deferred<IssueBoard>();
    api.getIssueBoard.mockReturnValueOnce(staleLoad.promise);

    const moving = store.moveIssue("i1", "doing");
    const loading = store.load(); // e.g. "Show scheduled" toggled while the move is on its way
    staleLoad.resolve(serverBoard()); // answered before the server applied the move
    await loading;
    expect(panelIds(store, "doing")).toEqual(["i1", "i3"]);

    api.getIssueBoard.mockResolvedValueOnce(boardOf({ todo: [issue("i2", "todo", 2)], doing: [issue("i1", "doing", 1), issue("i3", "doing", 3)] }));
    move.resolve();
    await moving;
    await flush();
    expect(api.getIssueBoard).toHaveBeenCalledTimes(3);
    expect(panelIds(store, "doing")).toEqual(["i1", "i3"]);
  });
});

describe("delete + Undo", () => {
  it("a 404 means already gone: removed with the normal Undo toast, no error", async () => {
    const store = await openAcme();
    api.deleteIssue.mockRejectedValueOnce(httpError(404, "Issue not found in this organization."));

    expect(await store.deleteIssue("i2")).toBe(true);
    expect(panelIds(store, "todo")).toEqual(["i1"]);
    expect(useUIStore().toast).toMatchObject({ type: "info", message: "Deleted “Issue i2”", undo: true });
  });

  it("409 (converted in another tab): says why and ends up as the server has it, not as an editable card", async () => {
    const store = await openAcme();
    api.deleteIssue.mockRejectedValueOnce(httpError(409, "Cannot delete an issue that has already been converted to a task. Delete the task instead."));
    api.getIssueBoard.mockResolvedValueOnce(boardOf({ todo: [issue("i1", "todo", 1)], doing: [issue("i3", "doing", 3)] }));

    expect(await store.deleteIssue("i2")).toBe(false);
    expect(useUIStore().toast.message).toBe("Cannot delete an issue that has already been converted to a task. Delete the task instead.");
    await flush();
    expect(panelIds(store, "todo")).toEqual(["i1"]);
    expect(store.isBusy("i2")).toBe(false);
  });

  it("a network error puts the issue back", async () => {
    const store = await openAcme();
    api.deleteIssue.mockRejectedValueOnce(networkError());
    expect(await store.deleteIssue("i2")).toBe(false);
    expect(panelIds(store, "todo")).toEqual(["i1", "i2"]);
    expect(useUIStore().toast.type).toBe("error");
  });

  it("Undo re-creates it in its panel with one of my categories", async () => {
    const store = await openAcme();
    useTaskStore().categories = [
      { id: "my-other", name: "Other", color: "#888888" },
      { id: "my-work", name: "work", color: "#2F7FE0" },
    ];
    api.deleteIssue.mockResolvedValueOnce(undefined);
    // i2 carries another admin's category: Undo picks my category with the same name.
    store.board = { ...store.board!, panels: store.board!.panels.map((p) => ({ ...p, issues: p.issues.map((i) => (i.id === "i2" ? { ...i, categoryId: "someone-elses", notes: "Steps" } : i)) })) };
    await store.deleteIssue("i2");
    api.createIssue.mockResolvedValueOnce(issue("i2-new", "todo", 9, { title: "Issue i2", categoryId: "my-work" }));

    useUIStore().runToastUndo();
    await flush();
    expect(api.createIssue).toHaveBeenCalledWith(ACME, "todo", { title: "Issue i2", notes: "Steps", categoryId: "my-work" });
    expect(panelIds(store, "todo")).toEqual(["i1", "i2-new"]);
  });
});

describe("promote", () => {
  const task = { id: "task-1", title: "Issue i1" } as Task;
  const input = { start: "2026-11-02T08:00:00.000Z", duration: 1, assigneeIds: ["me"] };

  it("the card leaves the board, or keeps a Scheduled badge when scheduled issues are shown", async () => {
    const store = await openAcme();
    api.promoteIssue.mockResolvedValueOnce(task);
    await store.promoteIssue("i1", input);
    expect(panelIds(store, "todo")).toEqual(["i2"]);

    api.getIssueBoard.mockResolvedValueOnce(serverBoard());
    await store.setIncludeScheduled(true);
    api.promoteIssue.mockResolvedValueOnce({ ...task, id: "task-2" });
    await store.promoteIssue("i2", input);
    expect(findIssue(store.board!, "i2")?.issue.convertedToTaskId).toBe("task-2");
  });

  it("409 (already converted in another tab): throws for the dialog and refetches the board", async () => {
    const store = await openAcme();
    api.promoteIssue.mockRejectedValueOnce(httpError(409, "This issue has already been converted to a task."));
    api.getIssueBoard.mockResolvedValueOnce(boardOf({ todo: [issue("i2", "todo", 2)], doing: [issue("i3", "doing", 3)] }));

    await expect(store.promoteIssue("i1", input)).rejects.toMatchObject({ response: { status: 409 } });
    await flush();
    expect(findIssue(store.board!, "i1")).toBeNull();
    expect(store.isBusy("i1")).toBe(false);
  });

  it("404 (deleted meanwhile): the card leaves at once and the board is refetched", async () => {
    const store = await openAcme();
    api.promoteIssue.mockRejectedValueOnce(httpError(404, "Issue not found in this organization."));
    api.getIssueBoard.mockResolvedValueOnce(boardOf({ todo: [issue("i2", "todo", 2)], doing: [issue("i3", "doing", 3)] }));

    await expect(store.promoteIssue("i1", input)).rejects.toMatchObject({ response: { status: 404 } });
    expect(findIssue(store.board!, "i1")).toBeNull();
    await flush();
    expect(api.getIssueBoard).toHaveBeenCalledTimes(2);
  });
});

describe("stale answers", () => {
  it("drops a board that arrives after switching to another org", async () => {
    const store = useIssueBoardStore();
    const acme = deferred<IssueBoard>();
    api.getIssueBoard.mockReturnValueOnce(acme.promise);
    void store.open(ACME);

    api.getIssueBoard.mockResolvedValueOnce(boardOf({ todo: [] }, BETA, "Beta"));
    await store.open(BETA);
    acme.resolve(serverBoard());
    await flush();
    expect(store.board?.organizationName).toBe("Beta");
    expect(store.isLoading).toBe(false);
  });

  it("drops a board and a move failure that arrive after logout", async () => {
    const store = await openAcme();
    const move = deferred<void>();
    api.moveIssue.mockReturnValueOnce(move.promise);
    const moving = store.moveIssue("i1", "doing");
    const late = deferred<IssueBoard>();
    api.getIssueBoard.mockReturnValueOnce(late.promise);
    void store.load();

    useAuthStore()._clearTokens();
    store.reset();
    late.resolve(serverBoard());
    move.reject(networkError());
    await moving;
    await flush();
    expect(store.board).toBeNull();
    expect(useUIStore().toast.isVisible).toBe(false);
  });

  it("a deleted panel comes back in its place when the request fails", async () => {
    const store = await openAcme();
    api.deletePanel.mockRejectedValueOnce(httpError(500));
    expect(await store.deletePanel("todo")).toBe(false);
    expect(store.board!.panels.map((p) => p.id)).toEqual(["todo", "doing"]);
  });
});

describe("live removals (open dialogs close on them)", () => {
  it("reports what someone else deleted or scheduled, never the echo of my own delete", async () => {
    const store = await openAcme();
    api.deleteIssue.mockResolvedValueOnce(undefined);
    await store.deleteIssue("i1");
    store.applyLive({ type: "IssueDeleted", organizationId: ACME, panelId: "todo", issueId: "i1" }); // my echo
    expect(store.lastLiveRemoval).toBeNull();

    store.applyLive({ type: "IssueUpdated", organizationId: ACME, issue: issue("i2", "todo", 2, { convertedToTaskId: "t9" }) });
    expect(store.lastLiveRemoval).toEqual({ panels: [], issues: [{ id: "i2", title: "Issue i2", reason: "scheduled" }] });

    store.applyLive({ type: "PanelDeleted", organizationId: ACME, panelId: "doing" });
    expect(store.lastLiveRemoval).toEqual({
      panels: [{ id: "doing", name: "Doing" }],
      issues: [{ id: "i3", title: "Issue i3", reason: "deleted" }],
    });
  });
});
