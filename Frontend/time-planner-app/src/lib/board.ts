// src/lib/board.ts — pure board operations (docs/plans/organizations-phase3.md §5 3D).
//
// The board is an IssueBoard: panels in server order (creation, then name), each with its issues
// in server order (`createdOnUtc`, then the lower-case id, ordinal — IssueProjections.Ordered).
// There is no ordering column (§8 Q-D): an issue's place in a panel is always given by that
// order, so a moved issue lands where the server will list it, and moving it back restores its
// exact position. Every function returns a new board (or the same reference when nothing
// changed) and never mutates its input, so a store can keep the previous board for a rollback.

import type { Issue, IssueBoard, IssueBoardPanel, PromoteIssueInput } from "@/types/org";
import type { Category } from "@/types";
import {
  atMinutesOfDay,
  combineDateAndTime,
  compareInstants,
  isDateKey,
  isTimeOfDay,
  minutesSinceStartOfDay,
  now,
  splitInstant,
  type DateKey,
  type InstantInput,
  type TimeOfDay,
} from "@/lib/datetime";

const sameId = (a: string | null | undefined, b: string | null | undefined) =>
  !!a && !!b && a.toLowerCase() === b.toLowerCase();

/** Server order within a panel: oldest first, ties by the lower-case id. Unknown creation times go last. */
export function compareIssues(a: Issue, b: Issue): number {
  if (a.createdOnUtc !== b.createdOnUtc) {
    if (a.createdOnUtc === null) return 1;
    if (b.createdOnUtc === null) return -1;
    const byTime = compareInstants(a.createdOnUtc, b.createdOnUtc);
    if (byTime !== 0) return byTime;
  }
  const ai = a.id.toLowerCase();
  const bi = b.id.toLowerCase();
  return ai < bi ? -1 : ai > bi ? 1 : 0;
}

export function sortIssues(issues: readonly Issue[]): Issue[] {
  return [...issues].sort(compareIssues);
}

export function findPanel(board: IssueBoard, panelId: string): IssueBoardPanel | undefined {
  return board.panels.find((p) => sameId(p.id, panelId));
}

/** The issue and the panel it is in, or null. */
export function findIssue(board: IssueBoard, issueId: string): { issue: Issue; panel: IssueBoardPanel } | null {
  for (const panel of board.panels) {
    const issue = panel.issues.find((i) => sameId(i.id, issueId));
    if (issue) return { issue, panel };
  }
  return null;
}

/** A promoted issue: read-only, shown only with "Show scheduled". */
export const isScheduled = (issue: Pick<Issue, "convertedToTaskId">) => !!issue.convertedToTaskId;

/** The board without `issueId` (the same reference when it isn't on the board). */
export function removeIssue(board: IssueBoard, issueId: string): IssueBoard {
  if (!findIssue(board, issueId)) return board;
  return {
    ...board,
    panels: board.panels.map((panel) =>
      panel.issues.some((i) => sameId(i.id, issueId))
        ? { ...panel, issues: panel.issues.filter((i) => !sameId(i.id, issueId)) }
        : panel
    ),
  };
}

/**
 * Insert or replace an issue (by id) in the panel it names (`issuePanelId`), at its server
 * position. A copy in another panel is removed (the issue moved). When its panel isn't on the
 * board (deleted meanwhile), the issue is only removed.
 */
export function upsertIssue(board: IssueBoard, issue: Issue): IssueBoard {
  const without = removeIssue(board, issue.id);
  if (!findPanel(without, issue.issuePanelId)) return without;
  return {
    ...without,
    panels: without.panels.map((panel) =>
      sameId(panel.id, issue.issuePanelId)
        ? { ...panel, issues: sortIssues([...panel.issues, { ...issue, issuePanelId: panel.id }]) }
        : panel
    ),
  };
}

export interface BoardMove {
  /** The board with the issue in its new panel. */
  board: IssueBoard;
  /** The issue as it is now (new `issuePanelId`). */
  issue: Issue;
  fromPanelId: string;
  toPanelId: string;
  /**
   * Put the issue back where it was, on the CURRENT board (other changes made meanwhile stay):
   * only if it is still in the panel this move put it in and its old panel still exists.
   */
  undo: (current: IssueBoard) => IssueBoard;
}

/**
 * Move an issue to another panel. Null when there is nothing to move: the issue or the target
 * panel isn't on the board, it is already there, or it is scheduled (converted issues stay put).
 */
export function moveIssue(board: IssueBoard, issueId: string, toPanelId: string): BoardMove | null {
  const found = findIssue(board, issueId);
  const target = findPanel(board, toPanelId);
  if (!found || !target || sameId(found.panel.id, target.id) || isScheduled(found.issue)) return null;

  const fromPanelId = found.panel.id;
  const moved: Issue = { ...found.issue, issuePanelId: target.id };
  return {
    board: upsertIssue(board, moved),
    issue: moved,
    fromPanelId,
    toPanelId: target.id,
    undo: (current) => {
      const here = findIssue(current, moved.id);
      if (!here || !sameId(here.panel.id, target.id) || !findPanel(current, fromPanelId)) return current;
      return upsertIssue(current, { ...here.issue, issuePanelId: fromPanelId });
    },
  };
}

