/**
 * The org activity feed: pages are fetched with `before` = the previous page's `nextBefore`,
 * merged without duplicates (an item repeated at a page boundary shows once) in server order, and
 * a stale answer (a refresh overtook "Load more", or the org changed) never lands on screen. Days
 * are the VIEWER's calendar days, also across a DST change (runs in all 13 zone projects: a
 * UTC-based grouping would split or merge days in most of them).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, nextTick, ref } from "vue";
import { createPinia, setActivePinia } from "pinia";
import type { ActivityItem, ActivityPage } from "@/types/org";

vi.mock("@/services/orgService", () => ({ orgService: { getActivity: vi.fn() } }));
vi.mock("@/services/authService", () => ({ authService: {} }));

import { orgService } from "@/services/orgService";
import { useOrgActivity } from "../useOrgActivity";
import { useAuthStore } from "@/stores/authStore";
import { groupActivityByDay, mergeActivity } from "@/lib/orgActivity";
import { addMinutes, combineDateAndTime, formatDate, type UtcIsoString } from "@/lib/datetime";
import { TEST_ZONE, assertZoneApplied } from "@/lib/__tests__/tz";

const memory = new Map<string, string>();
Object.assign(globalThis, {
  localStorage: {
    getItem: (key: string) => memory.get(key) ?? null,
    setItem: (key: string, value: string) => void memory.set(key, String(value)),
    removeItem: (key: string) => void memory.delete(key),
    clear: () => memory.clear(),
  },
});
(globalThis as { window?: unknown }).window ??= globalThis;

const api = vi.mocked(orgService);
const ACME = "9f0c2b4e-1d2a-4c3b-8e7f-0a1b2c3d4e5f";
const BETA = "1b2c3d4e-5f60-4718-8293-a4b5c6d7e8f9";

const flush = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve();
  await nextTick();
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function item(id: string, timestamp: UtcIsoString): ActivityItem {
  return {
    id,
    timestamp,
    actorUserId: "u1",
    actorDisplayName: "Kari",
    actorUserEmail: "kari@x.test",
    actionType: "Created",
    entityType: "Task",
    entityId: id,
    description: `Kari created task '${id}'.`,
  };
}

const T0 = "2026-10-20T12:00:00.000Z";
/** n items, one minute apart, newest first: id `${prefix}${n-1}` … `${prefix}0`. */
const minutes = (prefix: string, count: number, from: UtcIsoString): ActivityItem[] =>
  Array.from({ length: count }, (_, i) => item(`${prefix}${count - 1 - i}`, addMinutes(from, -(i + 1))));

beforeEach(() => {
  memory.clear();
  vi.clearAllMocks();
  setActivePinia(createPinia());
  useAuthStore()._startSession("access-a", "refresh-a");
});

describe(`activity feed (${TEST_ZONE})`, () => {
  it("runs in the zone configured for this project", () => {
    assertZoneApplied();
  });

  it("pages with `before`, shows a boundary item once, keeps server order, ends at nextBefore = null", async () => {
    const first = minutes("a", 50, T0);
    const boundary = first[first.length - 1]!;
    const older = [boundary, ...minutes("b", 10, boundary.timestamp)];
    api.getActivity
      .mockResolvedValueOnce({ items: first, nextBefore: boundary.timestamp } satisfies ActivityPage)
      .mockResolvedValueOnce({ items: older, nextBefore: null } satisfies ActivityPage);

    const scope = effectScope();
    const feed = scope.run(() => useOrgActivity(ACME))!;
    await flush();
    expect(feed.items.value).toHaveLength(50);
    expect(feed.hasMore.value).toBe(true);

    await feed.loadMore();
    expect(api.getActivity).toHaveBeenLastCalledWith(ACME, { before: boundary.timestamp, limit: 50 });
    const ids = feed.items.value.map((i) => i.id);
    expect(ids).toHaveLength(60);
    expect(new Set(ids).size).toBe(60);
    const stamps = feed.items.value.map((i) => i.timestamp);
    expect([...stamps].sort().reverse()).toEqual(stamps);
    expect(feed.reachedEnd.value).toBe(true);

    await feed.loadMore(); // at the end: no request
    expect(api.getActivity).toHaveBeenCalledTimes(2);
    scope.stop();
  });

  it("a refresh that overtakes Load more wins; another org's late page is dropped", async () => {
    const first = minutes("a", 3, T0);
    const late = deferred<ActivityPage>();
    api.getActivity
      .mockResolvedValueOnce({ items: first, nextBefore: first[2]!.timestamp })
      .mockReturnValueOnce(late.promise)
      .mockResolvedValueOnce({ items: [item("fresh", T0), ...first], nextBefore: null });

    const orgId = ref(ACME);
    const scope = effectScope();
    const feed = scope.run(() => useOrgActivity(orgId))!;
    await flush();

    const more = feed.loadMore();
    await feed.refresh();
    late.resolve({ items: minutes("old", 5, first[2]!.timestamp), nextBefore: null });
    await more;
    expect(feed.items.value.map((i) => i.id)).toEqual(["fresh", "a2", "a1", "a0"]);

    // Switch org while its first page is still on its way, then the old org's answer arrives.
    const acmeLate = deferred<ActivityPage>();
    api.getActivity.mockReturnValueOnce(acmeLate.promise).mockResolvedValueOnce({ items: [item("beta", T0)], nextBefore: null });
    void feed.refresh();
    orgId.value = BETA;
    await flush();
    acmeLate.resolve({ items: [item("acme", T0)], nextBefore: null });
    await flush();
    expect(feed.items.value.map((i) => i.id)).toEqual(["beta"]);
    scope.stop();
  });

  it("groups by the viewer's calendar day across a DST change (Oslo Oct 25, New York Nov 1)", () => {
    const at = (day: string, time: string) => combineDateAndTime(day, time);
    const items = mergeActivity([], [
      item("oct24-late", at("2026-10-24", "23:59")),
      item("oct25-midnight", at("2026-10-25", "00:00")),
      item("oct25-dst", at("2026-10-25", "02:30")),
      item("oct25-late", at("2026-10-25", "23:59")),
      item("nov01-dst", at("2026-11-01", "01:30")),
      item("nov01-late", at("2026-11-01", "23:30")),
      item("nov02", at("2026-11-02", "00:00")),
    ]);
    const days = groupActivityByDay(items, "2026-11-02");
    expect(days.map((d) => [d.key, d.items.map((i) => i.id)])).toEqual([
      ["2026-11-02", ["nov02"]],
      ["2026-11-01", ["nov01-late", "nov01-dst"]],
      ["2026-10-25", ["oct25-late", "oct25-dst", "oct25-midnight"]],
      ["2026-10-24", ["oct24-late"]],
    ]);
    expect(days.map((d) => d.label)).toEqual([
      "Today",
      "Yesterday",
      formatDate("2026-10-25", "weekday"),
      formatDate("2026-10-24", "weekday"),
    ]);
  });
});
