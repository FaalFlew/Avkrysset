<!-- src/components/TaskEditor.vue -->
<script setup lang="ts">
/**
 * TaskEditor — the one global create/edit dialog (mounted in App.vue, driven by useTaskEditor()).
 * Anchored next to the block/draft at ≥ 1024px, centered on tablets (or without an anchor),
 * a bottom sheet on phones.
 *
 * Body: title (Enter saves) · templates (create mode; click = add instantly at the draft start)
 * · date / start / end (end ≤ start means "+1 day") · duration chips · category chips (+ new).
 * Footer: Delete (edit; no confirm — optimistic with Undo) · Cancel · Add task / Save (↵).
 * Ctrl/⌘+Enter saves from any field. Failed saves keep the dialog open (the store toasts why).
 * "More actions" (edit and read-only views): Copy (then tap/click a time in the planner to paste)
 * and Duplicate to the next day / week — all act on the saved task and close the editor, like
 * Delete. A new task's default duration fits the free time before the next task; when not even
 * 15 minutes are free a note says so (saving still runs the overlap check).
 *
 * Datetime rules preserved from the datetime hand-off: when the date and start fields are left
 * unchanged, the original start instant is kept exactly (DST fall-back safety); a DST-gap or
 * ambiguous time shows a hint.
 *
 * Org mode (EditorTarget "org": opened from an org schedule, or "New task" on an org page): saves
 * through orgScheduleStore. Owner/Admin pick who it is for (MemberMultiSelect, ≥ 1; a member is
 * assigned to themselves through /tasks/personal); editing saves the task, then the assignees when
 * they changed and I may reassign. Overlaps never block (Q3): loaded tasks of the same people are
 * listed as warnings ("Overlaps “Standup” for Kari"). When the org's zone shows other wall-clock
 * times than mine, "03:00–04:00 Acme time" says when it is there. No templates (org endpoints take
 * none); the current (possibly another admin's) category stays selectable.
 */
import { computed, inject, ref, watch } from "vue";
import { RouterLink, routeLocationKey } from "vue-router";
import { CalendarPlus, CalendarPlus2, CircleAlert, Copy, Ellipsis, Globe, Trash2, TriangleAlert, X } from "lucide-vue-next";
import type { Category, Task, TaskTemplate } from "@/types";
import UiDialog from "@/components/ui/UiDialog.vue";
import UiButton from "@/components/ui/UiButton.vue";
import UiIconButton from "@/components/ui/UiIconButton.vue";
import UiInput from "@/components/ui/UiInput.vue";
import UiKbd from "@/components/ui/UiKbd.vue";
import UiMenu from "@/components/ui/UiMenu.vue";
import type { MenuItem } from "@/components/ui/types";
import CategoryChips from "@/components/planner/CategoryChips.vue";
import DurationChips from "@/components/planner/DurationChips.vue";
import CategoryEditor from "./CategoryEditor.vue";
import MemberMultiSelect from "@/components/org/MemberMultiSelect.vue";
import { contextFromParams } from "@/components/shell/navItems";
import { orgPasteContext } from "@/components/planner/orgPlannerSource";
import { useTasks } from "@/composables/useTasks";
import { useTaskEditor, type EditorTarget } from "@/composables/useTaskEditor";
import { useBreakpoint } from "@/composables/useMediaQuery";
import { isModKey } from "@/lib/platform";
import {
  addMinutes,
  combineDateAndTime,
  diffMinutes,
  endAtTimeOfDay,
  formatDate,
  formatDurationMinutes,
  formatTime,
  formatTimeInZone,
  formatTimeOfDay,
  isDateKey,
  isTimeOfDay,
  nowInstant,
  resolveWallClock,
  splitInstant,
  toDateKey,
  zoneDiffersFromActive,
  type UtcIsoString,
} from "@/lib/datetime";
import { displayTitle, formatTaskTimeRange } from "@/lib/plannerFormat";
import { canDeleteTask, editorModeFor, isOrgTask, orgAttribution, organizationLabel, orgMonogram } from "@/lib/taskAccess";
import { useCurrentUserId } from "@/composables/useCurrentUser";
import { OTHER_COLOR } from "@/lib/categoryPalette";
import { readLastCategory, rememberCategory } from "@/lib/lastCategory";
import { freeTimeNote } from "@/lib/newTaskDuration";
import { isMutationSlow } from "@/services/slowRequests";
import { useClipboardStore } from "@/stores/clipboardStore";
import { useUIStore } from "@/stores/uiStore";
import { useOrgStore } from "@/stores/orgStore";
import { useOrgScheduleStore } from "@/stores/orgScheduleStore";
import { isAllowed } from "@/lib/orgPermissions";
import { assigneeIdsOf, formatOverlapWarning, overlapWarnings } from "@/lib/orgSchedule";
import type { SelectableMember } from "@/types/org";

const TEMPLATE_PREVIEW_COUNT = 6;

const editor = useTaskEditor();
const { state, draft } = editor;
const { categories, templates, addTask, updateTask, deleteTask } = useTasks();
const { isCoarse } = useBreakpoint();

