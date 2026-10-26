/**
 * lib/board.ts: an issue always sits where the server lists it (creation order, no ordering
 * column), a move's Undo restores the exact position without discarding changes made meanwhile,
 * no operation can duplicate an issue across panels, and the promote request resolves the dialog's
 * date + time in the VIEWER's zone with the app's DST policy.
 */
import { describe, expect, it } from "vitest";
import type { Issue, IssueBoard } from "@/types/org";
import { findPanel, markScheduled, moveIssue, promotePayload, removeIssue, upsertIssue } from "../board";
import { addDays, dayRange, diffMinutes, type DateKey } from "../datetime";
import { TEST_ZONE, assertZoneApplied } from "./tz";

function issue(id: string, panelId: string, minute: number | null, extra: Partial<Issue> = {}): Issue {
  return {
    id,
    title: id,
    notes: null,
    categoryId: "cat",
    categoryName: "Work",
    categoryColor: "#2F7FE0",
    organizationId: "org",
    issuePanelId: panelId,
    convertedToTaskId: null,
    createdOnUtc: minute === null ? null : `2026-10-20T10:${String(minute).padStart(2, "0")}:00.000Z`,
    ...extra,
  };
}

function boardOf(panels: Record<string, Issue[]>): IssueBoard {
  return {
    organizationId: "org",
    organizationName: "Acme",
    panels: Object.entries(panels).map(([id, issues]) => ({ id, name: id.toUpperCase(), issues })),
  };
}

const ids = (board: IssueBoard, panelId: string) => findPanel(board, panelId)?.issues.map((i) => i.id);

describe("moving issues", () => {
  it("lands at the server position and Undo restores it exactly, keeping changes made meanwhile", () => {
    const board = boardOf({
      todo: [issue("a1", "todo", 1), issue("a2", "todo", 3), issue("a3", "todo", 5)],
      doing: [issue("b1", "doing", 2), issue("b2", "doing", 4)],
    });
    const move = moveIssue(board, "a2", "doing")!;

    expect(ids(move.board, "doing")).toEqual(["b1", "a2", "b2"]);
    expect(ids(move.board, "todo")).toEqual(["a1", "a3"]);
    expect(ids(board, "todo")).toEqual(["a1", "a2", "a3"]); // the previous board is untouched (rollback source)

    // Meanwhile: a new issue arrives in "todo" and b1 is renamed.
    let current = upsertIssue(move.board, issue("a4", "todo", 6));
    current = upsertIssue(current, { ...issue("b1", "doing", 2), title: "renamed" });

    const undone = move.undo(current);
    expect(ids(undone, "todo")).toEqual(["a1", "a2", "a3", "a4"]);
    expect(ids(undone, "doing")).toEqual(["b1", "b2"]);
    expect(findPanel(undone, "doing")!.issues[0]!.title).toBe("renamed");
  });

  it("Undo leaves the issue alone once it was moved again or deleted", () => {
    const board = boardOf({ todo: [issue("a1", "todo", 1)], doing: [], done: [] });
    const first = moveIssue(board, "a1", "doing")!;
    const second = moveIssue(first.board, "a1", "done")!;
    expect(first.undo(second.board)).toBe(second.board);

    const deleted = removeIssue(first.board, "a1");
    expect(first.undo(deleted)).toBe(deleted);
  });

  it("refuses moves that make no sense: scheduled issues, the same panel, unknown ids", () => {
    const board = boardOf({
      todo: [issue("a1", "todo", 1), issue("s1", "todo", 2, { convertedToTaskId: "task-1" })],
      doing: [],
    });
    expect(moveIssue(board, "s1", "doing")).toBeNull();
    expect(moveIssue(board, "a1", "todo")).toBeNull();
    expect(moveIssue(board, "a1", "nope")).toBeNull();
    expect(moveIssue(board, "nope", "doing")).toBeNull();
  });
});

