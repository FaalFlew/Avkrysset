<script setup lang="ts">
/**
 * OrgScheduleView — an organization's shared week (3C). The same grid as My planner (WeekView),
 * fed by the org's PlannerSource (orgScheduleStore):
 * - Week-number navigation shared with My planner (uiStore.currentDate): header, week picker,
 *   phone day strip and day swipe, cross-week drag — all as in the planner.
 * - Times are the VIEWER's (D5); when the org's zone shows other wall-clock times this week, a note
 *   says so ("Times are in your time zone (Europe/Oslo). Acme uses America/New_York.") and the
 *   editor adds "03:00–04:00 Acme time".
 * - Blocks carry the assignees' initials. Owner/Admin get a member filter ("Everyone" + each
 *   member; hidden while the org has a single member); members only ever see their own tasks (Q6)
 *   and can't move tasks an admin assigned (Q1).
 * - Overlaps never block (Q3); the editor and the toasts warn about tasks of the same people.
 * Rendered inside OrgLayout (the membership is confirmed). Shortcuts: T today, J/→ next, K/←
 * previous (week; day on phones), D week picker, Esc ends tap-to-paste.
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { ClipboardPaste, Globe, RotateCw, TriangleAlert } from "lucide-vue-next";
import WeekView from "@/components/WeekView.vue";
import PlannerHeader from "@/components/planner/PlannerHeader.vue";
import WeekStrip from "@/components/planner/WeekStrip.vue";
import OrgMonogram from "@/components/org/OrgMonogram.vue";
import UiLoadingBar from "@/components/ui/UiLoadingBar.vue";
import UiButton from "@/components/ui/UiButton.vue";
import UiSelect from "@/components/ui/UiSelect.vue";
import type { SelectOption } from "@/components/ui/types";
import { providePlannerSource } from "@/components/planner/plannerSource";
import { createOrgPlannerSource } from "@/components/planner/orgPlannerSource";
import { useWorkspace } from "@/components/shell/useWorkspace";
import { useTasks } from "@/composables/useTasks";
import { useBreakpoint } from "@/composables/useMediaQuery";
import { useTimeZone, useToday } from "@/composables/useClock";
import { useTaskEditor } from "@/composables/useTaskEditor";
import { useHotkeyScope, isNeutralTarget } from "@/composables/useHotkeys";
import { useOrgPermissions } from "@/composables/useOrgPermissions";
import { useOrgScheduleStore } from "@/stores/orgScheduleStore";
import { useOrgStore } from "@/stores/orgStore";
import { useClipboardStore } from "@/stores/clipboardStore";
import { displayTitle } from "@/lib/plannerFormat";
import { getActiveTimeZone, toDateKey, weekRange, zoneDiffersFromActive, type DateKey } from "@/lib/datetime";
import { currentZoneName } from "@/lib/zoneNames";
import { isMutationSlow } from "@/services/slowRequests";
import type { SelectableMember } from "@/types/org";

const SLOW_LOADING_MS = 2500;
const EVERYONE = "";

const { orgId: routeOrgId, org } = useWorkspace();
/** OrgLayout keys this page by org, so the id is fixed for its lifetime. */
const orgId = routeOrgId.value ?? "";
const store = useOrgScheduleStore();
const orgStore = useOrgStore();
const clipboard = useClipboardStore();
const editor = useTaskEditor();
const perms = useOrgPermissions(orgId);
const { currentDate, currentWeek, nextWeek, previousWeek, nextDay, previousDay, goToToday, selectDate } = useTasks();
const { isMobile, isDesktop, isCoarse } = useBreakpoint();
const { timeZone } = useTimeZone();
const today = useToday();

const source = createOrgPlannerSource(orgId);
providePlannerSource(source);

const weekView = ref<InstanceType<typeof WeekView> | null>(null);
const header = ref<InstanceType<typeof PlannerHeader> | null>(null);
const weekStrip = ref<InstanceType<typeof WeekStrip> | null>(null);

/** 7 days on ≥ 768px; the selected day on phones. */
const visibleDays = computed<DateKey[]>(() => (isMobile.value ? [currentDate.value] : currentWeek.value));
const currentWeekStart = computed(() => currentWeek.value[0]!);
const range = computed(() => weekRange(currentWeekStart.value));