const open = computed({
  get: () => state.open,
  set: (value: boolean) => {
    if (!value) editor.close();
  },
});
/** The task being edited (a plain copy made by openEdit). */
const task = computed<Task | null>(() => (state.mode === "edit" ? (state.task as unknown as Task | null) : null));
/** create | edit | readonly (an org task an admin assigned to me, Q1). */
const mode = computed(() => editorModeFor(task.value));
const isEditing = computed(() => mode.value === "edit");
const isReadOnly = computed(() => mode.value === "readonly");
const orgName = computed(() => (task.value && isOrgTask(task.value) ? organizationLabel(task.value) : null));
const currentUserId = useCurrentUserId();

// ------------------------------------------------------------------ target (personal | org)
const route = inject(routeLocationKey, null);
const orgStore = useOrgStore();
const orgSchedule = useOrgScheduleStore();
const sameId = (a: string | null | undefined, b: string | null | undefined) =>
  !!a && !!b && a.toLowerCase() === b.toLowerCase();

/**
 * Where this session saves: the opener's target; else a new task follows the page's workspace
 * (an org page → that org, for the member the schedule is filtered to, else me); an edit is personal.
 */
const target = computed<EditorTarget>(() => {
  if (state.target) return state.target as EditorTarget;
  if (state.mode === "edit") return { kind: "personal" };
  const context = route ? contextFromParams(route.params) : null;
  if (!context || context.kind !== "org") return { kind: "personal" };
  const filtered = sameId(orgSchedule.orgId, context.orgId) ? orgSchedule.memberId : null;
  const me = currentUserId.value;
  return { kind: "org", orgId: context.orgId, defaultAssigneeIds: filtered ? [filtered] : me ? [me] : [] };
});
const orgTarget = computed(() => (target.value.kind === "org" ? target.value : null));
const org = computed(() => (orgTarget.value ? (orgStore.orgById(orgTarget.value.orgId) ?? null) : null));
const orgTargetName = computed(() => org.value?.name ?? (task.value ? orgName.value : null) ?? "your organization");

const dialogTitle = computed(() => {
  if (isReadOnly.value) return `Task in ${orgName.value}`;
  if (isEditing.value) return "Edit task";
  return orgTarget.value ? `New task in ${orgTargetName.value}` : "New task";
});
const canDelete = computed(() => {
  const t = task.value;
  if (!t) return false;
  return orgTarget.value ? orgSchedule.capabilitiesOf(t).canDelete : canDeleteTask(t);
});
/** "Assigned by Ana · Acme" / "Created by you · Acme" + "for you and 2 others" (see orgAttribution). */
const attribution = computed(() => {
  const t = task.value;
  return t && orgName.value ? orgAttribution(t, currentUserId.value, isReadOnly.value) : null;
});
const orgLine = computed(() => attribution.value?.line ?? "");
// The assignee picker says it better when it is shown.
const orgForWhom = computed(() => (showAssignees.value ? null : (attribution.value?.forWhom ?? null)));
const assigneeNames = computed(() => attribution.value?.people ?? []);

/**
 * Category choices: mine, plus the task's own category when it is someone else's (org tasks use
 * the creator's category; the server accepts it unchanged).
 */
const editorCategories = computed<Category[]>(() => {
  const own = categories.value;
  const t = task.value;
  if (t && t.categoryId && !own.some((c) => c.id === t.categoryId)) {
    return [{ id: t.categoryId, name: t.categoryName || "Category", color: t.categoryColor || OTHER_COLOR }, ...own];
  }
  return own;
});

// ------------------------------------------------------------------ fields
const title = ref("");
const datePart = ref("");
const timePart = ref("");
const durationMin = ref(60);
const categoryId = ref("");
const titleError = ref("");
const dateError = ref("");
const startError = ref("");
const categoryError = ref("");
const saving = ref(false);
const showAllTemplates = ref(false);
const categoryEditorOpen = ref(false);
const templateRow = ref<HTMLElement | null>(null);
/** Org mode: who the task is for (user ids). */
const assigneeIds = ref<string[]>([]);
const assigneeError = ref("");

// The instant the form was filled from, and the fields it produced: unchanged fields keep the
// exact original start (in the repeated hour of a DST fall-back, re-resolving "02:30" would
// otherwise move the task by an hour).
let prefilledStart: UtcIsoString = "";
let prefilledFields = { date: "", time: "" };

function defaultCategoryId(): string {
  const last = readLastCategory();
  if (last && categories.value.some((c) => c.id === last)) return last;
  return categories.value.find((c) => c.name !== "Other")?.id ?? categories.value[0]?.id ?? "";
}

function initFields(): void {
  const task = state.mode === "edit" ? state.task : null;
  const providedStart = task?.start || draft.start || "";
  let fields: { date: string; time: string };
  try {
    fields = splitInstant(providedStart || nowInstant());
    prefilledStart = providedStart;
  } catch {
    fields = splitInstant(nowInstant());
    prefilledStart = "";
  }
  prefilledFields = fields;

  // A blank-looking (whitespace-only, legacy) title starts empty so the placeholder shows.
  const initialTitle = task?.title ?? draft.title ?? "";
  title.value = initialTitle.trim() ? initialTitle : "";
  datePart.value = fields.date;
  timePart.value = fields.time;
  durationMin.value = Math.max(1, Math.round((task?.duration ?? draft.durationH ?? 1) * 60));
  categoryId.value = task?.categoryId || defaultCategoryId();
  titleError.value = "";
  dateError.value = "";
  startError.value = "";
  categoryError.value = "";
  saving.value = false;
  showAllTemplates.value = false;
  const orgMode = orgTarget.value;
  assigneeIds.value = orgMode ? (task ? assigneeIdsOf(task) : [...orgMode.defaultAssigneeIds]) : [];
  assigneeError.value = "";
}

