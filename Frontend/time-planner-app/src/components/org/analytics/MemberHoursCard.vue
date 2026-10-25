<script setup lang="ts">
/**
 * MemberHoursCard — "Time per member": one horizontal bar per member (person-hours: a task with
 * two assignees counts for both), longest first, with the share of all assigned time. Each row
 * opens that member's analytics (`?member=<id>`). Former members stay, marked. The "View data"
 * table has every value.
 * Props:
 *   rows: MemberTimeRow[] — server order (hours desc, name, id)
 *   assignedHours: number
 *   scopeLabel: string
 *   loading?: boolean
 *   refetching?: boolean
 */
import { computed, ref } from "vue";
import { ChevronRight, Users } from "lucide-vue-next";
import { RouterLink, useRoute } from "vue-router";
import { UiBadge, UiCard, UiEmptyState, UiSkeleton, UiSpinner } from "@/components/ui";
import ChartDataTable from "@/components/analytics/ChartDataTable.vue";
import type { DataTableRow } from "@/components/analytics/types";
import { formatHours, formatPercent, pluralize } from "@/lib/format";
import type { MemberTimeRow } from "@/lib/orgAnalytics";

const props = withDefaults(
  defineProps<{
    rows: MemberTimeRow[];
    assignedHours: number;
    scopeLabel: string;
    loading?: boolean;
    refetching?: boolean;
  }>(),
  { loading: false, refetching: false }
);

const PREVIEW = 8;
const route = useRoute();
const showAll = ref(false);

const withTime = computed(() => props.rows.filter((r) => r.hours > 0));
const visible = computed(() => (showAll.value ? withTime.value : withTime.value.slice(0, PREVIEW)));
const hiddenCount = computed(() => Math.max(0, withTime.value.length - PREVIEW));

const statusText = (row: MemberTimeRow) => (row.status === "Left" ? "Left" : row.status === "Removed" ? "Removed" : "");
const meterWidth = (share: number) => `${Math.max(0, Math.min(1, share)) * 100}%`;
const linkTo = (row: MemberTimeRow) => ({ query: { ...route.query, member: row.memberId } });

const tableColumns = [
  { key: "name", label: "Member" },
  { key: "status", label: "Status" },
  { key: "hours", label: "Hours", align: "end" as const },
  { key: "share", label: "Share", align: "end" as const },
];
const tableRows = computed<DataTableRow[]>(() =>
  withTime.value.map((row) => ({
    id: row.memberId,
    cells: {
      name: row.name,
      status: statusText(row) || "Active",
      hours: formatHours(row.hours),
      share: formatPercent(row.share),
    },
  }))
);
const tableFooter = computed(() => ({
  name: "Total (person-hours)",
  status: "",
  hours: formatHours(props.assignedHours),
  share: formatPercent(props.assignedHours > 0 ? 1 : 0),
}));
</script>

<template>
  <UiCard title="Time per member" caption="Person-hours: a task with two assignees counts for both." class="members-card">
    <template #actions>
      <UiSpinner v-if="refetching" :size="14" />
    </template>

    <div v-if="loading" class="bars" aria-hidden="true">
      <div v-for="i in 4" :key="i" class="bar bar--skeleton">
        <UiSkeleton :width="`${50 - i * 8}%`" :height="14" />
        <UiSkeleton :width="`${90 - i * 18}%`" :height="8" radius="9999px" />
      </div>
    </div>

    <UiEmptyState
      v-else-if="withTime.length === 0"
      size="sm"
      :heading-level="3"
      :icon="Users"
      title="No assigned time in this period."
    />

    <template v-else>
      <ol class="bars" role="list" :aria-label="`Time per member, ${scopeLabel}`">
        <li v-for="row in visible" :key="row.memberId">
          <RouterLink
            :to="linkTo(row)"
            class="bar"
            :aria-label="`${row.name}${statusText(row) ? ` (${statusText(row).toLowerCase()})` : ''}, ${formatHours(row.hours)}, ${formatPercent(row.share)}. Open their analytics`"
          >
            <span class="bar__head">
              <span class="bar__name" :title="row.name">{{ row.name }}</span>
              <UiBadge v-if="statusText(row)" tone="warning" class="bar__badge">{{ statusText(row) }}</UiBadge>
              <span class="bar__hours">{{ formatHours(row.hours) }}</span>
              <span class="bar__share">{{ formatPercent(row.share) }}</span>
              <ChevronRight :size="14" class="bar__chevron" aria-hidden="true" />
            </span>
            <span class="bar__track" aria-hidden="true">
              <span class="bar__fill" :style="{ width: meterWidth(row.share) }"></span>
            </span>
          </RouterLink>
        </li>
      </ol>
      <button
        v-if="hiddenCount > 0"
        type="button"
        class="bars__toggle"
        :aria-expanded="showAll"
        @click="showAll = !showAll"
      >
        {{ showAll ? "Show fewer" : `Show all (${pluralize(withTime.length, "member")})` }}
      </button>
    </template>

    <ChartDataTable
      v-if="!loading && withTime.length > 0"
      :caption="`Time per member, ${scopeLabel}`"
      :columns="tableColumns"
      :rows="tableRows"
      :footer="tableFooter"
    />
  </UiCard>
</template>

<style scoped>
.members-card {
  min-width: 0;
}

.bars {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}

.bar {
  display: flex;
  flex-direction: column;
  gap: var(--space-1-5);
  min-height: 44px;
  margin: 0 calc(-1 * var(--space-2));
  padding: var(--space-2);
  border-radius: var(--radius-md);
  color: inherit;
  text-decoration: none;
  transition: background-color var(--dur-fast) var(--ease-standard);
}
a.bar:hover {
  background-color: var(--bg-subtle);
}
a.bar:focus-visible {
  outline: 2px solid var(--focus-ring);
  outline-offset: -2px;
}
.bar--skeleton {
  margin: 0;
}

.bar__head {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-width: 0;
  font-size: var(--fs-13);
  line-height: var(--lh-13);
}
.bar__name {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  color: var(--text-primary);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.bar__badge {
  flex-shrink: 0;
}
.bar__hours {
  flex-shrink: 0;
  font-variant-numeric: tabular-nums;
  font-weight: var(--fw-medium);
  color: var(--text-primary);
}
.bar__share {
  flex-shrink: 0;
  width: 3.5em;
  text-align: end;
  font-variant-numeric: tabular-nums;
  color: var(--text-tertiary);
}
.bar__chevron {
  flex-shrink: 0;
  color: var(--text-tertiary);
}

.bar__track {
  position: relative;
  display: block;
  height: 8px;
  border-radius: var(--radius-full);
  background-color: var(--bg-inset);
  overflow: hidden;
}
.bar__fill {
  position: absolute;
  inset: 0 auto 0 0;
  border-radius: var(--radius-full);
  background-color: var(--chart-bar);
}
a.bar:hover .bar__fill {
  background-color: var(--chart-bar-hover);
}

.bars__toggle {
  align-self: flex-start;
  min-height: var(--control-h-sm);
  margin-top: var(--space-2);
  padding: 0 var(--space-2);
  border: 0;
  border-radius: var(--radius-md);
  background: none;
  font: inherit;
  font-size: var(--fs-13);
  line-height: var(--lh-13);
  font-weight: var(--fw-medium);
  color: var(--accent-text);
  cursor: pointer;
}
.bars__toggle:hover {
  background-color: var(--accent-subtle);
}
</style>