onMounted(() => {
  editor.setVisibleDaysProvider(() => visibleDays.value);
  // A new task's default length fits the free time before the next task on THIS grid.
  editor.setPlannedTasksOverride(() => source.tasks());
});
onBeforeUnmount(() => {
  editor.setVisibleDaysProvider(null);
  editor.setPlannedTasksOverride(null);
});

// ------------------------------------------------------------------ member filter (Owner/Admin)
const canFilter = computed(() => perms.allowed("schedule.viewAll"));
/**
 * The org's active members, straight from orgStore's cache, so joins and leaves (live events,
 * 3G) show at once. Empty while not loaded, or when loading failed (no filter then; the schedule
 * still shows everyone).
 */
const members = computed<SelectableMember[]>(() => {
  if (!canFilter.value) return [];
  const key = Object.keys(orgStore.selectable).find((k) => k.toLowerCase() === orgId.toLowerCase());
  return key ? (orgStore.selectable[key] ?? []) : [];
});
/** Kept across visits to this org's schedule (the store remembers the last filter). */
const memberFilter = ref<string>(store.orgId?.toLowerCase() === orgId.toLowerCase() ? (store.memberId ?? EVERYONE) : EVERYONE);

watch(
  canFilter,
  (allowed) => {
    if (!allowed) {
      memberFilter.value = EVERYONE;
      return;
    }
    orgStore.selectableMembers(orgId).catch(() => undefined);
  },
  { immediate: true }
);
// The member shown left (now, or before the list loaded): show everyone.
watch(
  members,
  (list) => {
    const shown = memberFilter.value.toLowerCase();
    if (shown && list.length > 0 && !list.some((m) => m.userId.toLowerCase() === shown)) memberFilter.value = EVERYONE;
  },
  { immediate: true }
);

/** Hidden while the org has a single member (backlog 5), so small orgs look clean. */
const showFilter = computed(() => canFilter.value && members.value.length > 1);
const filterOptions = computed<SelectOption<string>[]>(() => {
  const me = perms.meId.value?.toLowerCase();
  const sorted = [...members.value].sort((a, b) => {
    const aMe = a.userId.toLowerCase() === me;
    const bMe = b.userId.toLowerCase() === me;
    if (aMe !== bMe) return aMe ? -1 : 1;
    return (a.displayName || a.userEmail).localeCompare(b.displayName || b.userEmail, undefined, { sensitivity: "base" });
  });
  return [
    { value: EVERYONE, label: "Everyone" },
    ...sorted.map((m) => ({
      value: m.userId,
      label: m.userId.toLowerCase() === me ? `${m.displayName || m.userEmail} (you)` : m.displayName || m.userEmail,
    })),
  ];
});

// ------------------------------------------------------------------ loading
const memberForLoad = computed(() => (canFilter.value && memberFilter.value ? memberFilter.value : null));
watch(
  [currentWeekStart, memberForLoad, timeZone],
  () => {
    void store.load(orgId, range.value, memberForLoad.value);
  },
  { immediate: true }
);

const isBusy = computed(() => store.isLoading);
const showSlowHint = ref(false);
let slowTimer: number | undefined;
watch(
  isBusy,
  (busy) => {
    window.clearTimeout(slowTimer);
    showSlowHint.value = false;
    if (busy) slowTimer = window.setTimeout(() => (showSlowHint.value = true), SLOW_LOADING_MS);
  },
  { immediate: true }
);
onBeforeUnmount(() => window.clearTimeout(slowTimer));

const retrying = ref(false);
async function retry(): Promise<void> {
  retrying.value = true;
  try {
    await store.reload();
  } finally {
    retrying.value = false;
  }
}

const weekTaskDays = computed(() => {
  const set = new Set<DateKey>();
  const first = currentWeek.value[0]!;
  const last = currentWeek.value[6]!;
  for (const task of source.tasks()) {
    const day = toDateKey(task.start);
    if (day >= first && day <= last) set.add(day);
  }
  return set;
});
const showEmptyHint = computed(() => !isBusy.value && !store.error && weekTaskDays.value.size === 0);
const emptyHint = computed(() => {
  const filteredTo = memberFilter.value ? filterOptions.value.find((o) => o.value === memberFilter.value)?.label : null;
  const nothing = canFilter.value
    ? filteredTo
      ? `Nothing scheduled for ${filteredTo.replace(/ \(you\)$/, "")} this week`
      : "Nothing scheduled this week"
    : "Nothing scheduled for you this week";
  return `${nothing} · ${isCoarse.value ? "tap" : "click"} a time to add a task`;
});

