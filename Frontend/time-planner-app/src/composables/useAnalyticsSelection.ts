// src/composables/useAnalyticsSelection.ts — the analytics filter state (group by, year, month /
// week range, the Day view's week) shared by personal analytics (TaskAnalytics.vue) and the
// organization's analytics page. The years with data are injected: personal analytics knows them
// from the tasks or GET /tasks/years, an organization from GET …/analytics/years (in its zone).
//
// The Month view counts calendar years; the Week and Day views count ISO week-years, which differ
// around New Year (2027-01-01 is in 2026-W53, 2024-12-30 in 2025-W01). Each numbering starts from
// its own current year (or the newest year with data).
//
// Only the selection is built here (what is selected); ranges are resolved elsewhere — locally for
// personal analytics, by the server in the organization's zone for org analytics.

import { computed, ref, toValue, watch, type ComputedRef, type MaybeRefOrGetter, type Ref } from "vue";
import {
  defaultAnalyticsPeriod,
  defaultDailyWeek,
  type AnalyticsSelection,
  type AnalyticsView,
} from "@/lib/analyticsBuckets";
import { dateKeyParts, isoWeekOf, isoWeeksInYear, todayKey, type DateKey } from "@/lib/datetime";
import { useToday } from "@/composables/useClock";

export interface AnalyticsSelectionOptions {
  /** Calendar years with data (Month view), newest first. Read once for the defaults, then for the year options. */
  calendarYears: MaybeRefOrGetter<readonly number[]>;
  /** ISO week-years with data (Week and Day views), newest first. */
  isoYears: MaybeRefOrGetter<readonly number[]>;
  /** Today's calendar date (default: useToday(), which follows midnight and zone changes). */
  today?: Readonly<Ref<DateKey>>;
}

export interface AnalyticsSelectionState {
  selectedView: Ref<AnalyticsView>;
  /** The year the current view shows; setting it applies it to both numberings. */
  selectedYear: Ref<number>;
  calendarYear: Ref<number>;
  isoYear: Ref<number>;
  /** 0-based months, inclusive. */
  monthRange: Ref<{ start: number; end: number }>;
  /** ISO weeks, inclusive. */
  weekRange: Ref<{ start: number; end: number }>;
  /** ISO week shown by the Day view. */
  dailyWeek: Ref<number>;
  usesIsoYear: ComputedRef<boolean>;
  /** Number of ISO weeks (52 or 53) in the selected ISO week-year. */
  weeksInSelectedYear: ComputedRef<number>;
  /** Calendar years (Month) or ISO week-years (Week, Day) with data, plus the current one; newest first. */
  yearOptions: ComputedRef<number[]>;
  /** The whole selected year is shown (Month / Week views). */
  isFullYear: ComputedRef<boolean>;
  /** The range differs from the default (Reset is offered). */
  canReset: ComputedRef<boolean>;
  resetRange: () => void;
  /** Empty-range action: widen to the whole selected year. */
  showWholeYear: () => void;
  /** The current selection (a fresh object on every change). */
  selection: ComputedRef<AnalyticsSelection>;
}

export function useAnalyticsSelection(options: AnalyticsSelectionOptions): AnalyticsSelectionState {
  const today = options.today ?? useToday();

  const defaults = defaultAnalyticsPeriod(todayKey(), toValue(options.calendarYears), toValue(options.isoYears));
  const calendarYear = ref(defaults.calendarYear);
  const isoYear = ref(defaults.isoYear);
  const selectedView = ref<AnalyticsView>("monthly");
  const usesIsoYear = computed(() => selectedView.value !== "monthly");

  const selectedYear = computed<number>({
    get: () => (usesIsoYear.value ? isoYear.value : calendarYear.value),
    set: (year) => {
      calendarYear.value = year;
      isoYear.value = year;
    },
  });

  const weeksInSelectedYear = computed(() => isoWeeksInYear(isoYear.value));

  const dailyWeek = ref(defaults.dailyWeek);
  const monthRange = ref({ start: 0, end: 11 });
  const weekRange = ref({ start: 1, end: weeksInSelectedYear.value });

  // Keep week selections valid when the year changes (2026 has 53 ISO weeks, 2027 has 52);
  // a range that ended on the last week keeps ending on the last week.
  watch(weeksInSelectedYear, (weeks, previousWeeks) => {
    const range = weekRange.value;
    const end = range.end === previousWeeks ? weeks : Math.min(range.end, weeks);
    const start = Math.min(range.start, end);
    if (end !== range.end || start !== range.start) weekRange.value = { start, end };
    if (dailyWeek.value > weeks) dailyWeek.value = weeks;
  });

  const yearOptions = computed(() => {
    const years = usesIsoYear.value
      ? [...toValue(options.isoYears), isoYear.value, isoWeekOf(today.value).isoYear]
      : [...toValue(options.calendarYears), calendarYear.value, dateKeyParts(today.value).year];
    return [...new Set(years)].sort((a, b) => b - a);
  });

  const isFullYear = computed(() =>
    selectedView.value === "monthly"
      ? monthRange.value.start === 0 && monthRange.value.end === 11
      : selectedView.value === "weekly"
        ? weekRange.value.start === 1 && weekRange.value.end === weeksInSelectedYear.value
        : false
  );

  const canReset = computed(() =>
    selectedView.value === "daily"
      ? dailyWeek.value !== defaultDailyWeek(today.value, isoYear.value)
      : !isFullYear.value
  );

  function resetRange(): void {
    if (selectedView.value === "monthly") monthRange.value = { start: 0, end: 11 };
    else if (selectedView.value === "weekly") weekRange.value = { start: 1, end: weeksInSelectedYear.value };
    else dailyWeek.value = defaultDailyWeek(today.value, isoYear.value);
  }

  function showWholeYear(): void {
    if (selectedView.value === "daily") selectedView.value = "weekly";
    if (selectedView.value === "monthly") monthRange.value = { start: 0, end: 11 };
    else weekRange.value = { start: 1, end: weeksInSelectedYear.value };
  }

  const selection = computed<AnalyticsSelection>(() => ({
    view: selectedView.value,
    year: selectedYear.value,
    monthRange: { ...monthRange.value },
    weekRange: { ...weekRange.value },
    dailyWeek: dailyWeek.value,
  }));

  return {
    selectedView,
    selectedYear,
    calendarYear,
    isoYear,
    monthRange,
    weekRange,
    dailyWeek,
    usesIsoYear,
    weeksInSelectedYear,
    yearOptions,
    isFullYear,
    canReset,
    resetRange,
    showWholeYear,
    selection,
  };
}
