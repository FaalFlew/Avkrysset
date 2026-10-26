<script setup lang="ts">
/**
 * IssueDialog — create, edit or read an issue.
 *   create / edit (owners, admins): title (1–200, Enter saves) · notes · category (one of mine; an
 *     issue created by another admin keeps theirs selectable) · edit adds "Schedule as task…" and
 *     Delete (optimistic, with Undo). Ctrl/⌘+Enter saves from any field. Errors show inline
 *     (the server's text for 404/409 — the board refetches meanwhile).
 *   view (members, and scheduled issues): what, where, category, notes; a scheduled issue says when
 *     its task is (when the viewer may see the task) with "Open schedule".
 * Props: open (v-model:open), mode, issue (edit/view), panelId (create), panelName, orgId, orgName
 * Emits: saved(issue | null), promote(issue), delete(issue), openSchedule(task)
 */
import { computed, ref, watch } from "vue";
import { CalendarClock, CalendarPlus, CircleAlert, Trash2 } from "lucide-vue-next";
import UiDialog from "@/components/ui/UiDialog.vue";
import UiButton from "@/components/ui/UiButton.vue";
import UiInput from "@/components/ui/UiInput.vue";
import UiKbd from "@/components/ui/UiKbd.vue";
import UiBadge from "@/components/ui/UiBadge.vue";
import CategoryChips from "@/components/planner/CategoryChips.vue";
import CategoryEditor from "@/components/CategoryEditor.vue";
import { useTasks } from "@/composables/useTasks";
import { useBreakpoint } from "@/composables/useMediaQuery";
import { useIssueBoardStore } from "@/stores/issueBoardStore";
import { orgService } from "@/services/orgService";
import { isMutationSlow } from "@/services/slowRequests";
import { apiErrorMessage, isSessionChangedError } from "@/lib/apiErrors";
import { isScheduled } from "@/lib/board";
import { formatDate } from "@/lib/datetime";
import { displayTitle, formatTaskTimeRange } from "@/lib/plannerFormat";
import { isModKey } from "@/lib/platform";
import { readLastCategory, rememberCategory } from "@/lib/lastCategory";
import { OTHER_COLOR } from "@/lib/categoryPalette";
import type { Category, Task } from "@/types";
import type { Issue } from "@/types/org";

const TITLE_MAX = 200;

const props = withDefaults(
  defineProps<{
    mode: "create" | "edit" | "view";
    issue?: Issue | null;
    panelId?: string | null;
    panelName?: string;
    orgId: string;
    orgName?: string;
  }>(),
  { issue: null, panelId: null, panelName: "", orgName: "" },
);
const open = defineModel<boolean>("open", { default: false });
const emit = defineEmits<{
  saved: [issue: Issue | null];
  promote: [issue: Issue];
  delete: [issue: Issue];
  openSchedule: [task: Task];
}>();

const store = useIssueBoardStore();
const { categories } = useTasks();
const { isCoarse } = useBreakpoint();

const dialogTitle = computed(() => (props.mode === "create" ? "New issue" : props.mode === "edit" ? "Edit issue" : "Issue"));
const subtitle = computed(() => (props.panelName ? `In ${props.panelName}` : undefined));

/** Mine, plus the issue's own category when it is another admin's (kept unless changed). */
const choices = computed<Category[]>(() => {
  const own = categories.value;
  const i = props.issue;
  if (props.mode === "edit" && i && i.categoryId && !own.some((c) => c.id === i.categoryId)) {
    return [{ id: i.categoryId, name: i.categoryName || "Category", color: i.categoryColor || OTHER_COLOR }, ...own];
  }
  return own;
});

const title = ref("");
const notes = ref("");
const categoryId = ref("");
const titleError = ref("");
const categoryError = ref("");
const formError = ref("");
const saving = ref(false);
const categoryEditorOpen = ref(false);

function defaultCategoryId(): string {
  const last = readLastCategory();
  if (last && categories.value.some((c) => c.id === last)) return last;
  return categories.value.find((c) => c.name !== "Other")?.id ?? categories.value[0]?.id ?? "";
}

// ------------------------------------------------------------------ the scheduled task (view)
const scheduledTask = ref<Task | null>(null);
let taskSeq = 0;