/**
 * After a promote: with "Show scheduled" on, the issue stays with its task id (read-only, badge);
 * otherwise it leaves the board.
 */
export function markScheduled(board: IssueBoard, issueId: string, taskId: string, includeScheduled: boolean): IssueBoard {
  const found = findIssue(board, issueId);
  if (!found) return board;
  if (!includeScheduled) return removeIssue(board, issueId);
  return upsertIssue(board, { ...found.issue, convertedToTaskId: taskId });
}

/** The board without scheduled issues (turning "Show scheduled" off needs no request). */
export function withoutScheduled(board: IssueBoard): IssueBoard {
  if (!board.panels.some((p) => p.issues.some(isScheduled))) return board;
  return {
    ...board,
    panels: board.panels.map((panel) =>
      panel.issues.some(isScheduled) ? { ...panel, issues: panel.issues.filter((i) => !isScheduled(i)) } : panel
    ),
  };
}

/**
 * Add a panel (new panels are the newest, so they go last) or rename one in place (panels are
 * ordered by creation first, so a rename never moves it).
 */
export function upsertPanel(board: IssueBoard, panel: { id: string; name: string }): IssueBoard {
  if (findPanel(board, panel.id)) {
    return {
      ...board,
      panels: board.panels.map((p) => (sameId(p.id, panel.id) ? { ...p, name: panel.name } : p)),
    };
  }
  return { ...board, panels: [...board.panels, { id: panel.id, name: panel.name, issues: [] }] };
}

/** The board without a panel (and its issues). */
export function removePanel(board: IssueBoard, panelId: string): IssueBoard {
  if (!findPanel(board, panelId)) return board;
  return { ...board, panels: board.panels.filter((p) => !sameId(p.id, panelId)) };
}

/** Put a deleted panel back at `index` (rollback); no-op when it is already there. */
export function restorePanel(board: IssueBoard, panel: IssueBoardPanel, index: number): IssueBoard {
  if (findPanel(board, panel.id)) return board;
  const panels = [...board.panels];
  panels.splice(Math.max(0, Math.min(index, panels.length)), 0, panel);
  return { ...board, panels };
}

/**
 * The category to re-create a deleted issue with (Undo): issues need one of MY categories
 * (CreateIssue), but an issue may carry another admin's. Mine as is, else my category with the
 * same name, else my "Other", else my first; null when I have none.
 */
export function restoreCategoryId(issue: Pick<Issue, "categoryId" | "categoryName">, mine: readonly Category[]): string | null {
  if (mine.some((c) => sameId(c.id, issue.categoryId))) return issue.categoryId;
  const name = issue.categoryName.trim().toLowerCase();
  const sameName = name ? mine.find((c) => c.name.trim().toLowerCase() === name) : undefined;
  return (sameName ?? mine.find((c) => c.name === "Other") ?? mine[0])?.id ?? null;
}

// ---------------------------------------------------------------------------------------------
// Promote ("Schedule as a task") — the date and start time are the VIEWER's wall clock
// ---------------------------------------------------------------------------------------------

export interface PromoteFields {
  /** Calendar date in the viewer's zone. */
  date: DateKey;
  /** "HH:mm" in the viewer's zone. */
  time: TimeOfDay;
  durationMinutes: number;
  assigneeIds: readonly string[];
}

/**
 * The promote request for the dialog's fields, or null while they are incomplete. The start is
 * resolved in the viewer's zone (planners render there, D5) with the module's DST policy — a
 * nonexistent time moves forward, a repeated one takes the earlier occurrence — never in the
 * organization's zone. Assignees are de-duplicated (case-insensitively).
 */
export function promotePayload(fields: PromoteFields): PromoteIssueInput | null {
  if (!isDateKey(fields.date) || !isTimeOfDay(fields.time)) return null;
  if (!Number.isFinite(fields.durationMinutes) || fields.durationMinutes <= 0) return null;
  const assigneeIds: string[] = [];
  for (const id of fields.assigneeIds) {
    if (id && !assigneeIds.some((a) => sameId(a, id))) assigneeIds.push(id);
  }
  if (assigneeIds.length === 0) return null;
  return {
    start: combineDateAndTime(fields.date, fields.time),
    duration: fields.durationMinutes / 60,
    assigneeIds,
  };
}

/** The promote dialog's default start: the next whole hour on the viewer's clock (date + "HH:mm"). */
export function defaultPromoteStart(from: InstantInput = now()): { date: DateKey; time: TimeOfDay } {
  const { date } = splitInstant(from);
  const nextHour = (Math.floor(minutesSinceStartOfDay(from) / 60) + 1) * 60;
  return splitInstant(atMinutesOfDay(date, nextHour));
}
