/**
 * orgSnapshot: the org/member analytics response is placed on the selection's bucket keys exactly
 * as the server sent them (bucketed in the ORGANIZATION's zone) — W53 lands on the 53rd bar, a DST
 * week keeps its 7 days, a missing key is 0 — and the client never computes an instant range for
 * it (datetime.ts only knows the device zone; every range helper throws here). Runs in all 13
 * zone projects, so a device zone can't shift a bucket.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/datetime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/datetime")>();
  const forbidden = (name: string) => () => {
    throw new Error(`orgSnapshot must not compute ranges (${name})`);
  };
  return {
    ...actual,
    isoWeeksRange: forbidden("isoWeeksRange"),
    monthsRange: forbidden("monthsRange"),
    weekRange: forbidden("weekRange"),
    dayRange: forbidden("dayRange"),
    yearRange: forbidden("yearRange"),
    startOfDayInstant: forbidden("startOfDayInstant"),
  };
});

import { memberTimeRows, orgSnapshot, type OrgAnalyticsData } from "../orgAnalytics";
import type { AnalyticsSelection } from "../analyticsBuckets";
import type { OrgBreakdownPoint } from "@/types/org";
import { TEST_ZONE, assertZoneApplied } from "./tz";

const DESIGN = { categoryId: "c1", categoryName: "Design", categoryColor: "#2F7FE0", totalHours: 6 };
const OPS = { categoryId: "c2", categoryName: "Ops", categoryColor: "#E0702F", totalHours: 2 };

function sel(partial: Partial<AnalyticsSelection>): AnalyticsSelection {
  return {
    view: "weekly",
    year: 2026,
    monthRange: { start: 0, end: 11 },
    weekRange: { start: 1, end: 53 },
    dailyWeek: 1,
    ...partial,
  };
}

const point = (key: string, value: number, color = "#2F7FE0"): OrgBreakdownPoint => ({
  key,
  label: key,
  value,
  dominantCategoryColor: color,
});

function dto(breakdownData: OrgBreakdownPoint[], totalHours = 8): OrgAnalyticsData {
  return { totalHours, taskCount: 3, timePerCategory: [DESIGN, OPS], breakdownData };
}

describe(`orgSnapshot (${TEST_ZONE})`, () => {
  it("runs in the zone configured for this project", () => {
    assertZoneApplied();
  });

  it("2026-W53: one bar per ISO week of 2026, the server's W53 value on the last one, missing weeks 0", () => {
    const snapshot = orgSnapshot(dto([point("2026-W01", 2), point("2026-W53", 6)]), sel({ view: "weekly" }));
    expect(snapshot.sparse).toBe(false);
    expect(snapshot.periods).toHaveLength(53);
    expect(snapshot.periods[0]).toMatchObject({ key: "2026-W01", label: "W1", hours: 2 });
    expect(snapshot.periods[52]).toMatchObject({ key: "2026-W53", label: "W53", hours: 6, topCategory: "Design" });
    expect(snapshot.periods.slice(1, 52).every((p) => p.hours === 0 && p.topCategory === null)).toBe(true);
    expect(snapshot.totalHours).toBe(8);
    expect(snapshot.taskCount).toBe(3);
  });

  it("a DST week (Day view, 2026-W44 = Oct 26 – Nov 1): the org-zone days by key, in calendar order", () => {
    // Server order is not trusted: the bars follow the selection's keys.
    const days = ["2026-11-01", "2026-10-26", "2026-10-27", "2026-10-28", "2026-10-29", "2026-10-30", "2026-10-31"];
    const snapshot = orgSnapshot(
      dto(days.map((key, i) => point(key, key === "2026-11-01" ? 1.5 : i === 1 ? 2 : 0))),
      sel({ view: "daily", dailyWeek: 44 })
    );
    expect(snapshot.periods.map((p) => p.key)).toEqual([
      "2026-10-26", "2026-10-27", "2026-10-28", "2026-10-29", "2026-10-30", "2026-10-31", "2026-11-01",
    ]);
    expect(snapshot.periods.map((p) => p.hours)).toEqual([2, 0, 0, 0, 0, 0, 1.5]);
  });

  it("the Day view of 2026-W53 spans New Year (Dec 28 – Jan 3) without a range", () => {
    const snapshot = orgSnapshot(dto([point("2027-01-01", 3)], 3), sel({ view: "daily", dailyWeek: 53 }));
    expect(snapshot.periods.map((p) => p.key)).toEqual([
      "2026-12-28", "2026-12-29", "2026-12-30", "2026-12-31", "2027-01-01", "2027-01-02", "2027-01-03",
    ]);
    expect(snapshot.periods[4]!.hours).toBe(3);
  });

  it("an all-zero range keeps every bucket (the server zero-fills; so does the client)", () => {
    const snapshot = orgSnapshot(dto([], 0), sel({ view: "monthly", monthRange: { start: 2, end: 4 } }));
    expect(snapshot.periods.map((p) => [p.key, p.hours])).toEqual([
      ["2026-03", 0],
      ["2026-04", 0],
      ["2026-05", 0],
    ]);
    expect(snapshot.categories.every((c) => c.share === 0)).toBe(true);
  });

  it("a key outside the selection shows the server's own list (sparse) instead of dropping hours", () => {
    const snapshot = orgSnapshot(dto([point("2026-W10", 4), point("2026-W30", 4)]), sel({ weekRange: { start: 1, end: 20 } }));
    expect(snapshot.sparse).toBe(true);
    expect(snapshot.periods.map((p) => [p.key, p.hours])).toEqual([
      ["2026-W10", 4],
      ["2026-W30", 4],
    ]);
  });

  it("category shares are of the task-hours total; the top category per period only when its colour is unambiguous", () => {
    const sameColor = { ...OPS, categoryColor: DESIGN.categoryColor };
    const snapshot = orgSnapshot(
      { totalHours: 8, taskCount: 2, timePerCategory: [DESIGN, sameColor], breakdownData: [point("2026-03", 8)] },
      sel({ view: "monthly" })
    );
    expect(snapshot.categories.map((c) => [c.name, c.share])).toEqual([
      ["Design", 0.75],
      ["Ops", 0.25],
    ]);
    expect(snapshot.periods[2]!.topCategory).toBeNull();

    // Two creators' default "Other" categories: same colour, same name — still named.
    const twoOthers = orgSnapshot(
      { totalHours: 8, taskCount: 2, timePerCategory: [DESIGN, { ...DESIGN, categoryId: "other-2" }], breakdownData: [point("2026-03", 8)] },
      sel({ view: "monthly" })
    );
    expect(twoOthers.periods[2]!.topCategory).toBe("Design");
  });
});

describe("memberTimeRows", () => {
  it("shares are of the person-hours: a 2 h task with two assignees is 50% each, not 100%", () => {
    const rows = memberTimeRows({
      assignedHours: 4,
      timePerMember: [
        { memberId: "a", displayName: "Ann", memberEmail: "ann@x.test", memberStatus: "Active", totalHours: 2 },
        { memberId: "b", displayName: "", memberEmail: "bob@x.test", memberStatus: "Removed", totalHours: 2 },
      ],
    });
    expect(rows.map((r) => [r.name, r.share, r.status])).toEqual([
      ["Ann", 0.5, "Active"],
      ["bob@x.test", 0.5, "Removed"],
    ]);
  });
});