watch(
  () => state.session,
  () => {
    if (state.open) initFields();
  },
  { immediate: true }
);

// Categories may arrive after the editor opened (cold start): pick a default then.
watch(editorCategories, () => {
  if (state.open && !editorCategories.value.some((c) => c.id === categoryId.value)) categoryId.value = defaultCategoryId();
});

/** Start instant from the date + time fields (unchanged fields keep the original). Null when invalid. */
function getStartDateTime(): UtcIsoString | null {
  if (!isDateKey(datePart.value) || !isTimeOfDay(timePart.value)) return null;
  if (prefilledStart && datePart.value === prefilledFields.date && timePart.value === prefilledFields.time) {
    return prefilledStart;
  }
  return combineDateAndTime(datePart.value, timePart.value);
}

const startInstant = computed(() => getStartDateTime());
const endInstantValue = computed(() => (startInstant.value ? addMinutes(startInstant.value, durationMin.value) : null));
const endTime = computed(() => (endInstantValue.value ? splitInstant(endInstantValue.value).time : ""));
const endsNextDay = computed(
  () => !!startInstant.value && !!endInstantValue.value && toDateKey(endInstantValue.value) !== toDateKey(startInstant.value)
);
const durationText = computed(() => formatDurationMinutes(durationMin.value));

function onEndInput(value: string | number | null): void {
  const time = String(value ?? "");
  const start = startInstant.value;
  if (!start || !isTimeOfDay(time)) return;
  const { end } = endAtTimeOfDay(start, time);
  durationMin.value = Math.max(1, Math.round(diffMinutes(end, start)));
}

// Explains DST surprises for the chosen local date + time.
const startTimeHint = computed(() => {
  if (!isDateKey(datePart.value) || !isTimeOfDay(timePart.value)) return "";
  const { instant, status } = resolveWallClock(datePart.value, timePart.value);
  if (status === "gap") {
    return `${formatTimeOfDay(timePart.value)} doesn't exist on this date (clocks move forward); the task will start at ${formatTime(instant)}.`;
  }
  if (status === "ambiguous" && getStartDateTime() !== prefilledStart) {
    return `${formatTimeOfDay(timePart.value)} happens twice on this date (clocks move back); the first occurrence is used.`;
  }
  return "";
});

// ------------------------------------------------------------------ org mode
/** Owner/Admin choose who a new task is for, or reassign one they may reassign. */
const showAssignees = computed(() => {
  const t = orgTarget.value;
  if (!t || isReadOnly.value) return false;
  if (isEditing.value) return !!task.value && orgSchedule.capabilitiesOf(task.value).canReassign;
  return isAllowed(orgStore.roleIn(t.orgId), "task.createForOthers");
});

const members = ref<SelectableMember[]>([]);
const membersLoading = ref(false);
const membersError = ref("");
watch(
  () => [state.session, showAssignees.value, orgTarget.value?.orgId] as const,
  ([session, show, orgId]) => {
    if (!state.open || !show || !orgId) return;
    membersError.value = "";
    membersLoading.value = !orgStore.selectable[orgId];
    orgStore
      .selectableMembers(orgId)
      .then((list) => {
        if (state.session === session) members.value = list;
      })
      .catch(() => {
        if (state.session === session) membersError.value = "Couldn't load the members. The task stays with the people already chosen.";
      })
      .finally(() => {
        if (state.session === session) membersLoading.value = false;
      });
  },
  { immediate: true }
);
/** Active members, plus current assignees who no longer are (so they can be removed). */
const memberOptions = computed<SelectableMember[]>(() => {
  const list = [...members.value];
  for (const a of task.value?.assignees ?? []) {
    if (!list.some((m) => sameId(m.userId, a.userId))) list.push({ userId: a.userId, userEmail: a.email, displayName: a.displayName || a.email });
  }
  return list;
});

/** Who the task is for, for the overlap warnings. */
const effectiveAssigneeIds = computed<string[]>(() => {
  if (!orgTarget.value) return [];
  if (showAssignees.value) return assigneeIds.value;
  if (task.value) return assigneeIdsOf(task.value);
  return currentUserId.value ? [currentUserId.value] : [];
});

const MAX_WARNINGS = 3;
/** "Overlaps “Standup” for Kari" for loaded org tasks of the same people (never blocking, Q3). */
const overlapNotes = computed<string[]>(() => {
  const t = orgTarget.value;
  const start = startInstant.value;
  if (!t || !start || isReadOnly.value) return [];
  const loaded = sameId(orgSchedule.orgId, t.orgId) ? orgSchedule.tasks : [];
  const warnings = overlapWarnings(
    { id: task.value?.id ?? null, start, duration: durationMin.value / 60, assigneeIds: effectiveAssigneeIds.value },
    loaded
  );
  const notes = warnings.slice(0, MAX_WARNINGS).map((w) => formatOverlapWarning(w, currentUserId.value));
  if (warnings.length > MAX_WARNINGS) notes.push(`And ${warnings.length - MAX_WARNINGS} more overlapping tasks`);
  return notes;
});

