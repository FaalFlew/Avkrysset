/**
 * useOrgAnalytics: the page asks for the SELECTION (the server resolves it in the org's zone), and
 * a slow answer never replaces a newer one — not for an older selection, not for another member
 * (one member's numbers must never show under another member's name).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, nextTick, ref } from "vue";
import { createPinia, setActivePinia } from "pinia";
import type { MemberAnalytics, OrgAnalytics } from "@/types/org";

vi.mock("@/services/orgService", () => ({
  orgService: {
    getOrganizationAnalytics: vi.fn(),
    getMemberAnalytics: vi.fn(),
    getAnalyticsYears: vi.fn(async () => [2026]),
  },
}));
vi.mock("@/services/authService", () => ({ authService: {} }));

import { orgService } from "@/services/orgService";
import { useOrgAnalytics } from "../useOrgAnalytics";
import { useAuthStore } from "@/stores/authStore";
import type { AnalyticsSelection } from "@/lib/analyticsBuckets";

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

const base = {
  organizationId: ACME,
  timeZoneId: "America/New_York",
  timeZoneLabel: "America/New_York (UTC-05:00/-04:00)",
  view: "monthly" as const,
  rangeStartUtc: "2026-01-01T05:00:00.000Z",
  rangeEndUtc: "2027-01-01T05:00:00.000Z",
  taskCount: 1,
  timePerCategory: [],
  breakdownData: [],
};
const orgData = (totalHours: number): OrgAnalytics => ({ ...base, totalHours, assignedHours: totalHours, timePerMember: [] });
const memberData = (memberId: string, totalHours: number): MemberAnalytics => ({
  ...base,
  totalHours,
  memberId,
  displayName: memberId,
  memberEmail: `${memberId}@x.test`,
  memberStatus: "Active",
});

const selection = (patch: Partial<AnalyticsSelection> = {}): AnalyticsSelection => ({
  view: "monthly",
  year: 2026,
  monthRange: { start: 0, end: 11 },
  weekRange: { start: 1, end: 53 },
  dailyWeek: 44,
  ...patch,
});

beforeEach(() => {
  memory.clear();
  vi.clearAllMocks();
  setActivePinia(createPinia());
  useAuthStore()._startSession("access-a", "refresh-a");
});

describe("useOrgAnalytics", () => {
  it("sends the selection and keeps the newest answer when an older selection answers late", async () => {
    const slow = deferred<OrgAnalytics>();
    api.getOrganizationAnalytics.mockReturnValueOnce(slow.promise).mockResolvedValueOnce(orgData(7));
    const sel = ref(selection());
    const scope = effectScope();
    const analytics = scope.run(() => useOrgAnalytics({ orgId: ACME, memberId: null, selection: sel }))!;
    await flush();

    sel.value = selection({ view: "weekly", weekRange: { start: 53, end: 53 } });
    await flush();
    expect(api.getOrganizationAnalytics).toHaveBeenLastCalledWith(ACME, sel.value);
    expect(analytics.snapshot.value?.totalHours).toBe(7);

    slow.resolve(orgData(99));
    await flush();
    expect(analytics.snapshot.value?.totalHours).toBe(7);
    expect(analytics.loadedSelection.value?.view).toBe("weekly");
    scope.stop();
  });

  it("switching member clears the previous member's numbers and ignores their late answer", async () => {
    const annLate = deferred<MemberAnalytics>();
    api.getMemberAnalytics.mockResolvedValueOnce(memberData("bob", 3)).mockReturnValueOnce(annLate.promise);
    const memberId = ref<string | null>("bob");
    const scope = effectScope();
    const analytics = scope.run(() => useOrgAnalytics({ orgId: ACME, memberId, selection: selection() }))!;
    await flush();
    expect(analytics.result.value?.kind === "member" && analytics.result.value.dto.memberId).toBe("bob");

    memberId.value = "ann";
    await flush();
    expect(analytics.result.value).toBeNull();
    expect(analytics.isLoading.value).toBe(true);

    api.getOrganizationAnalytics.mockResolvedValueOnce(orgData(12));
    memberId.value = null; // back to the whole org before Ann's answer arrives
    await flush();
    annLate.resolve(memberData("ann", 5));
    await flush();
    expect(analytics.result.value?.kind).toBe("org");
    expect(analytics.snapshot.value?.totalHours).toBe(12);
    scope.stop();
  });
});
