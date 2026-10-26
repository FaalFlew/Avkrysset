/**
 * The lazy-load rule (Q12): the live-updates code — and through it @microsoft/signalr — is
 * imported only once a signed-in user has an organization, never for guests or users without
 * one, and only once. (The built chunks are checked separately: SignalR is its own chunk.)
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { nextTick } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";
import type { Organization } from "@/types/org";

vi.mock("@/services/apiService", () => ({
  default: {},
  abortSessionRequests: vi.fn(),
  onForbidden: vi.fn(() => () => undefined),
  onOrganizationNotFound: vi.fn(() => () => undefined),
}));
vi.mock("@/services/authService", () => ({ authService: { revokeRefreshToken: vi.fn() } }));
vi.mock("@/services/orgService", () => ({ orgService: {} }));

const memory = new Map<string, string>();
Object.assign(globalThis, {
  localStorage: {
    getItem: (key: string) => memory.get(key) ?? null,
    setItem: (key: string, value: string) => void memory.set(key, String(value)),
    removeItem: (key: string) => void memory.delete(key),
    clear: () => memory.clear(),
  },
});

import { useAuthStore } from "@/stores/authStore";
import { useOrgStore } from "@/stores/orgStore";
import { setupOrgLiveWhenNeeded } from "../loadOrgLive";

const acme: Organization = {
  id: "9f0c2b4e-1d2a-4c3b-8e7f-0a1b2c3d4e5f",
  name: "Acme",
  ownerId: "owner",
  timeZoneId: "UTC",
  color: "#2F7FE0",
  myRole: "Owner",
  memberJoinCode: null,
  memberJoinCodeExpiryUtc: null,
  adminJoinCode: null,
  adminJoinCodeExpiryUtc: null,
};

beforeEach(() => {
  memory.clear();
  setActivePinia(createPinia());
});

describe("loading live updates", () => {
  it("imports them only for a signed-in user with an organization, once", async () => {
    const installOrgLive = vi.fn();
    const load = vi.fn(async () => ({ installOrgLive }) as unknown as typeof import("../useOrgLive"));
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/", component: { render: () => null } }] });
    const auth = useAuthStore();
    const orgStore = useOrgStore();
    setupOrgLiveWhenNeeded(router, load);

    orgStore.orgs = [acme]; // a guest never has orgs, but even so: not signed in → nothing
    await nextTick();
    expect(load).not.toHaveBeenCalled();

    orgStore.orgs = [];
    auth._startSession("access", "refresh"); // signed in, no organizations yet
    await nextTick();
    expect(load).not.toHaveBeenCalled();

    orgStore.orgs = [acme];
    await nextTick();
    await Promise.resolve();
    expect(load).toHaveBeenCalledTimes(1);
    expect(installOrgLive).toHaveBeenCalledWith(router);

    orgStore.orgs = [];
    await nextTick();
    orgStore.orgs = [acme];
    await nextTick();
    expect(load).toHaveBeenCalledTimes(1);
  });
});
