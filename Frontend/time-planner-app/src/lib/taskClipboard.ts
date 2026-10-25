// src/lib/taskClipboard.ts — pure rules of copying, pasting and duplicating tasks (backlog item 3).
//
// - A copy is always a PERSONAL task. From a task I may edit it keeps the title, duration and —
//   when they are mine — the category and template. From a read-only org task (assigned to me by
//   an admin) it keeps only the title and duration: the creator's category and template are not
//   mine (the server only accepts my own categories), so the copy gets my last-used category, or
//   "Other". Org tasks I created myself are copied as personal tasks too (the planner has no
//   "which organization?" step).
// - Paste target (desktop Ctrl/⌘+V): the 15-minute slot under the mouse pointer when it is over
//   the grid; otherwise right after the focused task (start = its end); otherwise the copied
//   task's time of day on the selected day.
// - Duplicates keep the wall-clock time (09:00 stays 09:00 across a DST change).
// - Org schedule (§8 Q-C): a copy remembers its organization and assignees. Pasting (or
//   duplicating) into org X's schedule creates an org task in X, never a personal one: Owner/Admin
//   assign it to the copied assignees when the copy came from X (still active members), else to the
//   member the schedule is filtered to, else to themselves; a Member always gets it themselves
//   (`/tasks/personal`). Same category rule as personal copies, no template (org endpoints don't
//   take one); overlaps only warn (Q3). My planner still pastes personal copies only.

import type { Category, Task, TaskTemplate } from "@/types";
import type { OrgRole } from "@/types/org";
import { isAllowed } from "@/lib/orgPermissions";
import { canEditTask } from "@/lib/taskAccess";
import {
  addDays,
  atMinutesOfDay,
  endInstant,
  minutesSinceStartOfDay,
  moveToDate,
  toDateKey,
  type DateKey,
  type UtcIsoString,
} from "@/lib/datetime";

/** A task to create (same shape as taskStore's NewTaskData). */
export type NewTaskFromCopy = Omit<Task, "id" | "categoryName" | "categoryColor">;

export interface CopiedTask {
  /** The task it was copied from. */
  sourceId: string;
  title: string;
  /** Elapsed hours. */
  duration: number;
  /** Category to keep; null = the user's last-used or default category, resolved at paste time. */
  categoryId: string | null;
  /** Template to keep (null = none). */
  templateId: string | null;
  /** Wall-clock minutes after midnight of the original start (paste on the selected day). */
  minutesOfDay: number;
  /** Organization of the source task (null for a personal one). */
  sourceOrgId: string | null;
  /** Assignees of the source org task (empty for a personal one). */
  assigneeIds: string[];
}

/** What `task` becomes on the clipboard, given the user's own categories and templates. */
export function copyOf(
  task: Task,
  mine: { categories: readonly Pick<Category, "id">[]; templates: readonly Pick<TaskTemplate, "id">[] }
): CopiedTask {
  const editable = canEditTask(task);
  const categoryId = editable && mine.categories.some((c) => c.id === task.categoryId) ? task.categoryId : null;
  const templateId =
    editable && task.templateId && mine.templates.some((t) => t.id === task.templateId) ? task.templateId : null;
  return {
    sourceId: task.id,
    title: task.title,
    duration: task.duration,
    categoryId,
    templateId,
    minutesOfDay: minutesSinceStartOfDay(task.start),
    sourceOrgId: task.organizationId || null,
    assigneeIds: (task.assignees ?? []).map((a) => a.userId).filter(Boolean),
  };
}

/** The category of a copy whose own category is unknown: last used, else "Other", else the first. */
export function fallbackCategoryId(
  categories: readonly Pick<Category, "id" | "name">[],
  lastCategoryId: string | null
): string | null {
  if (lastCategoryId && categories.some((c) => c.id === lastCategoryId)) return lastCategoryId;
  return categories.find((c) => c.name === "Other")?.id ?? categories[0]?.id ?? null;
}

/**
 * The category of a task I create from another one (paste, duplicate, Undo of a delete): its own
 * category when it is one of mine, else the fallback above. The server only accepts my own
 * categories when creating, and an org task may carry another admin's. Null without categories.
 */
