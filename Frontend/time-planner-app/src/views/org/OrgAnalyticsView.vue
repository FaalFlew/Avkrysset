<script setup lang="ts">
/**
 * OrgAnalyticsView — /orgs/:orgId/analytics[?member=<id>].
 * Owner/Admin: the organization's KPIs (total hours, assigned person-hours, tasks, members with
 * time), hours by period, time by category and time per member; a member row opens that member's
 * analytics (?member=<id>, "All members" goes back). Members: their own analytics only.
 * The filters send the SELECTION; the server resolves it in the organization's zone (its label is
 * the subtitle) — the device zone never shapes these numbers.
 * The header keeps an (empty) actions slot for the Phase 4 Export menu.
 */
import { computed } from "vue";
import { useRoute, useRouter } from "vue-router";
import { ArrowLeft, CalendarRange } from "lucide-vue-next";
import { UiBadge, UiButton, UiEmptyState, UiErrorState, UiPageHeader } from "@/components/ui";
import AnalyticsFilters from "@/components/analytics/AnalyticsFilters.vue";
import KpiTiles from "@/components/analytics/KpiTiles.vue";
import HoursBarChart from "@/components/analytics/HoursBarChart.vue";
import CategoryDonut from "@/components/analytics/CategoryDonut.vue";
import MemberHoursCard from "@/components/org/analytics/MemberHoursCard.vue";
import type { KpiTile } from "@/components/analytics/types";
import { selectionShortLabel } from "@/components/analytics/format";
import { useWorkspace } from "@/components/shell/useWorkspace";
import { orgPagePath } from "@/components/shell/navItems";
import { useOrgPermissions } from "@/composables/useOrgPermissions";
import { useAnalyticsSelection } from "@/composables/useAnalyticsSelection";
import { useOrgAnalytics, useOrgAnalyticsYears } from "@/composables/useOrgAnalytics";
import { memberTimeRows } from "@/lib/orgAnalytics";
import { formatCount, formatHours, pluralize } from "@/lib/format";
import { currentZoneName } from "@/lib/zoneNames";

const route = useRoute();
const router = useRouter();
const { org, orgId } = useWorkspace();
const perms = useOrgPermissions();

const orgName = computed(() => org.value?.name ?? "the organization");
const seesOrg = computed(() => perms.allowed("analytics.viewOrg"));

/** Whose analytics: O/A — the org, or ?member; members — always themselves. */
const queryMember = computed(() => {
  const raw = route.query.member;
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === "string" && value ? value : null;
});
const memberId = computed<string | null>(() => (seesOrg.value ? queryMember.value : perms.meId.value));
const isDrillDown = computed(() => seesOrg.value && !!queryMember.value);
const ready = computed(() => !!orgId.value && (seesOrg.value || !!perms.meId.value));

// --- Filters + data ---------------------------------------------------------------------------
// The years with data come from the org (calendar years in its zone); the filters start at the current year.
const { years, isoYears } = useOrgAnalyticsYears(() => orgId.value ?? "");
const {
  selectedView,
  selectedYear,
  monthRange,
  weekRange,
  dailyWeek,
  yearOptions,
  isFullYear,
  canReset,
  resetRange,
  showWholeYear,
  selection,
} = useAnalyticsSelection({ calendarYears: years, isoYears });

const analytics = useOrgAnalytics({
  orgId: () => orgId.value ?? "",
  memberId,
  selection,
  enabled: ready,
});
const { result, snapshot, isLoading, isRefetching, error, errorStatus } = analytics;

const shownSelection = computed(() => snapshot.value?.selection ?? selection.value);
const scopeLabel = computed(() => selectionShortLabel(shownSelection.value));

const memberResult = computed(() => (result.value?.kind === "member" ? result.value.dto : null));
const orgResult = computed(() => (result.value?.kind === "org" ? result.value.dto : null));

const zoneText = computed(() => result.value?.dto.timeZoneLabel || (org.value ? currentZoneName(org.value.timeZoneId) : ""));
const subtitle = computed(() => (zoneText.value ? `In ${orgName.value}'s time zone · ${zoneText.value}` : undefined));

