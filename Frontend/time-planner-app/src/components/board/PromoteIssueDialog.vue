<script setup lang="ts">
/**
 * PromoteIssueDialog — "Schedule as task": turn an issue into an org task.
 * Date + start are the VIEWER's wall clock (planners render in the viewer's zone, D5; a DST gap
 * or repeated time gets the same hint as the task editor), duration chips, and the assignees
 * (MemberMultiSelect, ≥ 1; me by default). When the organization's zone shows a different time,
 * a note says what time that is there. The task takes the issue's title and category.
 * Errors stay inline with the server's text; 409 ("already converted", e.g. from a stale tab) and
 * 404 end the dialog's job (the board has refetched) — only Close remains.
 * Props: open (v-model:open), issue, org (zone + name)
 * Emits: promoted(task, issue)
 */
import { computed, ref, watch } from "vue";
import { CircleAlert, Globe } from "lucide-vue-next";
import UiDialog from "@/components/ui/UiDialog.vue";
import UiButton from "@/components/ui/UiButton.vue";
import UiInput from "@/components/ui/UiInput.vue";
import UiKbd from "@/components/ui/UiKbd.vue";
import DurationChips from "@/components/planner/DurationChips.vue";
import MemberMultiSelect from "@/components/org/MemberMultiSelect.vue";
import { useBreakpoint } from "@/composables/useMediaQuery";
import { useCurrentUserId } from "@/composables/useCurrentUser";
import { useIssueBoardStore } from "@/stores/issueBoardStore";
import { useOrgStore } from "@/stores/orgStore";
import { isMutationSlow } from "@/services/slowRequests";
import { apiErrorMessage, httpStatus, isSessionChangedError } from "@/lib/apiErrors";
import { defaultPromoteStart, promotePayload } from "@/lib/board";
import {
  addMinutes,
  combineDateAndTime,
  formatDurationMinutes,
  formatTime,
  formatTimeInZone,
  formatTimeOfDay,
  formatZoneLabel,
  getActiveTimeZone,
  isDateKey,
  isTimeOfDay,
  resolveWallClock,
  toDateKey,
  zoneDiffersFromActive,
} from "@/lib/datetime";
import { displayTitle } from "@/lib/plannerFormat";
import { isModKey } from "@/lib/platform";
import { currentZoneName } from "@/lib/zoneNames";
import type { Task } from "@/types";
import type { Issue, Organization, SelectableMember } from "@/types/org";

const props = withDefaults(defineProps<{ issue: Issue | null; org?: Organization | null }>(), { org: null });
const open = defineModel<boolean>("open", { default: false });
const emit = defineEmits<{ promoted: [task: Task, issue: Issue] }>();

const store = useIssueBoardStore();
const orgStore = useOrgStore();
const meId = useCurrentUserId();
const { isCoarse } = useBreakpoint();

const datePart = ref("");
const timePart = ref("");
const durationMin = ref(60);
const assigneeIds = ref<string[]>([]);
const members = ref<SelectableMember[]>([]);
const membersLoading = ref(false);
const membersError = ref("");
const dateError = ref("");
const startError = ref("");
const assigneeError = ref("");
const formError = ref("");
/** The issue can't be scheduled any more (409 / 404): only Close remains. */
const finished = ref(false);
const saving = ref(false);
let membersSeq = 0;

const issueTitle = computed(() => displayTitle(props.issue?.title, "Untitled issue"));

async function loadMembers(): Promise<void> {
  const orgId = store.orgId;
  if (!orgId) return;
  const seq = ++membersSeq;
  membersLoading.value = true;
  membersError.value = "";
  try {
    const list = await orgStore.selectableMembers(orgId);
    if (seq !== membersSeq) return;
    members.value = list;
    const me = meId.value;
    if (assigneeIds.value.length === 0 && me && list.some((m) => m.userId.toLowerCase() === me.toLowerCase())) {
      assigneeIds.value = [list.find((m) => m.userId.toLowerCase() === me.toLowerCase())!.userId];
    }
  } catch (error) {
    if (seq !== membersSeq || isSessionChangedError(error)) return;
    membersError.value = apiErrorMessage(error, "Couldn't load the members.");
  } finally {
    if (seq === membersSeq) membersLoading.value = false;
  }
}

