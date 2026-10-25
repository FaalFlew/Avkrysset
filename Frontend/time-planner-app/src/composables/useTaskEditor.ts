// src/composables/useTaskEditor.ts — shared state of the one global task editor (mounted in App.vue).
//
// Every entry point (N, the FAB, the sidebar button, a click/drag on the grid, a Today row, a
// free-time gap) opens the same editor through this module-level singleton. The editor writes
// its live field values into `draft`, so the planner can show a draft block that follows them.
// A new task without an explicit duration gets the smart default (src/lib/newTaskDuration.ts):
// up to 1 hour, fitted to the free time before the next loaded task.
// The editor saves into a TARGET: My planner (personal) or an organization's schedule (org: the
// assignee picker, overlap warnings and the org-time hint). A new task opened without a target
// takes the workspace of the current page (TaskEditor resolves it); an edit without one is personal.

import { reactive, readonly, ref } from "vue";
import type { Task } from "@/types";
import type { AnchorRect } from "@/components/ui/types";
import type { DateKey, UtcIsoString } from "@/lib/datetime";
import { defaultNewTaskStart } from "@/lib/plannerFormat";
import { suggestNewTaskDuration, type DurationSuggestion } from "@/lib/newTaskDuration";

export type EditorMode = "create" | "edit";

/** Where the editor saves (see the header). */
export type EditorTarget =
  | { kind: "personal" }
  | {
      kind: "org";
      orgId: string;
      /** Preselected assignees of a new task (the schedule's member filter, else me). */
      defaultAssigneeIds: string[];
    };

export interface EditorDraft {
  /** Start instant of the task being created/edited (follows the editor fields). */
  start: UtcIsoString;
  /** Duration in hours (follows the editor fields). */
  durationH: number;
  title: string;
  categoryId: string;
}

/** How the editor names a task's category when it differs from the task's own fields. */
export interface EditorCategoryHint {
  name: string;
  /** Hex color; null when unknown. */
  color: string | null;
}

interface EditorState {
  open: boolean;
  mode: EditorMode;
  /** The task being edited (edit mode). */
  task: Task | null;
  /**
   * The category grouping the opener shows for this task (analytics: an assigned org task counts
   * under its organization); the read-only view uses it instead of the creator's own category.
   */
  categoryHint: EditorCategoryHint | null;
  /** Rect of the block/draft the editor is anchored to (≥ 1024px). */
  anchorRect: AnchorRect | null;
  /** Where it saves; null = not given (create: the current workspace; edit: personal). */
  target: EditorTarget | null;
  /** Increments on every open, so the editor re-initializes its fields. */
  session: number;
}

const state = reactive<EditorState>({
  open: false,
  mode: "create",
  task: null,
  categoryHint: null,
  anchorRect: null,
  target: null,
  session: 0,
});

const draft = reactive<EditorDraft>({
  start: "",
  durationH: 1,
  title: "",
  categoryId: "",
});

/** Id of the task most recently created or saved (the planner flashes it briefly). */
const lastSavedTaskId = ref<string | null>(null);
let lastSavedTimer: number | undefined;

/** Visible planner days, registered by the planner while it is mounted (for the default start). */
let visibleDaysProvider: (() => readonly DateKey[]) | null = null;
/** Every loaded task (registered by App.vue), for the default duration of a new task. */
let plannedTasksProvider: (() => readonly Pick<Task, "start" | "title">[]) | null = null;
/** While an org schedule is shown: its tasks replace My planner's for the default duration. */
let plannedTasksOverride: (() => readonly Pick<Task, "start" | "title">[]) | null = null;

/** Default duration for a new task starting at `start` (fits the free time before the next task). */
function suggestDurationAt(start: UtcIsoString): DurationSuggestion {
  return suggestNewTaskDuration(start, (plannedTasksOverride ?? plannedTasksProvider)?.() ?? []);
}

