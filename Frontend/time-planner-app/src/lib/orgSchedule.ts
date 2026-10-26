// src/lib/orgSchedule.ts — pure rules of an organization's schedule (3C).
//
// - Assignees: who a task is for, the admin's member filter, and assignee initials on blocks.
// - Overlaps never block in an org schedule (Q3: admins assign without seeing personal calendars).
//   The schedule WARNS about the loaded org tasks that overlap and share an assignee:
//   "Overlaps “Standup” for Kari". Members only load their own tasks (Q6), so they are only warned
//   about their own.

import type { Task } from "@/types";
import { compareInstants, overlaps, type UtcIsoString } from "@/lib/datetime";
import { displayTitle } from "@/lib/plannerFormat";
import { orgMonogram } from "@/lib/taskAccess";

const sameId = (a: string | null | undefined, b: string | null | undefined) =>
  !!a && !!b && a.toLowerCase() === b.toLowerCase();

/** User ids of a task's assignees. */
export function assigneeIdsOf(task: { assignees?: readonly { userId: string }[] }): string[] {
  return (task.assignees ?? []).map((a) => a.userId).filter(Boolean);
}

export function isAssignedTo(task: Pick<Task, "assignees">, userId: string | null | undefined): boolean {
  return !!userId && (task.assignees ?? []).some((a) => sameId(a.userId, userId));
}

/** Whether a task belongs on the schedule filtered to `memberId` (null = everyone). */
export function matchesMemberFilter(task: Pick<Task, "assignees">, memberId: string | null | undefined): boolean {
  return !memberId || isAssignedTo(task, memberId);
}

/** Whether two id lists share an id (case-insensitive GUIDs). */
export function sameIdSet(a: readonly string[], b: readonly string[]): boolean {
  const left = new Set(a.map((id) => id.toLowerCase()));
  const right = new Set(b.map((id) => id.toLowerCase()));
  return left.size === right.size && [...left].every((id) => right.has(id));
}

/** A loaded task the candidate overlaps, and the assignees they share. */
export interface OverlapWarning {
  task: Task;
  /** Shared assignees' user ids (as in `task.assignees`). */
  userIds: string[];
}

/**
 * The loaded tasks a task at `start` for `duration` hours with `assigneeIds` would overlap
 * (half-open, like the server) and that share at least one assignee with it — by start time.
 * The candidate itself (`id`) is skipped. Never blocking (Q3).
 */
export function overlapWarnings(
  candidate: { id?: string | null; start: UtcIsoString; duration: number; assigneeIds: readonly string[] },
  tasks: readonly Task[]
): OverlapWarning[] {
  if (candidate.assigneeIds.length === 0) return [];
  const mine = new Set(candidate.assigneeIds.map((id) => id.toLowerCase()));
  const result: OverlapWarning[] = [];
  for (const task of tasks) {
    if (candidate.id && task.id === candidate.id) continue;
    if (!overlaps(candidate.start, candidate.duration, task.start, task.duration)) continue;
    const userIds = assigneeIdsOf(task).filter((id) => mine.has(id.toLowerCase()));
    if (userIds.length > 0) result.push({ task, userIds });
  }
  return result.sort((a, b) => compareInstants(a.task.start, b.task.start));
}

/** "Kari", "Kari and Ola", "Kari, Ola and Per", "Kari, Ola and 2 others". */
export function formatNameList(names: readonly string[], max = 3): string {
  if (names.length === 0) return "";
  if (names.length === 1) return names[0]!;
  if (names.length <= max) return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  const rest = names.length - (max - 1);
  return `${names.slice(0, max - 1).join(", ")} and ${rest} others`;
}

/** Display names of `userIds` among the task's assignees, "you" first for me. */
function namesOf(task: Pick<Task, "assignees">, userIds: readonly string[], meId: string | null | undefined): string[] {
  const wanted = new Set(userIds.map((id) => id.toLowerCase()));
  const people = (task.assignees ?? []).filter((a) => wanted.has(a.userId.toLowerCase()));
  const me = people.filter((a) => sameId(a.userId, meId)).map(() => "you");
  const others = people.filter((a) => !sameId(a.userId, meId)).map((a) => a.displayName || a.email || "someone");
  return [...me, ...others];
}

/** "Overlaps “Standup” for Kari" / "… for you and Kari". */
export function formatOverlapWarning(warning: OverlapWarning, meId: string | null | undefined): string {
  const names = namesOf(warning.task, warning.userIds, meId);
  const who = names.length > 0 ? ` for ${formatNameList(names)}` : "";
  return `Overlaps “${displayTitle(warning.task.title)}”${who}`;
}

/** One line for a toast after a save: the first warning, plus how many more. */
export function summarizeOverlapWarnings(warnings: readonly OverlapWarning[], meId: string | null | undefined): string {
  if (warnings.length === 0) return "";
  const first = formatOverlapWarning(warnings[0]!, meId);
  return warnings.length === 1 ? first : `${first} (+${warnings.length - 1} more)`;
}

/**
 * Who a task is for, on its block: initials of up to two assignees ("KN", "KN OH", "KN +2") and the
 * accessible text ("for Kari Nordmann and you"). Null without assignees.
 */
export function assigneeBadge(
  task: Pick<Task, "assignees">,
  meId: string | null | undefined
): { initials: string; label: string } | null {
  const assignees = task.assignees ?? [];
  if (assignees.length === 0) return null;
  // Letters of the name; a name without any ("<>", emoji only) falls back to the email's first letter.
  const initialsOf = (a: (typeof assignees)[number]) => {
    const fromName = orgMonogram(a.displayName);
    return fromName !== "•" ? fromName : orgMonogram(a.email);
  };
  const initials = assignees.slice(0, assignees.length > 2 ? 1 : 2).map(initialsOf);
  const more = assignees.length > 2 ? ` +${assignees.length - 1}` : "";
  const names = namesOf(task, assigneeIdsOf(task), meId);
  return { initials: `${initials.join(" ")}${more}`, label: `for ${formatNameList(names, 4)}` };
}