watch(open, (isOpen) => {
  if (!isOpen) {
    membersSeq += 1;
    return;
  }
  const start = defaultPromoteStart();
  datePart.value = start.date;
  timePart.value = start.time;
  durationMin.value = 60;
  assigneeIds.value = [];
  dateError.value = "";
  startError.value = "";
  assigneeError.value = "";
  formError.value = "";
  finished.value = false;
  saving.value = false;
  void loadMembers();
});

/** The start the request will carry (viewer's zone, DST policy of datetime.ts). */
const startInstant = computed(() =>
  isDateKey(datePart.value) && isTimeOfDay(timePart.value) ? combineDateAndTime(datePart.value, timePart.value) : null
);
const endInstant = computed(() => (startInstant.value ? addMinutes(startInstant.value, durationMin.value) : null));
const endText = computed(() => {
  if (!startInstant.value || !endInstant.value) return "";
  const nextDay = toDateKey(endInstant.value) !== toDateKey(startInstant.value);
  return `Ends ${formatTime(endInstant.value)}${nextDay ? " (next day)" : ""} · ${formatDurationMinutes(durationMin.value)}`;
});

/** DST surprises on the chosen date (same wording as the task editor). */
const startHint = computed(() => {
  if (!isDateKey(datePart.value) || !isTimeOfDay(timePart.value)) return "";
  const { instant, status } = resolveWallClock(datePart.value, timePart.value);
  if (status === "gap") {
    return `${formatTimeOfDay(timePart.value)} doesn't exist on this date (clocks move forward); the task will start at ${formatTime(instant)}.`;
  }
  if (status === "ambiguous") {
    return `${formatTimeOfDay(timePart.value)} happens twice on this date (clocks move back); the first occurrence is used.`;
  }
  return "";
});

const myZoneLabel = computed(() => formatZoneLabel(currentZoneName(getActiveTimeZone()), startInstant.value ?? undefined));
/** "That's 03:00 for Acme (America/New_York)." when the org's clock shows another time. */
const orgTimeNote = computed(() => {
  const org = props.org;
  const start = startInstant.value;
  if (!org || !start || !endInstant.value) return "";
  if (!zoneDiffersFromActive(org.timeZoneId, { start, end: endInstant.value })) return "";
  return `That's ${formatTimeInZone(start, org.timeZoneId)} for ${org.name} (${currentZoneName(org.timeZoneId)}).`;
});

function validate(): boolean {
  dateError.value = isDateKey(datePart.value) ? "" : "Pick a date.";
  startError.value = isTimeOfDay(timePart.value) ? "" : "Pick a start time.";
  assigneeError.value = assigneeIds.value.length > 0 ? "" : "Pick at least one person.";
  return !dateError.value && !startError.value && !assigneeError.value;
}

async function submit(): Promise<void> {
  const issue = props.issue;
  if (!issue || saving.value || finished.value) return;
  if (!validate()) return;
  const payload = promotePayload({
    date: datePart.value,
    time: timePart.value,
    durationMinutes: durationMin.value,
    assigneeIds: assigneeIds.value,
  });
  if (!payload) return;
  saving.value = true;
  formError.value = "";
  try {
    const task = await store.promoteIssue(issue.id, payload);
    open.value = false;
    emit("promoted", task, issue);
  } catch (error) {
    if (isSessionChangedError(error)) return;
    const status = httpStatus(error);
    formError.value = apiErrorMessage(error, "Couldn't schedule the issue.");
    if (status === 404 || status === 409) finished.value = true;
  } finally {
    saving.value = false;
  }
}

function onPanelKeydown(event: KeyboardEvent): void {
  if (event.key === "Enter" && isModKey(event)) {
    event.preventDefault();
    void submit();
  }
}
</script>