function toRect(rect: AnchorRect | DOMRect | null | undefined): AnchorRect | null {
  if (!rect) return null;
  return {
    top: rect.top,
    left: rect.left,
    right: rect.right,
    bottom: rect.bottom,
    width: rect.width,
    height: rect.height,
  };
}

export interface OpenCreateOptions {
  start?: UtcIsoString;
  /** Explicit duration (drag-to-create, a free-time gap). Omitted: the smart default. */
  durationH?: number;
  title?: string;
  anchorRect?: AnchorRect | DOMRect | null;
  /** Where the task is created; omitted = the workspace of the current page. */
  target?: EditorTarget;
}

function copyTarget(target: EditorTarget | undefined): EditorTarget | null {
  if (!target) return null;
  return target.kind === "org" ? { ...target, defaultAssigneeIds: [...target.defaultAssigneeIds] } : { kind: "personal" };
}

function openCreate(options: OpenCreateOptions = {}): void {
  draft.start = options.start ?? defaultNewTaskStart(visibleDaysProvider?.());
  draft.durationH =
    options.durationH && options.durationH > 0 ? options.durationH : suggestDurationAt(draft.start).minutes / 60;
  draft.title = options.title ?? "";
  draft.categoryId = "";
  state.mode = "create";
  state.task = null;
  state.categoryHint = null;
  state.anchorRect = toRect(options.anchorRect);
  state.target = copyTarget(options.target);
  state.session += 1;
  state.open = true;
}

export interface OpenEditOptions {
  /** See EditorState.categoryHint. */
  category?: EditorCategoryHint | null;
  /** Where changes are saved; omitted = personal (My planner, taskStore). */
  target?: EditorTarget;
}

function openEdit(task: Task, anchorRect?: AnchorRect | DOMRect | null, options: OpenEditOptions = {}): void {
  draft.start = task.start;
  draft.durationH = task.duration;
  draft.title = task.title;
  draft.categoryId = task.categoryId;
  state.mode = "edit";
  state.task = { ...task };
  state.categoryHint = options.category ? { ...options.category } : null;
  state.anchorRect = toRect(anchorRect);
  state.target = copyTarget(options.target);
  state.session += 1;
  state.open = true;
}

function close(): void {
  state.open = false;
}

function setAnchorRect(rect: AnchorRect | DOMRect | null): void {
  state.anchorRect = toRect(rect);
}

function markSaved(taskId: string): void {
  lastSavedTaskId.value = taskId;
  window.clearTimeout(lastSavedTimer);
  lastSavedTimer = window.setTimeout(() => {
    lastSavedTaskId.value = null;
  }, 900);
}

/** Register the planner's visible days (call with `null` on unmount). */
function setVisibleDaysProvider(provider: (() => readonly DateKey[]) | null): void {
  visibleDaysProvider = provider;
}

/** Whether the planner is on screen (it registers its visible days while mounted). */
function isPlannerShown(): boolean {
  return visibleDaysProvider !== null;
}

/** Register the source of loaded tasks for the default duration (App.vue). */
function setPlannedTasksProvider(provider: (() => readonly Pick<Task, "start" | "title">[]) | null): void {
  plannedTasksProvider = provider;
}

/** An org schedule's tasks for the default duration while it is shown (`null` on unmount). */
function setPlannedTasksOverride(provider: (() => readonly Pick<Task, "start" | "title">[]) | null): void {
  plannedTasksOverride = provider;
}

export function useTaskEditor() {
  return {
    /** Read-only editor state: open, mode, task, categoryHint, anchorRect, target, session. */
    state: readonly(state),
    /** Live field values (written by the editor, read by the planner's draft block). */
    draft,
    lastSavedTaskId: readonly(lastSavedTaskId),
    openCreate,
    openEdit,
    close,
    setAnchorRect,
    markSaved,
    setVisibleDaysProvider,
    setPlannedTasksProvider,
    setPlannedTasksOverride,
    suggestDurationAt,
    isPlannerShown,
  };
}