const memberName = computed(() => memberResult.value?.displayName ?? "");
const memberStatus = computed(() => {
  const status = memberResult.value?.memberStatus;
  return status === "Left" ? "Left" : status === "Removed" ? "Removed" : "";
});

type PageState = "error" | "loading" | "empty" | "ready";
const state = computed<PageState>(() => {
  if (error.value) return "error";
  if (isLoading.value || !snapshot.value) return "loading";
  if (snapshot.value.totalHours <= 0) return "empty";
  return "ready";
});

/** ?member= names someone who was never a member of this org. */
const notFound = computed(() => isDrillDown.value && errorStatus.value === 404);

// --- KPI tiles ----------------------------------------------------------------------------------
const memberRows = computed(() => (orgResult.value ? memberTimeRows(orgResult.value) : []));

const orgTiles = computed<KpiTile[] | null>(() => {
  const dto = orgResult.value;
  if (!dto) return null;
  const withTime = memberRows.value.filter((r) => r.hours > 0);
  const former = withTime.filter((r) => r.status !== "Active").length;
  return [
    { id: "total", label: "Total time", value: formatHours(dto.totalHours), sub: scopeLabel.value, title: "Each task counted once" },
    {
      id: "assigned",
      label: "Assigned time",
      value: formatHours(dto.assignedHours),
      sub: "Counted per assignee",
      title: "Person-hours: a task with two assignees counts for both",
    },
    { id: "tasks", label: "Tasks", value: formatCount(dto.taskCount), sub: "Starting in this range" },
    {
      id: "members",
      label: "Members with time",
      value: formatCount(withTime.length),
      sub: former > 0 ? `Incl. ${pluralize(former, "former member")}` : "With assigned tasks",
    },
  ];
});

// --- Navigation -------------------------------------------------------------------------------
function allMembers(): void {
  const query = { ...route.query };
  delete query.member;
  void router.push({ query });
}

const scheduleLink = computed(() => (orgId.value ? orgPagePath(orgId.value, "schedule") : "/orgs"));
const liveMessage = computed(() => {
  switch (state.value) {
    case "loading":
      return "Loading analytics";
    case "empty":
      return "No time planned in this period";
    case "ready":
      return isRefetching.value ? "Updating analytics" : `${formatHours(snapshot.value?.totalHours ?? 0)} planned, ${scopeLabel.value}`;
    default:
      return "";
  }
});
</script>

