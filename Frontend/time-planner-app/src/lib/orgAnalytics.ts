// src/lib/orgAnalytics.ts — organization / member analytics (GET …/analytics, …/analytics/members/{id})
// mapped onto the view model the analytics charts already take (AnalyticsSnapshot).
//
// The server resolves the selection in the ORGANIZATION's zone and zero-fills every bucket. The
// client only lists the selection's bucket KEYS ("2026-03", "2026-W53", "2026-11-01" — pure
// calendar values, the same in every zone) to order the bars and label them; it never builds an
// instant range here (datetime.ts only knows the device zone, which is the wrong one).

import type { AnalyticsSnapshot, CategorySlice, PeriodBar } from "@/composables/useStats";
import { analyticsBuckets, type AnalyticsSelection } from "@/lib/analyticsBuckets";
import { compareByHoursThenName } from "@/lib/analyticsOrder";
import { fullBucketLabel, shortBucketLabel } from "@/components/analytics/format";
import type { MembershipStatus, OrgAnalytics, OrgBreakdownPoint, OrgTimePerCategory, OrgTimePerMember } from "@/types/org";

/** The fields org and member analytics share. */
export type OrgAnalyticsData = {
  totalHours: number;
  taskCount: number;
  timePerCategory: OrgTimePerCategory[];
  breakdownData: OrgBreakdownPoint[];
};

const share = (hours: number, total: number) => (total > 0 ? hours / total : 0);

/**
 * The analytics snapshot of an org (or member) response for the selection it was fetched for:
 * one period per bucket of the selection, in order, with the server's value for that key (0 when
 * the server sent none). If the server sent a key the selection doesn't have (another view, an
 * older backend), its own list is shown as is (`sparse`).
 */
export function orgSnapshot(dto: OrgAnalyticsData, sel: AnalyticsSelection): AnalyticsSnapshot {
  const totalHours = Number.isFinite(dto.totalHours) ? dto.totalHours : 0;

  // The API names only the dominant category's color per period; name it when unambiguous
  // (several creators' "Other" categories share a color and a name: still "Other").
  const topCategoryByColor = (color: string | undefined): string | null => {
    if (!color) return null;
    const names = new Set(
      dto.timePerCategory.filter((c) => c.categoryColor.toLowerCase() === color.toLowerCase()).map((c) => c.categoryName)
    );
    return names.size === 1 ? [...names][0]! : null;
  };

  const buckets = analyticsBuckets(sel);
  const bucketKeys = new Set(buckets.map((b) => b.key));
  const byKey = new Map(dto.breakdownData.map((point) => [point.key, point]));
  const dense = dto.breakdownData.every((point) => bucketKeys.has(point.key));

  const bar = (key: string, point: OrgBreakdownPoint | undefined): PeriodBar => {
    const hours = point?.value ?? 0;
    return {
      key,
      label: shortBucketLabel(sel.view, key),
      fullLabel: fullBucketLabel(sel.view, key),
      hours,
      categories: null,
      topCategory: hours > 0 ? topCategoryByColor(point?.dominantCategoryColor) : null,
    };
  };

  const periods: PeriodBar[] = dense
    ? buckets.map((bucket) => bar(bucket.key, byKey.get(bucket.key)))
    : dto.breakdownData.map((point) => bar(point.key || point.label, point));

  const categories: CategorySlice[] = dto.timePerCategory
    .map((c) => ({
      id: c.categoryId,
      name: c.categoryName || "Unknown category",
      color: c.categoryColor || null,
      hours: c.totalHours,
      share: share(c.totalHours, totalHours),
    }))
    .sort(compareByHoursThenName);

  return {
    selection: sel,
    periods,
    sparse: !dense,
    categories,
    // Org tasks carry no templates.
    templates: [],
    untemplatedHours: 0,
    totalHours,
    taskCount: Number.isFinite(dto.taskCount) ? dto.taskCount : null,
    activeDays: null,
  };
}

/** A row of "Time per member". */
export interface MemberTimeRow {
  memberId: string;
  name: string;
  email: string;
  status: MembershipStatus;
  hours: number;
  /** 0–1 share of the person-hours (assignedHours). */
  share: number;
}

/** Time per member in the server's order (hours desc, name, id), with each member's share of the person-hours. */
export function memberTimeRows(dto: Pick<OrgAnalytics, "timePerMember" | "assignedHours">): MemberTimeRow[] {
  const total =
    Number.isFinite(dto.assignedHours) && dto.assignedHours > 0
      ? dto.assignedHours
      : dto.timePerMember.reduce((sum, m) => sum + m.totalHours, 0);
  return dto.timePerMember.map((m: OrgTimePerMember) => ({
    memberId: m.memberId,
    name: m.displayName || m.memberEmail,
    email: m.memberEmail,
    status: m.memberStatus,
    hours: m.totalHours,
    share: share(m.totalHours, total),
  }));
}
