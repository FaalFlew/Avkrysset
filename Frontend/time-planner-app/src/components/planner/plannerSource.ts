// src/components/planner/plannerSource.ts — where the planner grid (WeekView) reads its tasks and
// sends its changes. One grid, two planners:
//   PlannerView      nothing provided → the PERSONAL source (taskStore + clipboardStore), exactly
//                    what the grid did before it was shared
//   OrgScheduleView  providePlannerSource(createOrgPlannerSource(…)) → orgScheduleStore
// WeekView talks only to the injected source (it never imports a task store), so the differences
// live here and in orgPlannerSource.ts:
//   - Overlaps: a personal move/paste onto another task is BLOCKED (`conflictOf`, the server's
//     half-open rule); org tasks never block (Q3) — `warningsOf` lists the loaded tasks that share
//     an assignee instead, and the org source mentions them after the change is saved.
//   - Permissions: the server's capabilities (taskAccess.ts; orgPermissions.ts when absent).
//   - Categories: personal = my category (its live name/colour); org = the task's own fields (the
//     creator's category, which may be another admin's).
//   - Copy/paste: the personal planner always pastes personal copies; the org schedule pastes org
//     tasks into its org (§8 Q-C, lib/taskClipboard.ts).

import { inject, provide, type InjectionKey } from "vue";
import type { Task } from "@/types";
import type { ToastAction } from "@/components/ui/types";
import type { AnchorRect } from "@/components/ui/types";
import { findConflict } from "@/composables/useTaskDragAndDrop";
import { useTaskEditor, type OpenCreateOptions } from "@/composables/useTaskEditor";
import { useTaskStore } from "@/stores/taskStore";
import { useClipboardStore } from "@/stores/clipboardStore";
import { canDeleteTask, canEditTask, isOrgTask, managedMessage, organizationLabel } from "@/lib/taskAccess";
import { OTHER_COLOR } from "@/lib/categoryPalette";
import type { UtcIsoString } from "@/lib/datetime";

/** How a move is saved (drag, keyboard). */
export interface MoveOptions {
  /** The task left the view (another week, or day on phones): a toast with Undo says where it went. */
  announceDestination?: boolean;
  /** Action on the error toast when the server rejects the change as invalid (400), e.g. "Edit". */
  errorAction?: ToastAction;
}

/** Who an org task is for, on its block: "KN +1" and "for Kari Nordmann and Ola Hansen". */
export interface PlannerPeople {
  initials: string;
  label: string;
}

export interface PlannerSource {
  kind: "personal" | "org";
  /** The organization of an org schedule; null for My planner. */
  orgId: string | null;
  /** Every loaded task (the grid shows those on its visible days). */
  tasks(): readonly Task[];
  /** The visible week is still loading (the server then decides overlaps). */
  isLoading(): boolean;
  getTaskById(id: string): Task | undefined;
  categoryOf(task: Pick<Task, "categoryId" | "categoryName" | "categoryColor">): { name: string; color: string };
  canEdit(task: Task): boolean;
  canDelete(task: Task): boolean;
  /** The task a move/paste would overlap and must not (blocking). Org: never (Q3). */
  conflictOf(task: Task): Task | undefined;
  /** Loaded tasks the task overlaps that share an assignee (non-blocking). Personal: none. */
  warningsOf(task: Task): Task[];
  /** Why a read-only task can't be moved or deleted. */
  readOnlyMessage(task: Task): string;
  /** Organization badge on a block (org tasks in My planner); null in an org's own schedule. */
  orgNameOf(task: Task): string | null;
  /** Assignee initials on a block (org schedule); null in My planner. */
  peopleOf(task: Task): PlannerPeople | null;
  /** Extra line under "Copy" in the task menu (e.g. "As a personal task"). */
  copyNote(task: Task): string | undefined;
  /** Save a drag/keyboard move. Resolves true on success (failures are toasted). */
  move(task: Task, original: Task, options: MoveOptions): Promise<boolean>;
  /** Delete with Undo; refuses read-only tasks with a toast. */
  remove(id: string): Promise<boolean>;
  /** Open the editor on a new task of this planner. */
  openCreate(options: Omit<OpenCreateOptions, "target">): void;
  openEdit(task: Task, anchor?: AnchorRect | DOMRect | null): void;
  copy(task: Task, options?: { arm?: boolean }): void;
  /** Paste the clipboard at `start` into this planner. Null when refused (toasted). */
  paste(start: UtcIsoString): Promise<Task | null>;
  /** Copy `task` `days` calendar days later at the same wall-clock time. */
  duplicate(task: Task, days: 1 | 7): Promise<Task | null>;
}

export const PLANNER_SOURCE_KEY: InjectionKey<PlannerSource> = Symbol("plannerSource");

/** Give the planner grid below this component its source (call in setup). */
export function providePlannerSource(source: PlannerSource): void {
  provide(PLANNER_SOURCE_KEY, source);
}

/** The source provided above, else My planner (call in setup). */
export function usePlannerSource(): PlannerSource {
  return inject(PLANNER_SOURCE_KEY, null) ?? createPersonalPlannerSource();
}

/** My planner: personal tasks + org tasks assigned to me (D7), saved through taskStore. */
export function createPersonalPlannerSource(): PlannerSource {
  const taskStore = useTaskStore();
  const clipboard = useClipboardStore();
  const editor = useTaskEditor();

  return {
    kind: "personal",
    orgId: null,
    tasks: () => taskStore.tasks,
    isLoading: () => taskStore.isLoadingWeek,
    getTaskById: (id) => taskStore.getTaskById(id),
    categoryOf: (task) => {
      const category = taskStore.getCategoryById(task.categoryId);
      return { color: category?.color ?? task.categoryColor ?? OTHER_COLOR, name: category?.name ?? task.categoryName };
    },
    // Org tasks an admin assigned to me are read-only (Q1).
    canEdit: (task) => canEditTask(task),
    canDelete: (task) => canDeleteTask(task),
    conflictOf: (task) => findConflict(task, taskStore.tasks),
    warningsOf: () => [],
    readOnlyMessage: (task) => managedMessage(task),
    orgNameOf: (task) => (isOrgTask(task) ? organizationLabel(task) : null),
    peopleOf: () => null,
    // Org tasks are copied as my own (personal) tasks here.
    copyNote: (task) => (isOrgTask(task) ? "As a personal task" : undefined),
    move: (task, original, options) => taskStore.moveTask(task, original, options),
    remove: (id) => taskStore.deleteTask(id),
    openCreate: (options) => editor.openCreate(options),
    openEdit: (task, anchor) => editor.openEdit(task, anchor ?? null),
    copy: (task, options) => void clipboard.copy(task, options),
    paste: (start) => clipboard.paste(start),
    duplicate: (task, days) => clipboard.duplicate(task, days),
  };
}