/** "03:00–04:00 Acme time" when the org's clocks show other times than mine for this task. */
function orgTimeFor(start: UtcIsoString | null, end: UtcIsoString | null): string {
  const zone = org.value?.timeZoneId;
  if (!zone || !start || !end) return "";
  if (!zoneDiffersFromActive(zone, { start, end })) return "";
  return `${formatTimeInZone(start, zone)}–${formatTimeInZone(end, zone)} ${org.value!.name} time`;
}
const orgTimeHint = computed(() => (orgTarget.value ? orgTimeFor(startInstant.value, endInstantValue.value) : ""));

// Keep the planner's draft block in sync with the fields.
watch([title, startInstant, durationMin, categoryId], () => {
  if (!state.open) return;
  draft.title = title.value;
  if (startInstant.value) draft.start = startInstant.value;
  draft.durationH = durationMin.value / 60;
  draft.categoryId = categoryId.value;
});

// ------------------------------------------------------------------ templates
const filteredTemplates = computed(() => {
  const query = title.value.trim().toLocaleLowerCase();
  if (!query) return templates.value;
  return templates.value.filter((t) => t.title.toLocaleLowerCase().includes(query));
});
const visibleTemplates = computed(() =>
  showAllTemplates.value ? filteredTemplates.value : filteredTemplates.value.slice(0, TEMPLATE_PREVIEW_COUNT)
);
const hiddenTemplateCount = computed(() => filteredTemplates.value.length - visibleTemplates.value.length);
const templateTabStop = ref(0);
watch(visibleTemplates, () => {
  templateTabStop.value = 0;
});

function templateColor(template: TaskTemplate): string {
  return categories.value.find((c) => c.id === template.categoryId)?.color ?? template.categoryColor;
}

function templateButtons(): HTMLButtonElement[] {
  return Array.from(templateRow.value?.querySelectorAll<HTMLButtonElement>("button") ?? []);
}

function focusTemplate(index: number): void {
  const buttons = templateButtons();
  if (buttons.length === 0) return;
  const i = (index + buttons.length) % buttons.length;
  templateTabStop.value = i;
  buttons[i]?.focus();
}

function onTemplateKeydown(event: KeyboardEvent, index: number): void {
  if (event.key === "ArrowRight") focusTemplate(index + 1);
  else if (event.key === "ArrowLeft") focusTemplate(index - 1);
  else if (event.key === "Home") focusTemplate(0);
  else if (event.key === "End") focusTemplate(templateButtons().length - 1);
  else if (event.key === "ArrowUp") document.getElementById("task-editor-title")?.focus();
  else return;
  event.preventDefault();
}

function onTitleKeydown(event: KeyboardEvent): void {
  if (event.key === "ArrowDown" && !isEditing.value && visibleTemplates.value.length > 0) {
    event.preventDefault();
    focusTemplate(0);
  }
}

async function applyTemplate(template: TaskTemplate): Promise<void> {
  if (saving.value) return;
  const start = startInstant.value;
  if (!start) return;
  saving.value = true;
  try {
    const created = await addTask({
      title: template.title,
      duration: template.duration,
      categoryId: template.categoryId,
      templateId: template.id,
      start,
    });
    if (created) finish(created);
  } finally {
    saving.value = false;
  }
}

// ------------------------------------------------------------------ save / delete
function finish(task: Task): void {
  rememberCategory(task.categoryId);
  editor.markSaved(task.id);
  editor.close();
}

/** Inline validation: errors on every invalid field, focus on the first one. */
function validate(): boolean {
  titleError.value = title.value.trim() ? "" : "Give the task a name.";
  dateError.value = isDateKey(datePart.value) ? "" : "Pick a date.";
  startError.value = isTimeOfDay(timePart.value) ? "" : "Pick a start time.";
  categoryError.value = editorCategories.value.some((c) => c.id === categoryId.value)
    ? ""
    : editorCategories.value.length === 0
      ? "Add a category first."
      : "Pick a category.";
  assigneeError.value = showAssignees.value && assigneeIds.value.length === 0 ? "Choose at least one person." : "";
  const firstInvalid = [
    [titleError.value, "#task-editor-title"],
    [dateError.value, "#task-editor-date"],
    [startError.value, "#task-editor-start"],
    [categoryError.value, ".editor__categories [role='radio'][tabindex='0'], .editor__categories button"],
    [assigneeError.value, ".editor__assignees input[type='checkbox']"],
  ].find(([error]) => !!error);
  if (firstInvalid) {
    document.querySelector<HTMLElement>(`.task-editor ${firstInvalid[1]}`)?.focus();
    return false;
  }
  return true;
}