// ------------------------------------------------------------------ zone note
const zoneNote = computed(() => {
  const o = org.value;
  if (!o || !zoneDiffersFromActive(o.timeZoneId, range.value)) return "";
  return `Times are in your time zone (${currentZoneName(getActiveTimeZone())}). ${o.name} uses ${currentZoneName(o.timeZoneId)}.`;
});

// ------------------------------------------------------------------ navigation
function goNext(): void {
  if (isMobile.value) nextDay();
  else nextWeek();
}
function goPrev(): void {
  if (isMobile.value) previousDay();
  else previousWeek();
}
function goToday(): void {
  goToToday();
  void nextTick(() => {
    weekView.value?.scrollToNow(true);
    weekStrip.value?.revealSelected();
  });
}

watch(currentWeekStart, () => {
  void nextTick(() => weekView.value?.autoScroll(false));
});

useHotkeyScope({
  t: () => goToday(),
  j: () => goNext(),
  k: () => goPrev(),
  d: () => {
    void header.value?.openPicker();
  },
  ArrowRight: (event) => {
    if (!isNeutralTarget(event.target)) return false;
    goNext();
  },
  ArrowLeft: (event) => {
    if (!isNeutralTarget(event.target)) return false;
    goPrev();
  },
  Escape: () => {
    if (!clipboard.isArmed) return false;
    clipboard.disarm();
  },
});

// ------------------------------------------------------------------ tap to paste
const pasteTitle = computed(() => (clipboard.isArmed && clipboard.copied ? displayTitle(clipboard.copied.title) : null));
</script>

<template>
  <div class="org-schedule">
    <PlannerHeader
      ref="header"
      :days="visibleDays"
      :week="currentWeek"
      :mobile="isMobile"
      :show-time-zone="isDesktop"
      @today="goToday"
      @prev="goPrev"
      @next="goNext"
    />
    <div class="org-schedule__toolbar" :class="{ 'org-schedule__toolbar--mobile': isMobile }">
      <p class="org-schedule__org">
        <OrgMonogram :name="org?.name" :color="org?.color" size="sm" />
        <span class="org-schedule__org-name">{{ org?.name }}</span>
        <span class="org-schedule__org-page">· Schedule</span>
      </p>
      <UiSelect
        v-if="showFilter"
        v-model="memberFilter"
        class="org-schedule__filter"
        label="Show tasks for"
        hide-label
        :options="filterOptions"
      />
      <p v-if="zoneNote" class="org-schedule__zone" role="note">
        <Globe :size="14" aria-hidden="true" />
        <span>{{ zoneNote }}</span>
      </p>
    </div>
    <WeekStrip
      v-if="isMobile"
      ref="weekStrip"
      :selected="currentDate"
      :today="today"
      :busy-days="weekTaskDays"
      @select="selectDate"
    />
    <UiLoadingBar :active="isBusy" class="org-schedule__loading" />
    <p v-if="isBusy" class="sr-only" role="status">Loading the schedule…</p>

    <div class="org-schedule__grid-area">
      <WeekView
        ref="weekView"
        :days="visibleDays"
        :busy="isBusy"
        @navigate="selectDate"
        @advance="(side) => (side > 0 ? goNext() : goPrev())"
      />

      <div class="org-schedule__overlay" aria-live="polite">
        <div v-if="pasteTitle" class="paste-banner">
          <ClipboardPaste :size="16" class="paste-banner__icon" />
          <p class="paste-banner__text">
            {{ isCoarse ? "Tap" : "Click" }} a time to paste “<span class="paste-banner__title">{{ pasteTitle }}</span>”
          </p>
          <UiButton class="paste-banner__action" size="sm" variant="ghost" @click="clipboard.disarm()">Cancel</UiButton>
        </div>
        <div v-if="store.error" class="banner" role="alert">
          <TriangleAlert :size="16" class="banner__icon" />
          <p class="banner__text">{{ store.error }}</p>
          <UiButton class="banner__action" size="sm" variant="secondary" :loading="retrying" @click="retry">
            <template #leading><RotateCw :size="14" /></template>
            Retry
          </UiButton>
        </div>
        <p v-else-if="isBusy && showSlowHint && !isMutationSlow" class="pill">
          Waking up the server… this can take a few seconds.
        </p>
        <p v-else-if="showEmptyHint && !pasteTitle" class="pill">{{ emptyHint }}</p>
      </div>
    </div>
  </div>