async function loadScheduledTask(issue: Issue): Promise<void> {
  const seq = ++taskSeq;
  scheduledTask.value = null;
  if (!issue.convertedToTaskId) return;
  try {
    const task = await orgService.getOrganizationTask(props.orgId, issue.convertedToTaskId);
    if (seq === taskSeq && open.value) scheduledTask.value = task;
  } catch {
    // Members only see tasks assigned to them (404), and deleted tasks are gone: no date then.
  }
}

watch(open, (isOpen) => {
  if (!isOpen) {
    taskSeq += 1;
    return;
  }
  const i = props.issue;
  title.value = props.mode === "create" ? "" : (i?.title ?? "");
  notes.value = props.mode === "create" ? "" : (i?.notes ?? "");
  categoryId.value = props.mode === "create" ? defaultCategoryId() : (i?.categoryId ?? defaultCategoryId());
  titleError.value = "";
  categoryError.value = "";
  formError.value = "";
  saving.value = false;
  scheduledTask.value = null;
  if (props.mode === "view" && i && isScheduled(i)) void loadScheduledTask(i);
});

// Categories may arrive after the dialog opened (cold start).
watch(choices, () => {
  if (open.value && props.mode !== "view" && !choices.value.some((c) => c.id === categoryId.value)) {
    categoryId.value = defaultCategoryId();
  }
});

function validate(): boolean {
  const trimmed = title.value.trim();
  titleError.value = !trimmed ? "Give the issue a name." : trimmed.length > TITLE_MAX ? `Use at most ${TITLE_MAX} characters.` : "";
  categoryError.value = choices.value.some((c) => c.id === categoryId.value)
    ? ""
    : choices.value.length === 0
      ? "Add a category first."
      : "Pick a category.";
  if (titleError.value) document.querySelector<HTMLElement>(".issue-dialog #issue-dialog-title")?.focus();
  return !titleError.value && !categoryError.value;
}

async function save(): Promise<void> {
  if (saving.value || props.mode === "view") return;
  if (!validate()) return;
  const input = { title: title.value.trim(), notes: notes.value.trim() || null, categoryId: categoryId.value };
  const category = choices.value.find((c) => c.id === categoryId.value)!;
  saving.value = true;
  formError.value = "";
  try {
    if (props.mode === "create") {
      if (!props.panelId) return;
      const created = await store.createIssue(props.panelId, input);
      rememberCategory(input.categoryId);
      open.value = false;
      emit("saved", created);
    } else if (props.issue) {
      await store.updateIssue(props.issue.id, input, { name: category.name, color: category.color });
      if (category.id !== props.issue.categoryId) rememberCategory(category.id);
      open.value = false;
      emit("saved", null);
    }
  } catch (error) {
    if (isSessionChangedError(error)) return;
    formError.value = apiErrorMessage(error, props.mode === "create" ? "Couldn't add the issue." : "Couldn't save the issue.");
  } finally {
    saving.value = false;
  }
}

function onPanelKeydown(event: KeyboardEvent): void {
  if (event.key === "Enter" && isModKey(event) && props.mode !== "view") {
    event.preventDefault();
    void save();
  }
}

function remove(): void {
  const i = props.issue;
  if (!i) return;
  open.value = false;
  emit("delete", i);
}

function promote(): void {
  const i = props.issue;
  if (!i) return;
  open.value = false;
  emit("promote", i);
}

function openSchedule(): void {
  const task = scheduledTask.value;
  if (!task) return;
  open.value = false;
  emit("openSchedule", task);
}

const viewCategory = computed(() => ({
  name: props.issue?.categoryName ?? "",
  color: props.issue?.categoryColor ?? OTHER_COLOR,
}));
</script>