async function save(): Promise<void> {
  if (saving.value || isReadOnly.value) return;
  if (!validate()) return;
  const trimmed = title.value.trim();
  const start = startInstant.value;
  if (!start) return;

  saving.value = true;
  try {
    const duration = durationMin.value / 60;
    const orgMode = orgTarget.value;
    const chosen = showAssignees.value ? [...assigneeIds.value] : null;
    if (isEditing.value && task.value) {
      const updated: Task = {
        ...task.value,
        title: trimmed,
        start,
        duration,
        categoryId: categoryId.value,
      };
      const ok = orgMode
        ? await orgSchedule.save(updated, chosen, memberOptions.value)
        : await updateTask(updated, { silentSuccess: true });
      if (ok) finish(updated);
    } else if (orgMode) {
      const created = await orgSchedule.create(orgMode.orgId, { title: trimmed, start, duration, categoryId: categoryId.value }, chosen);
      if (created) finish(created);
    } else {
      const created = await addTask({ title: trimmed, start, duration, categoryId: categoryId.value });
      if (created) finish(created);
    }
  } finally {
    saving.value = false;
  }
}

function remove(): void {
  const current = task.value;
  if (!current || !canDelete.value) return;
  const orgMode = orgTarget.value;
  editor.close();
  if (orgMode) void orgSchedule.remove(current.id, { task: current });
  else void deleteTask(current.id);
}

// ------------------------------------------------------------------ copy / duplicate
const clipboard = useClipboardStore();
const uiStore = useUIStore();

/** New task: "Only 10 min free before “Standup”." when not even 15 minutes fit before the next task. */
const durationNote = computed(() =>
  mode.value === "create" && startInstant.value ? freeTimeNote(editor.suggestDurationAt(startInstant.value)) : ""
);

function copyTask(): void {
  const current = task.value;
  if (!current) return;
  editor.close();
  clipboard.copy(current, { arm: true });
  // The planner shows a "Tap a time to paste" banner; elsewhere, say where to go.
  if (!editor.isPlannerShown()) {
    uiStore.showToast(
      `Copied “${displayTitle(current.title)}”. ${isCoarse.value ? "Tap" : "Click"} a time in the planner to paste it.`,
      "info",
      5000
    );
  }
}

function duplicateTask(days: number): void {
  const current = task.value;
  if (!current) return;
  const orgMode = orgTarget.value;
  editor.close();
  if (orgMode) void clipboard.duplicateInOrg(current, days, orgPasteContext(orgMode.orgId));
  else void clipboard.duplicate(current, days);
}

const moreItems = computed<MenuItem[]>(() => [
  {
    id: "copy",
    label: "Copy",
    icon: Copy,
    // My planner copies org tasks (assigned to me or created by me) as personal tasks; an org
    // schedule pastes them as tasks of that org.
    description: !orgTarget.value && task.value && isOrgTask(task.value) ? "As a personal task" : undefined,
    onSelect: copyTask,
  },
  { id: "duplicate-day", label: "Duplicate to next day", icon: CalendarPlus, onSelect: () => duplicateTask(1) },
  { id: "duplicate-week", label: "Duplicate to next week", icon: CalendarPlus2, onSelect: () => duplicateTask(7) },
]);

// Read-only view (Q1): what, when, who.
const readOnlyWhen = computed(() => {
  const t = task.value;
  if (!t) return "";
  return `${formatDate(t.start, "weekday")} · ${formatTaskTimeRange(t.start, t.duration)}`;
});
const readOnlyOrgTime = computed(() => {
  const t = task.value;
  return t && orgTarget.value ? orgTimeFor(t.start, addMinutes(t.start, t.duration * 60)) : "";
});
/**
 * Category of the read-only view. An assigned org task counts under its ORGANIZATION (as in
 * analytics and its task list) — never the creator's own (private) category name. The opener may
 * pass the grouping it shows (name + color, e.g. the analytics task list).
 */
const readOnlyCategory = computed(() => {
  const t = task.value;
  if (!t) return { name: "", color: OTHER_COLOR };
  // In the org's own schedule: the category its blocks show (the task's own).
  if (orgTarget.value) return { name: t.categoryName, color: t.categoryColor || OTHER_COLOR };
  if (isOrgTask(t)) {
    const hint = state.categoryHint;
    return { name: hint?.name || organizationLabel(t), color: hint?.color || t.categoryColor || OTHER_COLOR };
  }
  const own = categories.value.find((c) => c.id === t.categoryId);
  return { name: own?.name ?? t.categoryName, color: own?.color ?? t.categoryColor ?? OTHER_COLOR };
});

function onPanelKeydown(event: KeyboardEvent): void {
  if (event.key === "Enter" && isModKey(event)) {
    event.preventDefault();
    void save();
  }
}

function onCategoryCreated(category: Category): void {
  categoryId.value = category.id;
}

const invalidStart = computed(() => !isDateKey(datePart.value) || !isTimeOfDay(timePart.value));
</script>

