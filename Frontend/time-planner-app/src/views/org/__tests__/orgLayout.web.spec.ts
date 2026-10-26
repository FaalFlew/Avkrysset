/**
 * A session that ends on an org page (logout, or an expiry/logout in another tab) goes to the
 * login page with the org page (query and hash too) as the way back — and never says "You're not
 * a member of that organization." Regression: the page remounts when the auth state changes, its
 * membership check ran while signed out, came back "missing", and its toast + replace('/orgs')
 * cancelled the login redirect.
 * `*.web.spec.ts`: compiled for the client (vitest.config.ts testTransformMode), see fakeRenderer.ts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h, nextTick } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { createMemoryHistory, createRouter, RouterView } from "vue-router";
import type { Membership, Organization } from "@/types/org";

vi.mock("@/services/apiService", () => ({
  default: {},
  abortSessionRequests: vi.fn(),
  onForbidden: vi.fn(() => () => undefined),
  onOrganizationNotFound: vi.fn(() => () => undefined),
}));
vi.mock("@/services/authService", () => ({ authService: { revokeRefreshToken: vi.fn() } }));
vi.mock("@/services/orgService", () => ({
  orgService: {
    getMyOrganizations: vi.fn(),
    getMyInvitations: vi.fn(),
    getMyMembership: vi.fn(),
    getOrganization: vi.fn(),
  },
}));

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
(globalThis as { document?: unknown }).document ??= { title: "" };

import OrgLayout from "../OrgLayout.vue";
import { orgService } from "@/services/orgService";
import { useAuthStore } from "@/stores/authStore";
import { setupOrgStoreSubscribers } from "@/stores/orgStore";
import { useUIStore } from "@/stores/uiStore";
import { useSessionEndRedirect } from "@/composables/useSessionEndRedirect";
import { mountFake, textOf } from "@/components/analytics/__tests__/fakeRenderer";

const api = vi.mocked(orgService);
const ACME = "9f0c2b4e-1d2a-4c3b-8e7f-0a1b2c3d4e5f";

const acme: Organization = {
  id: ACME,
  name: "Acme",
  ownerId: "owner",
  timeZoneId: "America/New_York",
  color: "#2F7FE0",
  myRole: "Admin",
  memberJoinCode: "ABCD2345",
  memberJoinCodeExpiryUtc: "2026-11-01T00:00:00.000Z",
  adminJoinCode: "WXYZ6789",
  adminJoinCodeExpiryUtc: "2026-11-01T00:00:00.000Z",
};
const adminMembership: Membership = {
  membershipId: "m1",
  organizationId: ACME,
  organizationName: "Acme",
  userId: "me",
  userEmail: "me@example.com",
  displayName: "Me",
  role: "Admin",
  status: "Active",
  statusMessage: null,
};

const page = (label: string) => defineComponent({ name: label, render: () => h("p", label) });
const orgMeta = { requiresAuth: true, authReason: "orgs" as const };

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await nextTick();
  }
}

beforeEach(() => {
  memory.clear();
  vi.clearAllMocks();
  setActivePinia(createPinia());
  api.getMyInvitations.mockResolvedValue([]);
  api.getMyOrganizations.mockResolvedValue([acme]);
  api.getMyMembership.mockResolvedValue(adminMembership);
  api.getOrganization.mockResolvedValue(acme);
});

describe("OrgLayout when the session ends", () => {
  it("lets the login redirect keep the org page and shows no 'not a member' toast", async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: "/login", component: page("login page") },
        { path: "/orgs", component: page("orgs page"), meta: orgMeta },
        {
          path: "/orgs/:orgId",
          component: OrgLayout,
          meta: orgMeta,
          children: [{ path: "board", component: page("board page"), meta: { ...orgMeta, title: "Board" } }],
        },
      ],
    });
    // Like App.vue: the session-end redirect, and the page keyed on the auth state.
    const Shell = defineComponent({
      setup() {
        const auth = useAuthStore();
        useSessionEndRedirect(router);
        return () => h(RouterView, { key: String(auth.isAuthenticated) });
      },
    });

    useAuthStore()._startSession("access-a", "refresh-a");
    const stopOrgStore = setupOrgStoreSubscribers();
    const orgPage = `/orgs/${ACME}/board?view=list#top`;
    await router.push(orgPage);
    const { container, unmount } = mountFake(Shell, {}, [pinia, router]);
    await settle();
    expect(textOf(container)).toContain("board page");

    const toast = vi.spyOn(useUIStore(), "showToast");
    useAuthStore()._clearTokens(); // logged out here, or the storage event of another tab
    await settle();

    expect(router.currentRoute.value.path).toBe("/login");
    expect(router.currentRoute.value.query).toEqual({ redirect: orgPage, reason: "orgs" });
    expect(toast).not.toHaveBeenCalled();
    unmount();
    stopOrgStore();
  });
});
