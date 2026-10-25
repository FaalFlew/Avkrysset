/**
 * Response interceptor: a 403 never refreshes the token or logs out (and notifies listeners with
 * the organization id); a 404 "Organization not found." (and only that 404) is reported as a
 * possibly lost membership; a 401 still refreshes once and retries. Requests never leave the
 * process: a fake axios adapter answers them.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AxiosError, type AxiosAdapter, type AxiosResponse, type InternalAxiosRequestConfig } from "axios";

const auth = {
  accessToken: "old-token" as string | null,
  refreshToken: "refresh" as string | null,
  sessionEpoch: 0,
  get isAuthenticated() {
    return !!auth.accessToken;
  },
  handleTokenRefresh: vi.fn(async () => {
    auth.accessToken = "new-token";
  }),
  logout: vi.fn(async () => {}),
  _clearTokens: vi.fn(),
};

vi.mock("@/stores/authStore", () => ({ useAuthStore: () => auth }));
const routerPush = vi.fn();
vi.mock("@/router", () => ({ default: { push: routerPush } }));

import apiService, {
  refreshSessionOrEnd,
  onForbidden,
  onOrganizationNotFound,
  type ForbiddenInfo,
  type OrganizationNotFoundInfo,
} from "../apiService";
import { orgService } from "../orgService";

const ORG = "3f2504e0-4f89-11d3-9a0c-0305e82c3301";

/** Answer requests from a script of statuses (one per call). */
function scriptAdapter(statuses: number[]): { adapter: AxiosAdapter; calls: InternalAxiosRequestConfig[] } {
  const calls: InternalAxiosRequestConfig[] = [];
  const adapter: AxiosAdapter = async (config) => {
    calls.push(config);
    const status = statuses[Math.min(calls.length - 1, statuses.length - 1)]!;
    const response = { data: { message: `status ${status}` }, status, statusText: "", headers: {}, config } as AxiosResponse;
    if (status >= 400) throw new AxiosError(`Request failed with status code ${status}`, "ERR_BAD_REQUEST", config, {}, response);
    return response;
  };
  return { adapter, calls };
}

const originalAdapter = apiService.defaults.adapter;

beforeEach(() => {
  auth.accessToken = "old-token";
  auth.refreshToken = "refresh";
  vi.clearAllMocks();
});

afterEach(() => {
  apiService.defaults.adapter = originalAdapter;
});

describe("403 Forbidden", () => {
  it("never calls handleTokenRefresh, never logs out, never redirects", async () => {
    const { adapter, calls } = scriptAdapter([403]);
    apiService.defaults.adapter = adapter;

    await expect(apiService.get(`/organizations/${ORG}/analytics`)).rejects.toMatchObject({ response: { status: 403 } });
    expect(calls).toHaveLength(1); // no retry
    expect(auth.handleTokenRefresh).not.toHaveBeenCalled();
    expect(auth.logout).not.toHaveBeenCalled();
    expect(auth._clearTokens).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(routerPush).not.toHaveBeenCalled();
  });

  it("tells listeners which organization refused (to refresh the membership)", async () => {
    const { adapter } = scriptAdapter([403]);
    apiService.defaults.adapter = adapter;
    const seen: ForbiddenInfo[] = [];
    const stop = onForbidden((info) => seen.push(info));

    await apiService.put(`/organizations/${ORG}/tasks/abc`, {}).catch(() => {});
    await apiService.get("/tasks").catch(() => {});
    stop();
    await apiService.get(`/organizations/${ORG}`).catch(() => {});

    expect(seen.map((s) => s.organizationId)).toEqual([ORG, null]);
  });
});

describe("404 Organization not found.", () => {
  it("reports only the org's own 404 (JSON or a download's Blob), never a missing task or issue", async () => {
    const answers: Record<string, unknown> = {
      [`/organizations/${ORG}/tasks/t1`]: { message: "Task not found in this organization." },
      [`/organizations/${ORG}/issues/i1`]: { message: "Issue not found in this organization." },
      [`/organizations/${ORG}/board`]: { message: "Organization not found." },
      [`/organizations/${ORG}/reports/pdf`]: new Blob([JSON.stringify({ message: "Organization not found." })]),
      "/invitations/abc/accept": { message: "Organization not found." }, // not an org URL
    };
    const leaveUrl = `/organizations/${ORG}/members/me/leave`;
    apiService.defaults.adapter = async (config) => {
      const data = config.url === leaveUrl ? { message: "Organization not found." } : answers[config.url ?? ""];
      const response = { data, status: 404, statusText: "", headers: {}, config } as AxiosResponse;
      throw new AxiosError("Request failed with status code 404", "ERR_BAD_REQUEST", config, {}, response);
    };
    const seen: OrganizationNotFoundInfo[] = [];
    const stop = onOrganizationNotFound((info) => seen.push(info));

    for (const url of Object.keys(answers)) {
      // The caller still gets the 404 itself.
      await expect(apiService.get(url)).rejects.toMatchObject({ response: { status: 404 } });
    }
    // Leaving an org I already left (double click, another tab) answers the same: expected, not a lost membership.
    await expect(orgService.leaveOrganization(ORG)).rejects.toMatchObject({ response: { status: 404 } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    stop();

    expect(seen).toEqual([
      { url: `/organizations/${ORG}/board`, organizationId: ORG },
      { url: `/organizations/${ORG}/reports/pdf`, organizationId: ORG },
    ]);
    expect(auth.logout).not.toHaveBeenCalled();
  });
});

describe("401 Unauthorized (unchanged)", () => {
  it("refreshes the token once and retries with the new one", async () => {
    const { adapter, calls } = scriptAdapter([401, 200]);
    apiService.defaults.adapter = adapter;

    const result = await apiService.get("/tasks");
    expect(result.status).toBe(200);
    expect(auth.handleTokenRefresh).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(2);
    expect(String(calls[1]!.headers.Authorization)).toBe("Bearer new-token");
  });
});

describe("refreshSessionOrEnd (the organization hub's access token)", () => {
  const refused = (status: number) => Object.assign(new Error(`HTTP ${status}`), { response: { status } });
  const flush = async () => {
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  };

  it("a refresh the server refuses ends the session like a refused 401 refresh: logout + 'session expired' login", async () => {
    auth.handleTokenRefresh.mockRejectedValueOnce(refused(401));
    expect(await refreshSessionOrEnd()).toBe("ended");
    await flush();
    expect(auth.logout).toHaveBeenCalledTimes(1);
    expect(routerPush).toHaveBeenCalledWith({ path: "/login", query: { sessionExpired: "true" } });
  });

  it("a cold or failing server keeps the session (the hub tries again later)", async () => {
    auth.handleTokenRefresh.mockRejectedValueOnce(refused(503));
    expect(await refreshSessionOrEnd()).toBe("unavailable");
    auth.handleTokenRefresh.mockRejectedValueOnce(Object.assign(new Error("Network Error"), { code: "ERR_NETWORK" }));
    expect(await refreshSessionOrEnd()).toBe("unavailable");
    expect(auth.logout).not.toHaveBeenCalled();
    expect(await refreshSessionOrEnd()).toBe("refreshed");
    expect(auth.accessToken).toBe("new-token");
  });
});