<template>
  <UiDialog
    v-model:open="open"
    :title="dialogTitle"
    hide-header
    size="md"
    :anchor-rect="state.anchorRect"
    class="task-editor"
    @keydown="onPanelKeydown"
  >
    <!-- Read-only org task (assigned by an admin, Q1): facts + Close. -->
    <div v-if="isReadOnly && task" class="editor editor--readonly">
      <div class="editor__head">
        <p class="editor__kind" aria-hidden="true">{{ dialogTitle }}</p>
        <div class="editor__head-actions">
          <UiMenu :items="moreItems" placement="bottom-end">
            <template #trigger="{ toggle, triggerProps }">
              <UiIconButton label="More actions" size="sm" :tooltip="false" v-bind="triggerProps" @click="toggle">
                <Ellipsis :size="16" />
              </UiIconButton>
            </template>
          </UiMenu>
          <UiIconButton label="Close" size="sm" :tooltip="false" @click="open = false">
            <X :size="16" />
          </UiIconButton>
        </div>
      </div>
      <div class="ro__heading">
        <span class="org-badge" aria-hidden="true">{{ orgMonogram(orgName) }}</span>
        <h3 class="ro__title">{{ displayTitle(task.title) }}</h3>
      </div>
      <p v-if="orgLine" class="ro__assigned">{{ orgLine }}</p>
      <dl class="ro__facts">
        <div class="ro__fact">
          <dt>When</dt>
          <dd class="tabular">
            {{ readOnlyWhen }}
            <span v-if="readOnlyOrgTime" class="ro__zone">{{ readOnlyOrgTime }}</span>
          </dd>
        </div>
        <div class="ro__fact">
          <dt>Duration</dt>
          <dd class="tabular">{{ formatDurationMinutes(task.duration * 60) }}</dd>
        </div>
        <div class="ro__fact">
          <dt>Category</dt>
          <dd>
            <span class="ro__dot" :style="{ backgroundColor: readOnlyCategory.color }" aria-hidden="true" />
            {{ readOnlyCategory.name }}
          </dd>
        </div>
        <div v-if="assigneeNames.length > 0" class="ro__fact">
          <dt>Assigned to</dt>
          <dd>
            <ul class="ro__people" role="list">
              <li v-for="(name, i) in assigneeNames" :key="i">{{ name }}</li>
            </ul>
          </dd>
        </div>
      </dl>
      <p class="ro__note">Only an admin of {{ orgName }} can change this task.</p>
    </div>

    <form v-else id="task-editor-form" class="editor" novalidate @submit.prevent="save">
      <div class="editor__head">
        <p class="editor__kind" aria-hidden="true">{{ dialogTitle }}</p>
        <div class="editor__head-actions">
          <UiMenu v-if="isEditing" :items="moreItems" placement="bottom-end">
            <template #trigger="{ toggle, triggerProps }">
              <UiIconButton label="More actions" size="sm" :tooltip="false" v-bind="triggerProps" @click="toggle">
                <Ellipsis :size="16" />
              </UiIconButton>
            </template>
          </UiMenu>
          <UiIconButton label="Close" size="sm" :tooltip="false" @click="open = false">
            <X :size="16" />
          </UiIconButton>
        </div>
      </div>
      <div v-if="orgLine" class="editor__org">
        <span class="org-badge" aria-hidden="true">{{ orgMonogram(orgName) }}</span>
        <span>{{ orgLine }}</span>
        <span v-if="orgForWhom" class="editor__org-people">· {{ orgForWhom }}</span>
      </div>

      <UiInput
        id="task-editor-title"
        v-model="title"
        class="editor__title"
        label="Title"
        hide-label
        size="lg"
        placeholder="Task name"
        autocomplete="off"
        data-autofocus
        :error="titleError || undefined"
        @update:model-value="titleError = ''"
        @keydown="onTitleKeydown"
      />

      <!-- Templates (create mode; not for org tasks, whose endpoints take no template) -->
      <section v-if="!isEditing && !orgTarget" class="editor__section" aria-labelledby="editor-templates-label">
        <template v-if="templates.length > 0">
          <template v-if="filteredTemplates.length > 0">
            <p id="editor-templates-label" class="editor__caption">Templates · add instantly</p>
            <div ref="templateRow" class="templates" role="toolbar" aria-labelledby="editor-templates-label">
              <button
                v-for="(template, index) in visibleTemplates"
                :key="template.id"
                type="button"
                class="template-chip"
                :tabindex="index === templateTabStop ? 0 : -1"
                :disabled="saving || invalidStart"
                :aria-label="`Add ${displayTitle(template.title, 'Untitled template')}, ${formatDurationMinutes(template.duration * 60)}, ${template.categoryName}`"
                :title="displayTitle(template.title, 'Untitled template')"
                @click="applyTemplate(template)"
                @keydown="onTemplateKeydown($event, index)"
              >
                <span class="template-chip__dot" :style="{ backgroundColor: templateColor(template) }" />
                <span class="template-chip__title">{{ displayTitle(template.title, "Untitled template") }}</span>
                <span class="template-chip__meta tabular">{{ formatDurationMinutes(template.duration * 60) }}</span>
              </button>
              <button
                v-if="hiddenTemplateCount > 0"
                type="button"
                class="template-chip template-chip--more"
                tabindex="-1"
                @click="showAllTemplates = true"
                @keydown="onTemplateKeydown($event, visibleTemplates.length)"
              >
                {{ hiddenTemplateCount }} more
              </button>
            </div>
          </template>
        </template>
        <p v-else id="editor-templates-label" class="editor__muted">
          No templates yet ·
          <RouterLink to="/templates" @click="open = false">Create one</RouterLink>
        </p>
      </section>

      <!-- When -->
      <fieldset class="editor__when">
        <legend class="sr-only">When</legend>
        <UiInput
          id="task-editor-date"
          v-model="datePart"
          class="editor__date"
          label="Date"
          type="date"
          required
          :error="dateError || undefined"
          @update:model-value="dateError = ''"
        />
        <UiInput
          id="task-editor-start"
          v-model="timePart"
          label="Start"
          type="time"
          step="900"
          required
          :error="startError || undefined"
          @update:model-value="startError = ''"
        />
        <UiInput
          :model-value="endTime"
          label="End"
          type="time"
          step="900"
          :hint="endsNextDay ? '+1 day' : undefined"
          @update:model-value="onEndInput"
        />
      </fieldset>
      <p v-if="startTimeHint" class="editor__hint" role="note">{{ startTimeHint }}</p>
      <p v-if="orgTimeHint" class="editor__zone tabular" role="note">
        <Globe :size="14" aria-hidden="true" />
        <span>{{ orgTimeHint }}</span>
      </p>

      <div class="editor__section">
        <DurationChips v-model="durationMin" />
        <p class="editor__muted tabular" aria-live="polite">Duration {{ durationText }}</p>
        <p v-if="durationNote" class="editor__note" role="note">{{ durationNote }}</p>
      </div>

      <div class="editor__section editor__categories">
        <p id="editor-category-label" class="editor__caption">Category</p>
        <CategoryChips
          v-model="categoryId"
          :categories="editorCategories"
          label="Category"
          @update:model-value="categoryError = ''"
          @create="categoryEditorOpen = true"
        />
        <p v-if="categoryError" class="editor__error" role="alert">
          <CircleAlert :size="14" />
          <span>{{ categoryError }}</span>
        </p>
      </div>

      <div v-if="showAssignees" class="editor__section editor__assignees">
        <MemberMultiSelect
          v-model="assigneeIds"
          :members="memberOptions"
          label="For"
          :me-id="currentUserId"
          :loading="membersLoading"
          :hint="membersError || undefined"
          :error="assigneeError || undefined"
          @update:model-value="assigneeError = ''"
        />
      </div>

      <ul v-if="overlapNotes.length > 0" class="editor__warnings" role="list" aria-live="polite">
        <li v-for="(note, i) in overlapNotes" :key="i" class="editor__warning">
          <TriangleAlert :size="14" aria-hidden="true" />
          <span>{{ note }}</span>
        </li>
      </ul>
    </form>

    <template #footer>
      <template v-if="isReadOnly">
        <UiButton variant="secondary" data-autofocus @click="open = false">Close</UiButton>
      </template>
      <template v-else>
        <UiButton v-if="isEditing && canDelete" variant="danger-ghost" class="editor__delete" @click="remove">
          <template #leading><Trash2 :size="16" /></template>
          Delete
        </UiButton>
        <UiButton variant="ghost" @click="open = false">Cancel</UiButton>
        <!-- While a modal is open the app-wide "Waking up the server…" pill stands down; the
             button says it instead. -->
        <UiButton variant="primary" type="submit" form="task-editor-form" :loading="saving">
          {{ saving && isMutationSlow ? "Waking up the server…" : isEditing ? "Save" : "Add task" }}
          <template v-if="!isCoarse" #trailing><UiKbd :keys="['Enter']" tone="onAccent" /></template>
        </UiButton>
      </template>
    </template>
  </UiDialog>

  <CategoryEditor v-model:open="categoryEditorOpen" @saved="onCategoryCreated" />
