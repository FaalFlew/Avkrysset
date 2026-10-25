// src/composables/useSessionEndRedirect.ts — a session that ends underneath a signed-in-only page
// goes to the login page, which brings the user back afterwards.
//
// Logout here, a logout or expiry in another tab, or a refresh token the server refused: the page
// (path, query and hash) becomes `/login?redirect=…` (+ `reason` from the route meta). Nothing on
// the page may navigate elsewhere meanwhile, or that navigation would cancel this one — that is
// why OrgLayout ignores a membership check made while signed out ("signed-out", never "missing").

import { watch, type WatchStopHandle } from "vue";
import type { Router } from "vue-router";
import { useAuthStore } from "@/stores/authStore";
import { loginLocation } from "@/lib/authRedirect";

/** Install the redirect (App.vue, once; in a component setup it stops with the component). */
export function useSessionEndRedirect(router: Router): WatchStopHandle {
  const auth = useAuthStore();
  return watch(
    () => auth.isAuthenticated,
    (isAuth) => {
      const route = router.currentRoute.value;
      if (isAuth || !route.meta.requiresAuth) return;
      void router.replace(loginLocation(route.fullPath, route.meta.authReason)).catch(() => undefined);
    }
  );
}