<template>
  <div class="analytics-page">
    <UiPageHeader class="analytics-header" title="Analytics" :subtitle="subtitle">
      <template #actions>
        <!-- Phase 4: the organization's Export menu goes here. -->
        <div class="analytics-header__export" />
      </template>
      <AnalyticsFilters
        v-model:view="selectedView"
        v-model:year="selectedYear"
        v-model:month-range="monthRange"
        v-model:week-range="weekRange"
        v-model:daily-week="dailyWeek"
        :years="yearOptions"
        :can-reset="canReset"
        @reset="resetRange"
      />
    </UiPageHeader>

    <div v-if="isDrillDown" class="drill">
      <UiButton variant="ghost" size="sm" @click="allMembers">
        <template #leading><ArrowLeft :size="16" /></template>
        All members
      </UiButton>
      <h2 class="drill__title">
        <template v-if="memberName">{{ memberName }}</template>
        <template v-else>Member</template>
      </h2>
      <UiBadge v-if="memberStatus" tone="warning">{{ memberStatus }}</UiBadge>
    </div>
    <h2 v-else-if="!seesOrg" class="drill__title drill__title--solo">Your time in {{ orgName }}</h2>

    <p class="sr-only" role="status" aria-live="polite">{{ liveMessage }}</p>

    <div class="analytics-body" :aria-busy="state === 'loading' || isRefetching || undefined">
      <div v-if="state === 'error'" class="state-panel">
        <UiErrorState
          :title="notFound ? 'No analytics for this person' : 'Couldn\'t load analytics'"
          :description="notFound ? `They aren't a member of ${orgName}.` : (error ?? undefined)"
          :retrying="isLoading || isRefetching"
          :hide-retry="notFound"
          @retry="analytics.refetch()"
        >
          <template v-if="isDrillDown" #actions>
            <UiButton variant="ghost" @click="allMembers">All members</UiButton>
          </template>
        </UiErrorState>
      </div>

      <div v-else-if="state === 'empty'" class="state-panel" :class="{ 'is-refetching': isRefetching }">
        <UiEmptyState
          :icon="CalendarRange"
          title="No time planned in this period"
          :description="
            isDrillDown || !seesOrg
              ? 'No organization tasks are assigned in this range. Try a wider range.'
              : 'Try a wider range, or plan tasks in the schedule.'
          "
        >
          <template #actions>
            <UiButton v-if="!isFullYear" variant="secondary" @click="showWholeYear">Show all of {{ selectedYear }}</UiButton>
            <UiButton variant="ghost" :to="scheduleLink">Open schedule</UiButton>
          </template>
        </UiEmptyState>
      </div>

      <div v-else class="analytics-content" :class="{ 'is-refetching': isRefetching }">
        <KpiTiles
          :snapshot="snapshot"
          :scope-label="scopeLabel"
          :loading="state === 'loading'"
          :items="isDrillDown || !seesOrg ? null : orgTiles"
        />

        <div class="charts-row">
          <HoursBarChart
            :periods="snapshot?.periods ?? []"
            :view="shownSelection.view"
            :total-hours="snapshot?.totalHours ?? 0"
            :scope-label="scopeLabel"
            :sparse="snapshot?.sparse ?? false"
            :loading="state === 'loading'"
            :refetching="isRefetching"
          />
          <CategoryDonut
            :categories="snapshot?.categories ?? []"
            :total-hours="snapshot?.totalHours ?? 0"
            :scope-label="scopeLabel"
            :loading="state === 'loading'"
            :refetching="isRefetching"
            :interactive="false"
          />
        </div>

        <MemberHoursCard
          v-if="seesOrg && !isDrillDown"
          :rows="memberRows"
          :assigned-hours="orgResult?.assignedHours ?? 0"
          :scope-label="scopeLabel"
          :loading="state === 'loading'"
          :refetching="isRefetching"
        />
      </div>
    </div>
  </div>
</template>

<style scoped>
.analytics-page {
  container: analytics / inline-size;
  display: flex;
  flex-direction: column;
  gap: var(--space-6);
  width: 100%;
  max-width: var(--content-max);
  margin: 0 auto;
  padding: var(--space-6) var(--space-8) var(--space-10);
}

.analytics-header :deep(.ui-page-header__actions) {
  flex-shrink: 1;
  min-width: 0;
  max-width: 100%;
  margin-left: auto;
}
.analytics-header__export:empty {
  display: none;
}

.drill {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2) var(--space-3);
  margin-top: calc(-1 * var(--space-2));
}
.drill__title {
  min-width: 0;
  font-size: var(--fs-17);
  line-height: var(--lh-17);
  font-weight: var(--fw-semibold);
  color: var(--text-primary);
  overflow-wrap: anywhere;
}
.drill__title--solo {
  margin-top: calc(-1 * var(--space-2));
  font-size: var(--fs-15);
  line-height: var(--lh-15);
}

.analytics-body {
  min-width: 0;
}
.analytics-content {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  transition: opacity var(--dur-base) var(--ease-standard);
}
.is-refetching {
  opacity: 0.6;
}
.charts-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--space-4);
}
@container analytics (min-width: 960px) {
  .charts-row {
    grid-template-columns: minmax(0, 8fr) minmax(0, 4fr);
  }
}

.state-panel {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 320px;
  padding: var(--space-12) var(--space-6);
  border: 1px solid var(--border-default);
  border-radius: var(--radius-lg);
  background-color: var(--bg-surface);
  transition: opacity var(--dur-base) var(--ease-standard);
}

@media (max-width: 767.98px) {
  .analytics-page {
    gap: var(--space-4);
    padding: var(--space-4) var(--space-4) var(--space-8);
  }
  .state-panel {
    min-height: 260px;
    padding: var(--space-10) var(--space-4);
  }
}
@media (prefers-reduced-motion: reduce) {
  .analytics-content,
  .state-panel {
    transition: none;
  }
}
</style>
