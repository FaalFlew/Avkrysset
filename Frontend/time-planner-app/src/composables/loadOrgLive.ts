// src/composables/loadOrgLive.ts — loads the live organization updates (useOrgLive.ts, the org
// stores it feeds and, through it, @microsoft/signalr) only once a signed-in user has at least one
// organization. Guests and users without organizations never download any of it. Once installed,
// useOrgLive starts/stops the connection itself (session changes, last org left).

import { watch } from "vue";
import type { Router } from "vue-router";
import { useAuthStore } from "@/stores/authStore";
import { useOrgStore } from "@/stores/orgStore";

/** Call once (main.ts). `load` is for tests. */
export function setupOrgLiveWhenNeeded(
  router: Router,
  load: () => Promise<typeof import("./useOrgLive")> = () => import("./useOrgLive")
): void {
  const auth = useAuthStore();
  const orgStore = useOrgStore();
  let state: "waiting" | "loading" | "installed" = "waiting";
  watch(
    () => auth.isAuthenticated && orgStore.orgs.length > 0,
    (wanted) => {
      if (!wanted || state !== "waiting") return;
      state = "loading";
      load()
        .then(({ installOrgLive }) => {
          installOrgLive(router);
          state = "installed";
        })
        .catch((error: unknown) => {
          console.warn("Live updates couldn't be loaded:", error);
          state = "waiting"; // the next change of the org list tries again
        });
    },
    { immediate: true }
  );
}
