<script setup lang="ts">
/**
 * OrgLayout — parent of every /orgs/:orgId/… page. Checks the membership (orgStore, cached list
 * first) instead of the router guard, so a cold server never freezes navigation:
 *   checking → skeleton (+ the slow-server hint after 3 s)
 *   active   → <RouterView :key="orgId"> (each org gets fresh page state)
 *   missing  → toast "You're not a member of that organization" + replace('/orgs')
 *   error    → UiErrorState with Retry
 *   signed out → nothing (skeleton): the session-end redirect (App.vue) is taking the page to the
 *              login page with this URL as the way back; a toast or replace('/orgs') would cancel it
 * A cached membership renders at once and is re-checked in the background; a membership that
 * turns out to have ended (that re-check, one after a 403 / 404 "Organization not found.", a list
 * reload without the org, or a live event — which says why: "You were removed from Acme.")
 * leaves the same way.
 * Owns the document title on org pages: "{page} · {org} · Time Planner", and the "Live updates
 * paused" pill (the organization hub has been disconnected for 10 s).
 */
import { computed, onBeforeUnmount, ref, watch, watchEffect } from "vue";
import { RouterView, useRoute, useRouter } from "vue-router";
import { WifiOff } from "lucide-vue-next";
import UiErrorState from "@/components/ui/UiErrorState.vue";
import UiSkeleton from "@/components/ui/UiSkeleton.vue";
import { useAuthStore } from "@/stores/authStore";
import { onMembershipLost, useOrgStore } from "@/stores/orgStore";
import { useUIStore } from "@/stores/uiStore";
import { decideOrgAccess, NOT_A_MEMBER_MESSAGE, ORGS_PATH, orgDocumentTitle } from "@/lib/orgAccess";
import { liveUpdatesPaused } from "@/services/orgHub";

const SLOW_HINT_DELAY_MS = 3000;

const route = useRoute();
const router = useRouter();
const authStore = useAuthStore();
const orgStore = useOrgStore();
const uiStore = useUIStore();

const orgId = computed(() => {
  const raw = route.params.orgId;
  return String(Array.isArray(raw) ? raw[0] : (raw ?? ""));
});
const org = computed(() => orgStore.orgById(orgId.value));

/** A cached membership renders at once (no skeleton flash). */
const state = ref<"checking" | "active" | "error">(org.value?.myRole ? "active" : "checking");
const retrying = ref(false);
const showSlowHint = ref(false);
let slowTimer: number | undefined;
let checkSeq = 0;

function stopSlowHint(): void {
  if (slowTimer !== undefined) window.clearTimeout(slowTimer);
  slowTimer = undefined;
  showSlowHint.value = false;
}

function leave(message: string, type: "error" | "info" = "error"): void {
  uiStore.showToast(message, type);
  void router.replace(ORGS_PATH).catch(() => undefined);
}

async function check(): Promise<void> {
  const seq = ++checkSeq;
  const id = orgId.value;
  if (!id) return;
  stopSlowHint();
  // The session just ended underneath this page (it remounts on the auth change): wait for the
  // login redirect instead of checking.
  if (!authStore.isAuthenticated) {
    state.value = "checking";
    return;
  }
  if (orgStore.orgById(id)?.myRole) {
    state.value = "active";
    retrying.value = false;
    // Render from the cached list at once, but confirm with the server in the background: a
    // membership that ended meanwhile (removed, left in another tab) leaves via onMembershipLost.
    void orgStore.refreshMembership(id);
    return;
  }
  // While retrying, the error state stays (its button shows the progress).
  if (state.value !== "error") state.value = "checking";
  slowTimer = window.setTimeout(() => {
    showSlowHint.value = true;
  }, SLOW_HINT_DELAY_MS);

  const result = await orgStore.ensureMembership(id);
  if (seq !== checkSeq) return; // another org (or a retry) took over
  stopSlowHint();
  retrying.value = false;
  const decision = decideOrgAccess(result);
  if (decision.kind === "render") state.value = "active";
  else if (decision.kind === "error") state.value = "error";
  else if (decision.kind === "redirect") leave(decision.message);
  else state.value = "checking"; // "wait": signed out, the login redirect is on its way
}

function retry(): void {
  retrying.value = true;
  void check();
}

watch(orgId, () => void check(), { immediate: true });