<template>
  <UiDialog
    v-model:open="open"
    title="Schedule as task"
    :description="issue ? `“${issueTitle}” becomes a task in the schedule and leaves the board.` : undefined"
    size="md"
    class="promote-dialog"
    @keydown="onPanelKeydown"
  >
    <form id="promote-issue-form" class="promote" novalidate @submit.prevent="submit">
      <fieldset class="promote__when" :disabled="finished">
        <legend class="sr-only">When</legend>
        <UiInput
          id="promote-date"
          v-model="datePart"
          class="promote__date"
          label="Date"
          type="date"
          required
          data-autofocus
          :error="dateError || undefined"
          @update:model-value="dateError = ''"
        />
        <UiInput
          id="promote-start"
          v-model="timePart"
          label="Start"
          type="time"
          step="900"
          required
          :error="startError || undefined"
          @update:model-value="startError = ''"
        />
      </fieldset>
      <p v-if="startHint" class="promote__hint" role="note">{{ startHint }}</p>

      <div class="promote__section">
        <p class="promote__caption" aria-hidden="true">Duration</p>
        <DurationChips v-model="durationMin" />
        <p class="promote__muted tabular" aria-live="polite">{{ endText }}</p>
      </div>

      <p class="promote__zone">
        <Globe :size="14" aria-hidden="true" />
        <span>
          Times are in your time zone, {{ myZoneLabel }}.{{ orgTimeNote ? ` ${orgTimeNote}` : "" }}
        </span>
      </p>

      <MemberMultiSelect
        v-model="assigneeIds"
        :members="members"
        :me-id="meId"
        :loading="membersLoading && members.length === 0"
        :disabled="finished"
        :error="assigneeError || membersError || undefined"
        @update:model-value="assigneeError = ''"
      />
      <UiButton v-if="membersError" variant="secondary" size="sm" class="promote__retry" @click="loadMembers">Try again</UiButton>

      <p v-if="formError" class="promote__error" role="alert">
        <CircleAlert :size="16" aria-hidden="true" />
        <span>{{ formError }}</span>
      </p>
    </form>

    <template #footer="{ close }">
      <template v-if="finished">
        <UiButton variant="primary" @click="close('button')">Close</UiButton>
      </template>
      <template v-else>
        <UiButton variant="ghost" @click="close('button')">Cancel</UiButton>
        <UiButton variant="primary" type="submit" form="promote-issue-form" :loading="saving">
          {{ saving && isMutationSlow ? "Waking up the server…" : "Schedule" }}
          <template v-if="!isCoarse" #trailing><UiKbd :keys="['Mod', 'Enter']" tone="onAccent" /></template>
        </UiButton>
      </template>
    </template>
  </UiDialog>
</template>

<style scoped>
.promote {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}
.promote__when {
  display: grid;
  grid-template-columns: minmax(0, 1.4fr) minmax(0, 1fr);
  gap: var(--space-2);
  min-width: 0;
  margin: 0;
  padding: 0;
  border: 0;
}
.promote__hint {
  margin-top: calc(var(--space-2) * -1);
  font-size: var(--fs-12);
  line-height: var(--lh-12);
  color: var(--warning-text);
}
.promote__section {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.promote__caption {
  font-size: var(--fs-13);
  line-height: var(--lh-13);
  font-weight: var(--fw-medium);
  color: var(--text-primary);
}
.promote__muted {
  font-size: var(--fs-12);
  line-height: var(--lh-12);
  color: var(--text-tertiary);
}
.promote__zone {
  display: flex;
  align-items: flex-start;
  gap: var(--space-1-5);
  padding: var(--space-2) var(--space-2-5);
  border-radius: var(--radius-md);
  background-color: var(--bg-subtle);
  font-size: var(--fs-12);
  line-height: var(--lh-12);
  color: var(--text-secondary);
}
.promote__zone .lucide {
  flex-shrink: 0;
  margin-top: 1px;
}
.promote__retry {
  align-self: flex-start;
  margin-top: calc(var(--space-2) * -1);
}
.promote__error {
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
.promote__error .lucide {
  flex-shrink: 0;
}
</style>
