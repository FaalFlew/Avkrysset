<script setup lang="ts">
/**
 * OrgActivityView — /orgs/:orgId/activity: what changed in the organization, newest first, grouped
 * by day (the viewer's calendar). 50 items per page; "Load more" fetches older ones until the start
 * of the feed. Members see task activity only for tasks assigned to them (§8 Q-A); member, board
 * and organization items are visible to everyone. The feed is derived from the data as it is now:
 * deleted tasks don't appear and only a task's latest change is listed.
 */
import { computed, nextTick, ref } from "vue";
import { Activity, RotateCw } from "lucide-vue-next";
import { UiButton, UiEmptyState, UiErrorState, UiPageHeader, UiSkeleton } from "@/components/ui";
import ActivityFeed from "@/components/org/activity/ActivityFeed.vue";
import { useWorkspace } from "@/components/shell/useWorkspace";
import { useOrgPermissions } from "@/composables/useOrgPermissions";
import { useOrgActivity } from "@/composables/useOrgActivity";
import { pluralize } from "@/lib/format";

const { org, orgId } = useWorkspace();
const perms = useOrgPermissions();
const orgName = computed(() => org.value?.name ?? "this organization");
const seesAllTasks = computed(() => perms.allowed("activity.viewAllTasks"));

const feed = useOrgActivity(() => orgId.value ?? "");
const { items, loaded, isLoading, isLoadingMore, error, moreError, hasMore, reachedEnd } = feed;

const showSkeleton = computed(() => !loaded.value && isLoading.value && !error.value);
const liveMessage = ref("");
const endNote = ref<HTMLElement | null>(null);

async function loadMore(): Promise<void> {
  const before = items.value.length;
  await feed.loadMore();
  const added = items.value.length - before;
  if (added > 0) liveMessage.value = `Loaded ${pluralize(added, "older item")}.`;
  else if (reachedEnd.value) liveMessage.value = "That's the start of the activity.";
  // The button is gone at the end of the feed: keep focus on the page (the note that replaced it).
  await nextTick();
  if (reachedEnd.value) endNote.value?.focus();
}

async function refresh(): Promise<void> {
  await feed.refresh();
  if (!error.value) liveMessage.value = "Activity updated.";
}
</script>

<template>
  <div class="org-page">
    <UiPageHeader title="Activity" :subtitle="orgName">
      <template #actions>
        <UiButton variant="ghost" size="sm" :loading="isLoading && loaded" :disabled="!loaded" @click="refresh">
          <template #leading><RotateCw :size="14" /></template>
          Refresh
        </UiButton>
      </template>
    </UiPageHeader>

    <p v-if="!seesAllTasks" class="activity__note">
      You see task activity for tasks assigned to you, plus changes to members, the board and the organization.
    </p>

    <p class="sr-only" role="status" aria-live="polite">{{ liveMessage }}</p>

    <UiErrorState
      v-if="error && !loaded"
      title="Couldn't load the activity"
      :description="error"
      :retrying="isLoading"
      @retry="refresh"
    />

    <div v-else-if="showSkeleton" class="activity__skeleton" aria-busy="true">
      <span class="sr-only" role="status">Loading activity…</span>
      <UiSkeleton width="20%" :height="10" />
      <div class="activity__skeleton-list">
        <div v-for="n in 5" :key="n" class="activity__skeleton-row">
          <UiSkeleton :width="32" :height="32" radius="9999px" />
          <UiSkeleton :width="`${70 - n * 8}%`" :height="14" />
        </div>
      </div>
    </div>

    <UiEmptyState
      v-else-if="loaded && items.length === 0"
      :icon="Activity"
      title="Nothing here yet"
      :description="`Changes to ${orgName}'s schedule, board and members will show up here.`"
    />

    <template v-else-if="loaded">
      <div :aria-busy="isLoading || undefined" :class="{ 'is-refetching': isLoading }" class="activity__body">
        <ActivityFeed :items="items" />
      </div>

      <div class="activity__more">
        <template v-if="hasMore">
          <UiButton
            variant="secondary"
            :loading="isLoadingMore"
            :aria-busy="isLoadingMore || undefined"
            @click="loadMore"
          >
            {{ isLoadingMore ? "Loading…" : "Load more" }}
          </UiButton>
          <p v-if="moreError" class="activity__more-error" role="alert">{{ moreError }}</p>
        </template>
        <p v-else-if="reachedEnd" ref="endNote" class="activity__end" tabindex="-1">
          That's everything since {{ orgName }} was created. Deleted tasks don't appear, and a task shows only its latest change.
        </p>
      </div>
    </template>
  </div>
</template>

<style scoped>
.org-page {
  display: flex;
  flex-direction: column;
  gap: var(--space-5);
  width: 100%;
  max-width: var(--content-medium);
  margin: 0 auto;
  padding: var(--space-8) var(--space-6) var(--space-12);
}
@media (max-width: 767.98px) {
  .org-page {
    gap: var(--space-4);
    padding: var(--space-5) var(--space-4) var(--space-10);
  }
}
.activity__note {
  margin-top: calc(-1 * var(--space-2));
  font-size: var(--fs-13);
  line-height: var(--lh-13);
  color: var(--text-secondary);
}
.activity__body {
  transition: opacity var(--dur-base) var(--ease-standard);
}
.is-refetching {
  opacity: 0.6;
}
.activity__skeleton {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}
.activity__skeleton-list {
  display: flex;
  flex-direction: column;
  border: 1px solid var(--border-default);
  border-radius: var(--radius-lg);
  background-color: var(--bg-surface);
}
.activity__skeleton-row {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  min-height: 52px;
  padding: var(--space-2-5) var(--space-4);
  border-top: 1px solid var(--border-subtle);
}
.activity__skeleton-row:first-child {
  border-top: none;
}
.activity__more {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--space-2);
  text-align: center;
}
.activity__more-error {
  font-size: var(--fs-13);
  line-height: var(--lh-13);
  color: var(--danger-text);
}
.activity__end:focus {
  outline: none;
}
.activity__end {
  max-width: 44ch;
  font-size: var(--fs-12);
  line-height: var(--lh-12);
  color: var(--text-tertiary);
}
@media (prefers-reduced-motion: reduce) {
  .activity__body {
    transition: none;
  }
}
</style>
