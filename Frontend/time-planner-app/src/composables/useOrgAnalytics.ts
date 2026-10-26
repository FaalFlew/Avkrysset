// src/composables/useOrgAnalytics.ts — data for the organization's analytics page.
//
// Sends the SELECTION (view/year/from/to) and lets the server resolve it in the organization's
// zone (never a range computed with datetime.ts, which only knows the device zone). Fetches the
// whole org (`memberId` null; Owner/Admin) or one member (O/A: anyone; members: themselves).
//
// Race guards: a request number, the target (org + member) and the session epoch — an answer for
// an older selection, another org/member or a previous session is dropped. While a new selection
// loads, the previous data stays on screen (`isRefetching`); switching to another member clears it
// so one member's numbers never show under another's name.

import { computed, ref, shallowRef, toValue, watch, type MaybeRefOrGetter } from "vue";
import { sessionBound, useAuthStore } from "@/stores/authStore";
import { orgService } from "@/services/orgService";
import { apiErrorMessage, httpStatus, isSessionChangedError } from "@/lib/apiErrors";
import { isoWeekYearsOfCalendarYears, type AnalyticsSelection } from "@/lib/analyticsBuckets";
import { dateKeyParts, todayKey } from "@/lib/datetime";
import { orgSnapshot } from "@/lib/orgAnalytics";
import type { MemberAnalytics, OrgAnalytics } from "@/types/org";

export const ANALYTICS_LOAD_ERROR = "Couldn't load analytics.";

export type OrgAnalyticsResult = { kind: "org"; dto: OrgAnalytics } | { kind: "member"; dto: MemberAnalytics };

export interface OrgAnalyticsOptions {
  orgId: MaybeRefOrGetter<string>;
  /** null: the whole organization; otherwise that member's analytics. */
  memberId: MaybeRefOrGetter<string | null>;
  selection: MaybeRefOrGetter<AnalyticsSelection>;
  /** Hold requests until this is true (e.g. my user id is known). Default true. */
  enabled?: MaybeRefOrGetter<boolean>;
}

const targetKey = (orgId: string, memberId: string | null) => `${orgId.toLowerCase()}|${memberId?.toLowerCase() ?? ""}`;

/**
 * Calendar years with org tasks, in the ORG's zone (members: their own), newest first, for the
 * year picker (+ the ISO week-years they can contain). Starts with the device's current year.
 */
export function useOrgAnalyticsYears(orgIdSource: MaybeRefOrGetter<string>) {
  const years = ref<number[]>([dateKeyParts(todayKey()).year]);
  const isoYears = computed(() => isoWeekYearsOfCalendarYears(years.value));
  let request = 0;

  async function load(orgId: string): Promise<void> {
    const mine = ++request;
    try {
      const list = await sessionBound(() => orgService.getAnalyticsYears(orgId));
      if (mine !== request) return;
      years.value = list.length > 0 ? list : [dateKeyParts(todayKey()).year];
    } catch (e) {
      if (mine !== request || isSessionChangedError(e)) return;
      console.error("Failed to fetch organization analytics years:", e);
    }
  }

  watch(
    () => toValue(orgIdSource),
    (orgId) => {
      if (orgId) void load(orgId);
    },
    { immediate: true }
  );

  return { years, isoYears };
}

export function useOrgAnalytics(options: OrgAnalyticsOptions) {
  const auth = useAuthStore();

  const result = shallowRef<OrgAnalyticsResult | null>(null);
  /** The selection and target the data on screen was fetched for. */
  const loadedSelection = shallowRef<AnalyticsSelection | null>(null);
  const loadedTarget = ref<string | null>(null);
  const pending = ref(0);
  const error = ref<string | null>(null);
  /** HTTP status of the last failure (404: never a member of this org; 403: not allowed). */
  const errorStatus = ref<number | null>(null);
  let latestRequest = 0;

  async function load(): Promise<void> {
    if (!(toValue(options.enabled) ?? true)) return;
    const orgId = toValue(options.orgId);
    if (!orgId) return;
    const memberId = toValue(options.memberId);
    const selection = toValue(options.selection);
    const target = targetKey(orgId, memberId);
    const epoch = auth.sessionEpoch;
    const request = ++latestRequest;

    // Another org or member: what is on screen belongs to someone else.
    if (loadedTarget.value !== target) {
      result.value = null;
      loadedSelection.value = null;
      loadedTarget.value = target;
      error.value = null;
      errorStatus.value = null;
    }

    pending.value += 1;
    try {
      const next: OrgAnalyticsResult = memberId
        ? { kind: "member", dto: await sessionBound(() => orgService.getMemberAnalytics(orgId, memberId, selection)) }
        : { kind: "org", dto: await sessionBound(() => orgService.getOrganizationAnalytics(orgId, selection)) };
      if (request !== latestRequest || auth.sessionEpoch !== epoch || loadedTarget.value !== target) return;
      result.value = next;
      loadedSelection.value = selection;
      error.value = null;
      errorStatus.value = null;
    } catch (e) {
      if (request !== latestRequest || isSessionChangedError(e) || loadedTarget.value !== target) return;
      console.error("Failed to fetch organization analytics:", e);
      error.value = apiErrorMessage(e, ANALYTICS_LOAD_ERROR);
      errorStatus.value = httpStatus(e);
    } finally {
      pending.value -= 1;
    }
  }

  watch(
    () => [toValue(options.orgId), toValue(options.memberId), toValue(options.selection), toValue(options.enabled) ?? true] as const,
    () => void load(),
    { immediate: true, deep: true }
  );
  const snapshot = computed(() =>
    result.value && loadedSelection.value ? orgSnapshot(result.value.dto, loadedSelection.value) : null
  );

  return {
    /** The response on screen (org or member), or null before the first load of this target. */
    result,
    snapshot,
    /** The selection of the data on screen (lags the filters while refetching). */
    loadedSelection,
    /** First load of this target in progress (nothing to show yet). */
    isLoading: computed(() => pending.value > 0 && !result.value),
    /** A refetch is running while previous data is on screen. */
    isRefetching: computed(() => pending.value > 0 && !!result.value),
    error,
    errorStatus,
    refetch: load,
  };
}