export function ownCategoryId(
  categoryId: string | null | undefined,
  categories: readonly Pick<Category, "id" | "name">[],
  lastCategoryId: string | null
): string | null {
  if (categoryId && categories.some((c) => c.id === categoryId)) return categoryId;
  return fallbackCategoryId(categories, lastCategoryId);
}

/** The new (personal) task a paste/duplicate creates at `start`; null when there is no category. */
export function newTaskFromCopy(
  copied: CopiedTask,
  start: UtcIsoString,
  context: { categories: readonly Pick<Category, "id" | "name">[]; lastCategoryId: string | null }
): NewTaskFromCopy | null {
  const categoryId = ownCategoryId(copied.categoryId, context.categories, context.lastCategoryId);
  if (!categoryId) return null;
  const task: NewTaskFromCopy = { title: copied.title, start, duration: copied.duration, categoryId };
  if (copied.templateId) task.templateId = copied.templateId;
  return task;
}

/** The org task a paste/duplicate creates in an org schedule (no template). */
export type OrgTaskFromCopy = Pick<Task, "title" | "start" | "duration" | "categoryId">;

export function newOrgTaskFromCopy(
  copied: CopiedTask,
  start: UtcIsoString,
  context: { categories: readonly Pick<Category, "id" | "name">[]; lastCategoryId: string | null }
): OrgTaskFromCopy | null {
  const task = newTaskFromCopy(copied, start, context);
  return task ? { title: task.title, start: task.start, duration: task.duration, categoryId: task.categoryId } : null;
}

export interface OrgPasteContext {
  /** The schedule pasted into. */
  orgId: string;
  /** My role there. */
  role: OrgRole | null;
  meId: string | null;
  /** The member the schedule is filtered to (Owner/Admin), or null for everyone. */
  filterMemberId: string | null;
  /** Active members of the org when known (stale copied assignees are dropped); null = unknown. */
  activeMemberIds: readonly string[] | null;
}

/**
 * Who an org task created from a copy is for (see the header): the assignee ids for the
 * `/tasks` endpoint, or null = myself through `/tasks/personal`.
 */
export function resolveOrgPasteAssignees(copied: Pick<CopiedTask, "sourceOrgId" | "assigneeIds">, ctx: OrgPasteContext): string[] | null {
  if (!isAllowed(ctx.role, "task.createForOthers")) return null;
  const same = (a: string | null | undefined, b: string | null | undefined) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
  if (same(copied.sourceOrgId, ctx.orgId)) {
    const active = ctx.activeMemberIds;
    const kept = [...new Set(copied.assigneeIds.map((id) => id.toLowerCase()))]
      .map((id) => copied.assigneeIds.find((original) => original.toLowerCase() === id)!)
      .filter((id) => !active || active.some((m) => same(m, id)));
    if (kept.length > 0) return kept;
  }
  if (ctx.filterMemberId) return [ctx.filterMemberId];
  return ctx.meId ? [ctx.meId] : null;
}

export type PasteTargetKind = "pointer" | "afterFocused" | "selectedDay";

export interface PasteTargetInput {
  /** The 15-minute slot under the mouse pointer, when the pointer is over the grid. */
  pointerSlot: { day: DateKey; minutes: number } | null;
  /** The task that has keyboard focus (its displayed position). */
  focused: Pick<Task, "start" | "duration"> | null;
  /** The planner's selected day. */
  selectedDay: DateKey;
  /** Wall-clock minutes of the copied task's start. */
  minutesOfDay: number;
}

/** Where Ctrl/⌘+V puts the copy (see the header). */
export function resolvePasteStart(input: PasteTargetInput): { start: UtcIsoString; kind: PasteTargetKind } {
  if (input.pointerSlot) {
    return { start: atMinutesOfDay(input.pointerSlot.day, input.pointerSlot.minutes), kind: "pointer" };
  }
  if (input.focused) {
    return { start: endInstant(input.focused.start, input.focused.duration), kind: "afterFocused" };
  }
  return { start: atMinutesOfDay(input.selectedDay, input.minutesOfDay), kind: "selectedDay" };
}

/** Start of a duplicate `days` calendar days later, at the same wall-clock time (DST-safe). */
export function duplicateStart(start: UtcIsoString, days: number): UtcIsoString {
  return moveToDate(start, addDays(toDateKey(start), days));
}