<template>
  <UiDialog
    v-model:open="open"
    :title="dialogTitle"
    :description="subtitle"
    size="md"
    class="issue-dialog"
    @keydown="onPanelKeydown"
  >
    <!-- Read-only -->
    <div v-if="mode === 'view' && issue" class="issue-view">
      <div class="issue-view__heading">
        <h3 class="issue-view__title">{{ displayTitle(issue.title, "Untitled issue") }}</h3>
        <UiBadge v-if="issue.convertedToTaskId" tone="success">Scheduled</UiBadge>
      </div>
      <dl class="issue-view__facts">
        <div class="issue-view__fact">
          <dt>Category</dt>
          <dd>
            <span class="issue-view__dot" :style="{ backgroundColor: viewCategory.color }" aria-hidden="true" />
            {{ viewCategory.name }}
          </dd>
        </div>
        <div v-if="issue.createdOnUtc" class="issue-view__fact">
          <dt>Added</dt>
          <dd class="tabular">{{ formatDate(issue.createdOnUtc, "medium") }}</dd>
        </div>
        <div v-if="scheduledTask" class="issue-view__fact">
          <dt>Scheduled</dt>
          <dd class="tabular">
            {{ formatDate(scheduledTask.start, "weekday") }} · {{ formatTaskTimeRange(scheduledTask.start, scheduledTask.duration) }}
          </dd>
        </div>
      </dl>
      <div class="issue-view__notes">
        <p class="issue-view__label">Notes</p>
        <p v-if="issue.notes" class="issue-view__notes-text">{{ issue.notes }}</p>
        <p v-else class="issue-view__muted">No notes.</p>
      </div>
      <p v-if="issue.convertedToTaskId" class="issue-view__note">
        This issue is now a task{{ scheduledTask ? "" : " in the schedule" }}. Change it there.
      </p>
      <p v-else class="issue-view__note">Only the owner and admins{{ orgName ? ` of ${orgName}` : "" }} can change the board.</p>
    </div>

    <!-- Create / edit -->
    <form v-else id="issue-dialog-form" class="issue-form" novalidate @submit.prevent="save">
      <UiInput
        id="issue-dialog-title"
        v-model="title"
        label="Title"
        :maxlength="TITLE_MAX"
        autocomplete="off"
        required
        data-autofocus
        placeholder="What needs doing?"
        :error="titleError || undefined"
        @update:model-value="titleError = ''"
      />

      <div class="issue-form__field">
        <label for="issue-dialog-notes" class="issue-form__label">Notes <span class="issue-form__optional">(optional)</span></label>
        <textarea
          id="issue-dialog-notes"
          v-model="notes"
          class="issue-form__textarea"
          rows="4"
          placeholder="Details, links, steps…"
        />
      </div>

      <div class="issue-form__field">
        <p class="issue-form__label" aria-hidden="true">Category</p>
        <CategoryChips
          v-model="categoryId"
          :categories="choices"
          label="Category"
          @update:model-value="categoryError = ''"
          @create="categoryEditorOpen = true"
        />
        <p v-if="categoryError" class="issue-form__error" role="alert">
          <CircleAlert :size="14" aria-hidden="true" />
          <span>{{ categoryError }}</span>
        </p>
      </div>

      <div v-if="mode === 'edit' && issue" class="issue-form__promote">
        <span class="issue-form__promote-text">Ready to plan it?</span>
        <UiButton variant="secondary" size="sm" @click="promote">
          <template #leading><CalendarPlus :size="16" /></template>
          Schedule as task…
        </UiButton>
      </div>

      <p v-if="formError" class="issue-form__form-error" role="alert">
        <CircleAlert :size="16" aria-hidden="true" />
        <span>{{ formError }}</span>
      </p>
    </form>

    <template #footer="{ close }">
      <template v-if="mode === 'view'">
        <UiButton v-if="scheduledTask" variant="secondary" @click="openSchedule">
          <template #leading><CalendarClock :size="16" /></template>
          Open schedule
        </UiButton>
        <UiButton variant="primary" data-autofocus @click="close('button')">Close</UiButton>
      </template>
      <template v-else>
        <UiButton v-if="mode === 'edit' && issue" variant="danger-ghost" class="issue-form__delete" @click="remove">
          <template #leading><Trash2 :size="16" /></template>
          Delete
        </UiButton>
        <UiButton variant="ghost" @click="close('button')">Cancel</UiButton>
        <UiButton variant="primary" type="submit" form="issue-dialog-form" :loading="saving">
          {{ saving && isMutationSlow ? "Waking up the server…" : mode === "create" ? "Add issue" : "Save" }}
          <template v-if="!isCoarse" #trailing><UiKbd :keys="['Enter']" tone="onAccent" /></template>
        </UiButton>
      </template>
    </template>
  </UiDialog>

  <CategoryEditor v-model:open="categoryEditorOpen" @saved="(c) => (categoryId = c.id)" />