// A live event says why ("You were removed from Acme."); a re-check or a list reload doesn't.
const stopLostListener = onMembershipLost((lostId, message) => {
  if (state.value !== "active" || lostId.toLowerCase() !== orgId.value.toLowerCase()) return false;
  checkSeq += 1;
  if (message) leave(message, "info");
  else leave(NOT_A_MEMBER_MESSAGE);
  return true;
});

onBeforeUnmount(() => {
  checkSeq += 1;
  stopSlowHint();
  stopLostListener();
});

watchEffect(() => {
  if (!route.params.orgId) return;
  document.title = orgDocumentTitle(route.meta.title, org.value?.name);
});

/** The live connection has been down for 10 s (services/orgHub.ts): what's shown may be behind. */
const showPaused = computed(() => state.value === "active" && liveUpdatesPaused.value);
</script>

<template>
  <!-- Persistent live region, so the pill is announced once when it appears (not interactive). -->
  <div class="org-live" role="status" aria-live="polite" data-overlay-ignore>
    <Transition name="org-live">
      <p v-if="showPaused" class="org-live__pill">
        <WifiOff :size="14" aria-hidden="true" />
        <span>Live updates paused</span>
        <span class="org-live__more">· reconnecting…</span>
      </p>
    </Transition>
  </div>

  <RouterView v-if="state === 'active'" :key="orgId" />

  <div v-else-if="state === 'error'" class="org-layout__state">
    <UiErrorState
      title="Couldn't open this organization"
      description="Check your connection and try again. If the server was asleep, it can take a few seconds to wake up."
      :retrying="retrying"
      @retry="retry"
    />
  </div>

  <div v-else class="org-layout__state" aria-busy="true">
    <span class="sr-only" role="status">Loading organization…</span>
    <div class="org-layout__skeleton">
      <UiSkeleton width="40%" :height="24" />
      <UiSkeleton width="65%" :height="14" />
      <UiSkeleton :height="160" radius="var(--radius-lg)" />
    </div>
    <p class="org-layout__hint" aria-live="polite">
      <template v-if="showSlowHint">The server may be waking up — this can take up to 20 seconds.</template>
    </p>
  </div>
</template>

<style scoped>
.org-layout__state {
  width: 100%;
  max-width: var(--content-medium);
  margin: 0 auto;
  padding: var(--space-8) var(--space-6) var(--space-12);
}
@media (max-width: 767.98px) {
  .org-layout__state {
    padding: var(--space-5) var(--space-4) var(--space-10);
  }
}
.org-layout__skeleton {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}
.org-layout__hint {
  min-height: var(--lh-13);
  margin-top: var(--space-4);
  font-size: var(--fs-13);
  line-height: var(--lh-13);
  color: var(--text-secondary);
}

/* "Live updates paused": bottom left of the main column, clear of the centred toast and of the
   phone FAB (bottom right). Not interactive. */
.org-live {
  position: fixed;
  left: var(--space-4);
  bottom: var(--toast-offset);
  z-index: var(--z-sticky);
  max-width: calc(100vw - 2 * var(--space-4) - 72px);
  pointer-events: none;
}
.org-live__pill {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1-5);
  max-width: 100%;
  padding: var(--space-1-5) var(--space-3);
  border: 1px solid var(--border-default);
  border-radius: var(--radius-full);
  background-color: var(--bg-raised);
  box-shadow: var(--shadow-sm);
  font-size: var(--fs-13);
  line-height: var(--lh-13);
  color: var(--text-secondary);
}
.org-live__pill svg {
  flex: none;
  color: var(--warning-text);
}
@media (max-width: 767.98px) {
  .org-live__more {
    display: none;
  }
}
.org-live-enter-active,
.org-live-leave-active {
  transition: opacity var(--dur-fast) var(--ease-standard);
}
.org-live-enter-from,
.org-live-leave-to {
  opacity: 0;
}
@media (prefers-reduced-motion: reduce) {
  .org-live-enter-active,
  .org-live-leave-active {
    transition: none;
  }
}
</style>

<style>
/* Next to the sidebar/rail (≥ 768px). */
@media (min-width: 768px) {
  body:has(.app-shell--expanded) .org-live {
    left: calc(var(--sidebar-w) + 1px + var(--space-4));
  }
  body:has(.app-shell--rail) .org-live {
    left: calc(var(--rail-w) + 1px + var(--space-4));
  }
}
</style>
