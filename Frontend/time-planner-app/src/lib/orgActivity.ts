// src/lib/orgActivity.ts — pure helpers of the organization's activity feed: merging pages
// (de-duplicated by the items' stable ids, newest first like the server) and grouping by calendar
// day in the VIEWER's zone (the feed is about when things happened for the person reading it).

import { addDays, compareInstants, dateKeyParts, formatDate, toDateKey, type DateKey } from "@/lib/datetime";
import { ordinalCompare } from "@/lib/analyticsOrder";
import type { ActivityItem } from "@/types/org";

/** Server order: timestamp descending, then id (ordinal). */
export function compareActivity(a: ActivityItem, b: ActivityItem): number {
  return compareInstants(b.timestamp, a.timestamp) || ordinalCompare(a.id, b.id);
}

/**
 * Add a page to the feed: an id that is already there is replaced by the newer copy (a refresh or
 * an overlapping page never shows an item twice), and the result is in server order.
 */
export function mergeActivity(current: readonly ActivityItem[], incoming: readonly ActivityItem[]): ActivityItem[] {
  const byId = new Map<string, ActivityItem>();
  for (const item of current) byId.set(item.id, item);
  for (const item of incoming) byId.set(item.id, item);
  return [...byId.values()].sort(compareActivity);
}

export interface ActivityDay {
  /** Calendar date in the viewer's zone. */
  key: DateKey;
  /** "Today", "Yesterday", "Friday, October 23" (this year) or "Friday, October 24, 2025". */
  label: string;
  items: ActivityItem[];
}

/** Heading of a day of the feed. */
export function activityDayLabel(key: DateKey, today: DateKey): string {
  if (key === today) return "Today";
  if (key === addDays(today, -1)) return "Yesterday";
  return dateKeyParts(key).year === dateKeyParts(today).year ? formatDate(key, "weekday") : formatDate(key, "full");
}

/** The feed (in server order) split into days of the viewer's calendar, newest day first. */
export function groupActivityByDay(items: readonly ActivityItem[], today: DateKey): ActivityDay[] {
  const days: ActivityDay[] = [];
  for (const item of items) {
    const key = toDateKey(item.timestamp);
    const last = days[days.length - 1];
    if (last && last.key === key) last.items.push(item);
    else days.push({ key, label: activityDayLabel(key, today), items: [item] });
  }
  return days;
}
