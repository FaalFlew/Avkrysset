// src/composables/useOrgActivity.ts — the organization's activity feed, page by page.
//
// The first page is the newest items; "Load more" asks for the items strictly before the last
// page's `nextBefore`. Pages are merged by item id (lib/orgActivity.ts), so an overlap or a refresh
// never shows an item twice. `nextBefore === null` is the end of the feed.
//
// Race guards: every request carries a number, the org and the session epoch; a refresh drops the
// answer of a "Load more" still in flight (and vice versa), another org or session drops both.

import { computed, ref, shallowRef, toValue, watch, type MaybeRefOrGetter } from "vue";
import { sessionBound, useAuthStore } from "@/stores/authStore";
import { orgService } from "@/services/orgService";
import { apiErrorMessage, isSessionChangedError } from "@/lib/apiErrors";
import { mergeActivity } from "@/lib/orgActivity";
import type { ActivityItem } from "@/types/org";
import type { UtcIsoString } from "@/lib/datetime";

export const ACTIVITY_PAGE_SIZE = 50;
export const ACTIVITY_LOAD_ERROR = "Couldn't load the activity.";
export const ACTIVITY_MORE_ERROR = "Couldn't load older activity.";

export function useOrgActivity(orgIdSource: MaybeRefOrGetter<string>, options: { pageSize?: number } = {}) {
  const auth = useAuthStore();
  const pageSize = options.pageSize ?? ACTIVITY_PAGE_SIZE;

  const items = shallowRef<ActivityItem[]>([]);
  /** `before` for the next page; null once the end of the feed was reached. */
  const nextBefore = ref<UtcIsoString | null>(null);
  /** The first page arrived (for this org). */
  const loaded = ref(false);
  const isLoading = ref(false);
  const isLoadingMore = ref(false);
  /** The first page failed. */
  const error = ref<string | null>(null);
  /** "Load more" failed (the items on screen stay). */
  const moreError = ref<string | null>(null);

  let request = 0;
  let loadedOrg: string | null = null;

  const hasMore = computed(() => loaded.value && nextBefore.value !== null);
  const reachedEnd = computed(() => loaded.value && nextBefore.value === null);

  /** (Re)load the newest page; what is on screen stays until it arrives (same org). */
  async function refresh(): Promise<void> {
    const orgId = toValue(orgIdSource);
    if (!orgId) return;
    if (loadedOrg !== orgId) {
      items.value = [];
      nextBefore.value = null;
      loaded.value = false;
      loadedOrg = orgId;
    }
    const mine = ++request;
    const epoch = auth.sessionEpoch;
    isLoading.value = true;
    isLoadingMore.value = false;
    error.value = null;
    moreError.value = null;
    try {
      const page = await sessionBound(() => orgService.getActivity(orgId, { limit: pageSize }));
      if (mine !== request || auth.sessionEpoch !== epoch || loadedOrg !== orgId) return;
      // A refresh starts the feed over (older pages are fetched again on demand).
      items.value = mergeActivity([], page.items);
      nextBefore.value = page.nextBefore;
      loaded.value = true;
    } catch (e) {
      if (mine !== request || isSessionChangedError(e)) return;
      console.error("Failed to fetch organization activity:", e);
      error.value = apiErrorMessage(e, ACTIVITY_LOAD_ERROR);
    } finally {
      if (mine === request) isLoading.value = false;
    }
  }

  /** The next (older) page. No-op at the end of the feed or while a request runs. */
  async function loadMore(): Promise<void> {
    const orgId = toValue(orgIdSource);
    const before = nextBefore.value;
    if (!orgId || !before || loadedOrg !== orgId || isLoading.value || isLoadingMore.value) return;
    const mine = ++request;
    const epoch = auth.sessionEpoch;
    isLoadingMore.value = true;
    moreError.value = null;
    try {
      const page = await sessionBound(() => orgService.getActivity(orgId, { before, limit: pageSize }));
      if (mine !== request || auth.sessionEpoch !== epoch || loadedOrg !== orgId) return;
      items.value = mergeActivity(items.value, page.items);
      nextBefore.value = page.nextBefore;
    } catch (e) {
      if (mine !== request || isSessionChangedError(e)) return;
      console.error("Failed to fetch older organization activity:", e);
      moreError.value = apiErrorMessage(e, ACTIVITY_MORE_ERROR);
    } finally {
      if (mine === request) isLoadingMore.value = false;
    }
  }

  watch(
    () => toValue(orgIdSource),
    () => void refresh(),
    { immediate: true }
  );

  return { items, nextBefore, loaded, isLoading, isLoadingMore, error, moreError, hasMore, reachedEnd, refresh, loadMore };
}