describe("upserting issues", () => {
  it("never duplicates an issue across panels, and drops one whose panel is gone", () => {
    const board = boardOf({ todo: [issue("a1", "todo", 1)], doing: [issue("b1", "doing", 2)] });

    const moved = upsertIssue(board, issue("a1", "doing", 1));
    expect(ids(moved, "todo")).toEqual([]);
    expect(ids(moved, "doing")).toEqual(["a1", "b1"]);

    const orphan = upsertIssue(board, issue("a1", "deleted-panel", 1));
    expect(orphan.panels.flatMap((p) => p.issues.map((i) => i.id))).toEqual(["b1"]);
  });

  it("orders like the server: creation time, then the lower-case id; unknown times last", () => {
    const board = boardOf({ todo: [] });
    let next = upsertIssue(board, issue("c-unknown", "todo", null));
    next = upsertIssue(next, issue("B-later", "todo", 7));
    next = upsertIssue(next, issue("a-later", "todo", 7));
    next = upsertIssue(next, issue("z-first", "todo", 1));
    expect(ids(next, "todo")).toEqual(["z-first", "a-later", "B-later", "c-unknown"]);
  });

  it("a promoted issue keeps its place with a task id when scheduled issues are shown, else leaves", () => {
    const board = boardOf({ todo: [issue("a1", "todo", 1), issue("a2", "todo", 2)] });
    expect(ids(markScheduled(board, "a1", "task-9", false), "todo")).toEqual(["a2"]);
    const shown = markScheduled(board, "a1", "task-9", true);
    expect(findPanel(shown, "todo")!.issues.map((i) => [i.id, i.convertedToTaskId])).toEqual([
      ["a1", "task-9"],
      ["a2", null],
    ]);
  });
});

describe(`promote request in the viewer's zone (${TEST_ZONE})`, () => {
  it("runs in the zone configured for this project", () => {
    assertZoneApplied();
  });

  // The native local-time constructor is an independent oracle with the same DST policy as
  // datetime.ts: a nonexistent wall time moves forward, a repeated one takes the earlier instant.
  const oracle = (date: DateKey, time: string) => {
    const [y, m, d] = date.split("-").map(Number) as [number, number, number];
    const [h, min] = time.split(":").map(Number) as [number, number];
    return new Date(y, m - 1, d, h, min).toISOString();
  };

  const dstDays: DateKey[] = [];
  for (let key: DateKey = "2026-01-01"; key < "2027-01-01"; key = addDays(key, 1)) {
    const { start, end } = dayRange(key);
    if (diffMinutes(end, start) !== 24 * 60) dstDays.push(key);
  }
  // Zones without DST still check an ordinary day (and the 2026-W53 boundary).
  const days = dstDays.length > 0 ? dstDays : ["2026-12-31" as DateKey];

  it.each(days)("every quarter hour of %s resolves like the local clock", (date) => {
    for (let minutes = 0; minutes < 24 * 60; minutes += 15) {
      const time = `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
      const payload = promotePayload({ date, time, durationMinutes: 90, assigneeIds: ["u1"] });
      expect(payload?.start, `${date} ${time}`).toBe(oracle(date, time));
    }
  });

  it("sends hours, distinct assignees, and nothing while the fields are incomplete", () => {
    expect(promotePayload({ date: "2026-11-02", time: "09:00", durationMinutes: 90, assigneeIds: ["U1", "u1", "u2"] })).toEqual({
      start: oracle("2026-11-02", "09:00"),
      duration: 1.5,
      assigneeIds: ["U1", "u2"],
    });
    expect(promotePayload({ date: "2026-11-02", time: "09:00", durationMinutes: 60, assigneeIds: [] })).toBeNull();
    expect(promotePayload({ date: "2026-11-02", time: "", durationMinutes: 60, assigneeIds: ["u1"] })).toBeNull();
    expect(promotePayload({ date: "", time: "09:00", durationMinutes: 60, assigneeIds: ["u1"] })).toBeNull();
  });
});
