/**
 * orgMembersStore: optimistic member changes roll back when the server refuses them (the list
 * never shows a role or removal that didn't happen), a rescinded invitation that is no longer
 * pending stays off the list, transferring ownership makes me an admin everywhere, and a late
 * answer (previous org, or one that predates a local change) never overwrites what is on screen.
 * Services are mocked; no network.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import type { Invitation, Membership, Organization } from "@/types/org";

vi.mock("@/services/apiService", () => ({ default: {}, abortSessionRequests: vi.fn(), onForbidden: vi.fn(() => () => {}) }));
vi.mock("@/services/authService", () => ({ authService: { revokeRefreshToken: vi.fn() } }));
vi.mock("@/services/orgService", () => ({
  orgService: {
    getMembers: vi.fn(),
    getOrganizationInvitations: vi.fn(),
    getJoinCodes: vi.fn(),
    updateMemberRole: vi.fn(),
    removeMember: vi.fn(),
    transferOwnership: vi.fn(),
    inviteMember: vi.fn(),
    rescindInvitation: vi.fn(),
  },
}));

import { orgService } from "@/services/orgService";
import { useAuthStore } from "../authStore";
import { useOrgStore } from "../orgStore";
import { useOrgMembersStore } from "../orgMembersStore";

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
const BETA = "1b2c3d4e-5f60-4718-8293-a4b5c6d7e8f9";

const httpError = (status: number, message?: string) =>
  Object.assign(new Error(`HTTP ${status}`), { response: { status, data: message ? { message } : undefined } });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function member(userId: string, role: Membership["role"], status: Membership["status"] = "Active"): Membership {
  return {
    membershipId: `m-${userId}`,
    organizationId: ACME,
    organizationName: "Acme",
    userId,
    userEmail: `${userId}@x.test`,
    displayName: userId,
    role,
    status,
    statusMessage: null,
  };
}

function invitation(id: string): Invitation {
  return {
    id,
    organizationId: ACME,
    organizationName: "Acme",
    invitedUserEmail: `${id}@x.test`,
    role: "Member",
    status: "Pending",
    expiryUtc: "2026-11-01T00:00:00.000Z",
    invitedByDisplayName: "Me",
    createdOnUtc: "2026-10-25T00:00:00.000Z",
  };
}

function acme(myRole: Organization["myRole"]): Organization {
  return {
    id: ACME,
    name: "Acme",
    ownerId: "me",
    timeZoneId: "America/New_York",
    color: "#2F7FE0",
    myRole,
    memberJoinCode: "ABCD2345",
    memberJoinCodeExpiryUtc: "2026-11-01T00:00:00.000Z",
    adminJoinCode: "WXYZ6789",
    adminJoinCodeExpiryUtc: "2026-11-01T00:00:00.000Z",
  };
}

async function loadedStore() {
  const store = useOrgMembersStore();
  api.getMembers.mockResolvedValueOnce([member("me", "Owner"), member("ann", "Admin"), member("bob", "Member")]);
  api.getOrganizationInvitations.mockResolvedValueOnce([invitation("i1"), invitation("i2")]);
  api.getJoinCodes.mockResolvedValueOnce({
    organizationId: ACME,
    memberJoinCode: "ABCD2345",
    memberJoinCodeExpiryUtc: "2026-11-01T00:00:00.000Z",
    adminJoinCode: "WXYZ6789",
    adminJoinCodeExpiryUtc: "2026-11-01T00:00:00.000Z",
  });
  await store.load(ACME, { manage: true });
  return store;
}

const roleOf = (store: ReturnType<typeof useOrgMembersStore>, userId: string) =>
  store.members.find((m) => m.userId === userId)?.role;
const statusOf = (store: ReturnType<typeof useOrgMembersStore>, userId: string) =>
  store.members.find((m) => m.userId === userId)?.status;

beforeEach(() => {
  memory.clear();
  vi.clearAllMocks();
  setActivePinia(createPinia());
  useAuthStore()._startSession("access-me", "refresh-me");
});

describe("optimistic member changes", () => {
  it("a role change shows at once and rolls back when the server refuses it", async () => {
    const store = await loadedStore();
    const pending = deferred<void>();
    api.updateMemberRole.mockReturnValueOnce(pending.promise.then(() => Promise.reject(httpError(500))));

    const change = store.changeRole(ACME, "bob", "Admin");
    expect(roleOf(store, "bob")).toBe("Admin");
    pending.resolve();
    await expect(change).rejects.toThrow("HTTP 500");
    expect(roleOf(store, "bob")).toBe("Member");
  });

  it("a removal moves the row to Former and back on failure; on success the assignee pickers drop them", async () => {
    const store = await loadedStore();
    api.removeMember.mockRejectedValueOnce(httpError(403, "Only the organization owner can remove an admin."));
    await expect(store.removeMember(ACME, "ann", { hardDeleteTasks: false })).rejects.toThrow();
    expect(statusOf(store, "ann")).toBe("Active");

    const orgStore = useOrgStore();
    orgStore.selectable = { [ACME]: [{ userId: "bob", userEmail: "bob@x.test", displayName: "bob" }] };
    api.removeMember.mockResolvedValueOnce();
    await store.removeMember(ACME, "bob", { hardDeleteTasks: true });
    expect(api.removeMember).toHaveBeenLastCalledWith(ACME, "bob", { hardDeleteTasks: true });
    expect(statusOf(store, "bob")).toBe("Removed");
    expect(store.formerMembers.map((m) => m.userId)).toEqual(["bob"]);
    expect(orgStore.selectable[ACME]).toEqual([]);
  });

  it("rescind: a network failure puts the invitation back in place; 409 (expired) keeps it off", async () => {
    const store = await loadedStore();
    api.rescindInvitation.mockRejectedValueOnce(Object.assign(new Error("Network Error"), { request: {} }));
    await expect(store.rescind(ACME, "i1")).rejects.toThrow();
    expect(store.invitations.map((i) => i.id)).toEqual(["i1", "i2"]);

    api.rescindInvitation.mockRejectedValueOnce(httpError(409, "This invitation has expired."));
    await expect(store.rescind(ACME, "i1")).rejects.toThrow();
    expect(store.invitations.map((i) => i.id)).toEqual(["i2"]);
  });

  it("transfer: the target becomes the owner and I become an admin (also in orgStore)", async () => {
    const orgStore = useOrgStore();
    orgStore.upsertLocal(acme("Owner"));
    const store = await loadedStore();
    api.transferOwnership.mockResolvedValueOnce();
    await store.transferOwnership(ACME, "ann", "me");
    expect([roleOf(store, "ann"), roleOf(store, "me")]).toEqual(["Owner", "Admin"]);
    expect(orgStore.orgById(ACME)).toMatchObject({ ownerId: "ann", myRole: "Admin" });
  });
});

describe("race guards", () => {
  it("drops the previous org's late answer", async () => {
    const store = useOrgMembersStore();
    const late = deferred<Membership[]>();
    api.getMembers.mockReturnValueOnce(late.promise).mockResolvedValueOnce([{ ...member("zed", "Owner"), organizationId: BETA }]);
    const first = store.load(ACME, { manage: false });
    await store.load(BETA, { manage: false });
    late.resolve([member("me", "Owner")]);
    await first;
    expect(store.orgId).toBe(BETA);
    expect(store.members.map((m) => m.userId)).toEqual(["zed"]);
  });

  it("a list that started before a local change is asked again instead of undoing it", async () => {
    const store = await loadedStore();
    const stale = deferred<Membership[]>();
    api.getMembers
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce([member("me", "Owner"), member("ann", "Admin"), member("bob", "Admin")]);
    api.getOrganizationInvitations.mockResolvedValue([]);
    api.getJoinCodes.mockResolvedValue(null as never);
    const reload = store.load(ACME, { manage: true });
    api.updateMemberRole.mockResolvedValueOnce();
    await store.changeRole(ACME, "bob", "Admin");
    stale.resolve([member("me", "Owner"), member("ann", "Admin"), member("bob", "Member")]);
    await reload;
    expect(api.getMembers).toHaveBeenCalledTimes(3);
    expect(roleOf(store, "bob")).toBe("Admin");
  });
});