</template>

<style scoped>
.org-schedule {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}
.org-schedule__toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2) var(--space-4);
  min-height: 48px;
  padding: var(--space-1-5) var(--space-6);
  border-bottom: 1px solid var(--border-subtle);
  background-color: var(--bg-app);
  flex-shrink: 0;
}
@media (min-width: 768px) and (max-width: 1023.98px) {
  .org-schedule__toolbar {
    padding: var(--space-1-5) var(--space-4);
  }
}
.org-schedule__toolbar--mobile {
  gap: var(--space-1-5) var(--space-3);
  padding: var(--space-1-5) var(--space-4);
}
.org-schedule__org {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1-5);
  min-width: 0;
  margin: 0;
  font-size: var(--fs-13);
  line-height: var(--lh-13);
  color: var(--text-secondary);
}
.org-schedule__org-name {
  overflow: hidden;
  font-weight: var(--fw-semibold);
  color: var(--text-primary);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.org-schedule__org-page {
  flex-shrink: 0;
}
.org-schedule__filter {
  width: 220px;
  max-width: 100%;
}
.org-schedule__toolbar--mobile .org-schedule__filter {
  flex: 1 1 160px;
  width: auto;
}
.org-schedule__zone {
  display: flex;
  align-items: flex-start;
  gap: var(--space-1-5);
  min-width: 0;
  margin: 0 0 0 auto;
  font-size: var(--fs-12);
  line-height: var(--lh-12);
  color: var(--text-secondary);
}
.org-schedule__zone .lucide {
  flex-shrink: 0;
  margin-top: 1px;
}
.org-schedule__toolbar--mobile .org-schedule__zone {
  flex-basis: 100%;
  margin-left: 0;
}
.org-schedule__loading {
  flex-shrink: 0;
  margin-top: -2px;
  position: relative;
  z-index: var(--z-sticky);
}
.org-schedule__grid-area {
  position: relative;
  flex: 1 1 auto;
  display: flex;
  min-height: 0;
}

/* Status line at the top of the grid body (below the sticky day headers) — as in the planner. */
.org-schedule__overlay {
  position: absolute;
  top: calc(var(--dayhead-h) + var(--space-3));
  left: 50%;
  z-index: var(--z-sticky);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--space-2);
  justify-content: center;
  width: min(640px, calc(100% - 32px));
  transform: translateX(-50%);
  pointer-events: none;
}
.org-schedule__overlay > * {
  pointer-events: auto;
}
.pill {
  max-width: 100%;
  padding: var(--space-1-5) var(--space-3);
  border: 1px solid var(--border-default);
  border-radius: var(--radius-full);
  background-color: var(--bg-raised);
  box-shadow: var(--shadow-xs);
  font-size: var(--fs-13);
  line-height: var(--lh-13);
  color: var(--text-secondary);
  text-align: center;
  pointer-events: none;
}
.org-schedule__overlay > .pill {
  pointer-events: none;
}
.paste-banner {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  max-width: 100%;
  padding: var(--space-1) var(--space-1) var(--space-1) var(--space-3);
  border: 1px solid var(--accent-border);
  border-radius: var(--radius-full);
  background-color: var(--bg-raised);
  box-shadow: var(--shadow-sm);
}
.paste-banner__icon {
  flex-shrink: 0;
  color: var(--accent-text);
}
.paste-banner__text {
  display: flex;
  min-width: 0;
  font-size: var(--fs-13);
  line-height: var(--lh-13);
  color: var(--text-primary);
  white-space: nowrap;
}
.paste-banner__title {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  font-weight: var(--fw-semibold);
}
.paste-banner__action {
  flex-shrink: 0;
}
.banner {
  display: flex;
  align-items: center;
  gap: var(--space-2-5);
  width: 100%;
  padding: var(--space-2) var(--space-2) var(--space-2) var(--space-3);
  border: 1px solid var(--danger-border);
  border-radius: var(--radius-md);
  background-color: var(--danger-subtle);
  box-shadow: var(--shadow-sm);
}
.banner__icon {
  color: var(--danger-text);
}
.banner__action {
  flex-shrink: 0;
}
.banner__text {
  flex: 1 1 auto;
  min-width: 0;
  font-size: var(--fs-13);
  line-height: var(--lh-13);
  color: var(--text-primary);
}
</style>