</template>

<style scoped>
.issue-form,
.issue-view {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}
.issue-form__field {
  display: flex;
  flex-direction: column;
  gap: var(--space-1-5);
}
.issue-form__label {
  font-size: var(--fs-13);
  line-height: var(--lh-13);
  font-weight: var(--fw-medium);
  color: var(--text-primary);
}
.issue-form__optional {
  font-weight: var(--fw-regular);
  color: var(--text-tertiary);
}
.issue-form__textarea {
  width: 100%;
  min-height: 96px;
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--border-input);
  border-radius: var(--radius-md);
  background-color: var(--bg-input);
  color: var(--text-primary);
  font: inherit;
  font-size: var(--input-font-size);
  line-height: var(--lh-14);
  resize: vertical;
  transition: border-color var(--dur-fast) var(--ease-standard), box-shadow var(--dur-fast) var(--ease-standard);
}
.issue-form__textarea::placeholder {
  color: var(--text-tertiary);
}
.issue-form__textarea:hover {
  border-color: var(--border-input-hover);
}
.issue-form__textarea:focus {
  outline: none;
  border-color: var(--accent);
  box-shadow: 0 0 0 3px var(--focus-ring-soft);
}
.issue-form__error {
  display: flex;
  align-items: flex-start;
  gap: var(--space-1);
  font-size: var(--fs-12);
  line-height: var(--lh-12);
  color: var(--danger-text);
}
.issue-form__promote {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-2) var(--space-2) var(--space-3);
  border-radius: var(--radius-md);
  background-color: var(--bg-subtle);
}
.issue-form__promote-text {
  font-size: var(--fs-13);
  line-height: var(--lh-13);
  color: var(--text-secondary);
}
.issue-form__form-error {
  display: flex;
  align-items: flex-start;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--danger-border);
  border-radius: var(--radius-md);
  background-color: var(--danger-subtle);
  font-size: var(--fs-13);
  line-height: var(--lh-13);
  color: var(--danger-text);
}
.issue-form__form-error .lucide {
  flex-shrink: 0;
}
.issue-form__delete {
  margin-right: auto;
}

.issue-view__heading {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--space-2);
}
.issue-view__title {
  font-size: var(--fs-17);
  line-height: var(--lh-17);
  font-weight: var(--fw-semibold);
  letter-spacing: var(--tracking-tight);
  overflow-wrap: anywhere;
}
.issue-view__facts {
  display: flex;
  flex-direction: column;
  gap: var(--space-2-5);
  margin: 0;
}
.issue-view__fact {
  display: grid;
  grid-template-columns: 96px minmax(0, 1fr);
  gap: var(--space-3);
  font-size: var(--fs-14);
  line-height: var(--lh-14);
}
.issue-view__fact dt {
  font-size: var(--fs-13);
  color: var(--text-tertiary);
}
.issue-view__fact dd {
  margin: 0;
  color: var(--text-primary);
  overflow-wrap: anywhere;
}
.issue-view__dot {
  display: inline-block;
  width: 8px;
  height: 8px;
  margin-right: var(--space-1);
  border-radius: var(--radius-full);
}
.issue-view__notes {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}
.issue-view__label {
  font-size: var(--fs-13);
  line-height: var(--lh-13);
  color: var(--text-tertiary);
}
.issue-view__notes-text {
  font-size: var(--fs-14);
  line-height: var(--lh-14);
  color: var(--text-primary);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.issue-view__muted {
  font-size: var(--fs-14);
  line-height: var(--lh-14);
  color: var(--text-tertiary);
}
.issue-view__note {
  padding: var(--space-2) var(--space-2-5);
  border-radius: var(--radius-md);
  background-color: var(--bg-subtle);
  font-size: var(--fs-12);
  line-height: var(--lh-12);
  color: var(--text-secondary);
}
@media (prefers-reduced-motion: reduce) {
  .issue-form__textarea {
    transition: none;
  }
}
</style>