</template>

<style scoped>
.editor {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}
.editor__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin: calc(var(--space-2) * -1) calc(var(--space-2) * -1) calc(var(--space-2) * -1) 0;
}
/* ----- org tasks ----- */
.org-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  min-width: 20px;
  height: 20px;
  padding: 0 4px;
  border-radius: var(--radius-xs);
  background-color: var(--bg-muted);
  color: var(--text-secondary);
  font-size: var(--fs-11);
  line-height: var(--lh-11);
  font-weight: var(--fw-semibold);
}
.editor__org {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-1-5);
  margin-top: calc(var(--space-2) * -1);
  font-size: var(--fs-13);
  line-height: var(--lh-13);
  color: var(--text-secondary);
}
.editor__org-people {
  color: var(--text-tertiary);
}
.ro__heading {
  display: flex;
  align-items: flex-start;
  gap: var(--space-2);
}
.ro__heading .org-badge {
  margin-top: 3px;
}
.ro__title {
  font-size: var(--fs-17);
  line-height: var(--lh-17);
  font-weight: var(--fw-semibold);
  letter-spacing: var(--tracking-tight);
  overflow-wrap: anywhere;
}
.ro__assigned {
  margin-top: calc(var(--space-3) * -1);
  font-size: var(--fs-13);
  line-height: var(--lh-13);
  color: var(--text-secondary);
}
.ro__facts {
  display: flex;
  flex-direction: column;
  gap: var(--space-2-5);
  margin: 0;
}
.ro__fact {
  display: grid;
  grid-template-columns: 96px minmax(0, 1fr);
  gap: var(--space-3);
  font-size: var(--fs-14);
  line-height: var(--lh-14);
}
.ro__fact dt {
  color: var(--text-tertiary);
  font-size: var(--fs-13);
}
.ro__fact dd {
  margin: 0;
  color: var(--text-primary);
  overflow-wrap: anywhere;
}
.ro__dot {
  display: inline-block;
  width: 8px;
  height: 8px;
  margin-right: var(--space-1);
  border-radius: var(--radius-full);
}
.ro__people {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.ro__note {
  padding: var(--space-2) var(--space-2-5);
  border-radius: var(--radius-md);
  background-color: var(--bg-subtle);
  font-size: var(--fs-12);
  line-height: var(--lh-12);
  color: var(--text-secondary);
}
.editor__head-actions {
  display: flex;
  align-items: center;
  gap: var(--space-1);
}
.editor__note {
  font-size: var(--fs-12);
  line-height: var(--lh-12);
  color: var(--warning-text);
}
.editor__kind {
  font-size: var(--fs-13);
  line-height: var(--lh-13);
  font-weight: var(--fw-medium);
  color: var(--text-secondary);
}

/* Title: borderless until focused. */
.editor__title :deep(.ui-input) {
  border-color: transparent;
  background-color: transparent;
  margin: 0 -14px;
}
.editor__title :deep(.ui-input:hover) {
  border-color: var(--border-default);
}
.editor__title :deep(.ui-input:focus-within) {
  border-color: var(--accent);
  background-color: var(--bg-input);
}
.editor__title :deep(.ui-input__native) {
  font-size: var(--fs-17);
  line-height: var(--lh-17);
  font-weight: var(--fw-semibold);
  letter-spacing: var(--tracking-tight);
}
@media (pointer: coarse) {
  .editor__title :deep(.ui-input__native) {
    font-size: max(16px, var(--fs-17));
  }
}

.editor__section {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.editor__caption {
  font-size: var(--fs-12);
  line-height: var(--lh-12);
  font-weight: var(--fw-medium);
  color: var(--text-tertiary);
}
.editor__muted {
  font-size: var(--fs-12);
  line-height: var(--lh-12);
  color: var(--text-tertiary);
}
.editor__error {
  display: flex;
  align-items: flex-start;
  gap: var(--space-1);
  font-size: var(--fs-12);
  line-height: var(--lh-12);
  color: var(--danger-text);
}
.editor__error .lucide {
  margin-top: 1px;
}
.editor__hint {
  margin-top: calc(var(--space-2) * -1);
  font-size: var(--fs-12);
  line-height: var(--lh-12);
  color: var(--warning-text);
}

.templates {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-1-5);
}
.template-chip {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1-5);
  max-width: 100%;
  height: 28px;
  padding: 0 var(--space-2-5);
  border: 1px solid var(--border-default);
  border-radius: var(--radius-full);
  background-color: var(--bg-surface);
  font-size: var(--fs-13);
  line-height: var(--lh-13);
  font-weight: var(--fw-medium);
  color: var(--text-primary);
  transition: background-color var(--dur-fast) var(--ease-standard), border-color var(--dur-fast) var(--ease-standard);
}
@media (pointer: coarse) {
  .template-chip {
    height: 36px;
  }
}
.template-chip:hover:not(:disabled) {
  background-color: var(--bg-subtle);
  border-color: var(--border-strong);
}
.template-chip:disabled {
  opacity: 0.5;
}
.template-chip__dot {
  width: 8px;
  height: 8px;
  border-radius: var(--radius-full);
  flex-shrink: 0;
}
.template-chip__title {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.template-chip__meta {
  color: var(--text-tertiary);
  font-weight: var(--fw-regular);
}
.template-chip--more {
  color: var(--text-secondary);
  border-style: dashed;
}

.editor__when {
  display: grid;
  grid-template-columns: minmax(0, 1.4fr) minmax(0, 1fr) minmax(0, 1fr);
  gap: var(--space-2);
  margin: 0;
  padding: 0;
  border: 0;
  min-width: 0;
}
@media (max-width: 479.98px) {
  .editor__when {
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  }
  .editor__date {
    grid-column: 1 / -1;
  }
}

.editor__delete {
  margin-right: auto;
}

/* ----- org mode ----- */
.editor__zone {
  display: flex;
  align-items: center;
  gap: var(--space-1-5);
  margin-top: calc(var(--space-2) * -1);
  font-size: var(--fs-12);
  line-height: var(--lh-12);
  color: var(--text-secondary);
}
.ro__zone {
  display: block;
  margin-top: 2px;
  font-size: var(--fs-12);
  line-height: var(--lh-12);
  color: var(--text-secondary);
}
.editor__warnings {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  margin: 0;
  padding: var(--space-2) var(--space-2-5);
  border: 1px solid color-mix(in srgb, var(--warning-solid) 35%, transparent);
  border-radius: var(--radius-md);
  background-color: var(--warning-subtle);
  list-style: none;
}
.editor__warning {
  display: flex;
  align-items: flex-start;
  gap: var(--space-1-5);
  font-size: var(--fs-12);
  line-height: var(--lh-12);
  color: var(--text-primary);
}
.editor__warning .lucide {
  flex-shrink: 0;
  margin-top: 1px;
  color: var(--warning-text);
}
</style>
