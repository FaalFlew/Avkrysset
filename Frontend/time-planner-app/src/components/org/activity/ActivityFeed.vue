<script setup lang="ts">
/**
 * ActivityFeed — the organization's activity, grouped by day of the viewer's calendar
 * (Today / Yesterday / date). Each item: an icon for its kind, the server's description, and the
 * time relative to now ("3 hours ago") with the exact date and time on hover (and for screen
 * readers).
 * Props:
 *   items: ActivityItem[] — newest first (server order)
 */
import { computed, type Component } from "vue";
import {
  Building2,
  CalendarPlus,
  FileDown,
  LogOut,
  PencilLine,
  SquarePlus,
  UserMinus,
  UserPlus,
} from "lucide-vue-next";
import { useNow, useToday } from "@/composables/useClock";
import { groupActivityByDay } from "@/lib/orgActivity";
import { formatDateTime, formatRelativeToNow } from "@/lib/datetime";
import type { ActivityItem } from "@/types/org";

const props = defineProps<{ items: ActivityItem[] }>();

const today = useToday();
const now = useNow();

const days = computed(() => groupActivityByDay(props.items, today.value));

function iconOf(item: ActivityItem): Component {
  switch (item.entityType) {
    case "Organization":
      return Building2;
    case "Task":
      return item.actionType === "Updated" ? PencilLine : CalendarPlus;
    case "Issue":
      return SquarePlus;
    case "Member":
      return item.actionType === "Joined" ? UserPlus : item.actionType === "Left" ? LogOut : UserMinus;
    case "Report":
      return FileDown;
    default:
      return PencilLine;
  }
}

const toneOf = (item: ActivityItem) =>
  item.entityType === "Member" && item.actionType !== "Joined" ? "muted" : item.entityType === "Member" ? "success" : "accent";

const relative = (item: ActivityItem) => formatRelativeToNow(item.timestamp, now.value);
</script>

<template>
  <div class="feed">
    <section v-for="day in days" :key="day.key" class="feed__day" :aria-labelledby="`day-${day.key}`">
      <h2 :id="`day-${day.key}`" class="feed__day-title">{{ day.label }}</h2>
      <ol role="list" class="feed__list">
        <li v-for="item in day.items" :key="item.id" class="entry">
          <span class="entry__icon" :class="`entry__icon--${toneOf(item)}`" aria-hidden="true">
            <component :is="iconOf(item)" :size="16" />
          </span>
          <p class="entry__text">{{ item.description }}</p>
          <time class="entry__time" :datetime="item.timestamp" :title="formatDateTime(item.timestamp)">
            <span aria-hidden="true">{{ relative(item) }}</span>
            <span class="sr-only">{{ formatDateTime(item.timestamp) }}</span>
          </time>
        </li>
      </ol>
    </section>
  </div>
</template>

<style scoped>
.feed {
  display: flex;
  flex-direction: column;
  gap: var(--space-5);
}
.feed__day {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.feed__day-title {
  font-size: var(--fs-11);
  line-height: var(--lh-11);
  font-weight: var(--fw-medium);
  letter-spacing: var(--tracking-caps);
  text-transform: uppercase;
  color: var(--text-tertiary);
}
.feed__list {
  display: flex;
  flex-direction: column;
  border: 1px solid var(--border-default);
  border-radius: var(--radius-lg);
  background-color: var(--bg-surface);
}

.entry {
  display: grid;
  grid-template-columns: 32px minmax(0, 1fr) auto;
  align-items: center;
  column-gap: var(--space-3);
  min-height: 52px;
  padding: var(--space-2-5) var(--space-4);
  border-top: 1px solid var(--border-subtle);
}
.entry:first-child {
  border-top: none;
}
.entry__icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border-radius: var(--radius-full);
}
.entry__icon--accent {
  background-color: var(--accent-subtle);
  color: var(--accent-text);
}
.entry__icon--success {
  background-color: var(--success-subtle);
  color: var(--success-text);
}
.entry__icon--muted {
  background-color: var(--bg-subtle);
  color: var(--text-secondary);
}
.entry__text {
  min-width: 0;
  font-size: var(--fs-14);
  line-height: var(--lh-14);
  color: var(--text-primary);
  overflow-wrap: anywhere;
}
.entry__time {
  flex-shrink: 0;
  font-size: var(--fs-12);
  line-height: var(--lh-12);
  color: var(--text-tertiary);
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}

@media (max-width: 559.98px) {
  .entry {
    grid-template-columns: 32px minmax(0, 1fr);
    grid-template-areas:
      "icon text"
      "icon time";
    align-items: start;
    row-gap: var(--space-0-5);
    padding: var(--space-3);
  }
  .entry__icon {
    grid-area: icon;
  }
  .entry__text {
    grid-area: text;
  }
  .entry__time {
    grid-area: time;
  }
}
</style>
