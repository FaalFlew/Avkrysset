/**
 * The live-event reducers (lib/orgEvents.ts). What they protect:
 * - echoes of my own changes (the hub sends them to me too) never duplicate or change anything:
 *   the second application of an event returns the very same state;
 * - Q6 on the schedule: a member who was just unassigned loses the task, an admin keeps it;
 * - promote on the board honours "Show scheduled";
 * - events for another organization are ignored;
 * - self events (removed / left / deleted / my role) are recognised only for me;
 * - OrganizationUpdated (no role, no codes in the payload) never wipes my role or the join codes.
 */
import { describe, expect, it } from "vitest";
import type { Task } from "@/types";
import type { Issue, IssueBoard, Membership, Organization, OrgRole } from "@/types/org";
import {
  applyBoardEvent,
  applyMembersEvent,
  applyOrgListEvent,
  applyScheduleEvent,
  selfChangeOf,
  type OrgEvent,
  type ScheduleSlice,
} from "../orgEvents";

const ACME = "9f0c2b4e-1d2a-4c3b-8e7f-0a1b2c3d4e5f";
const GLOBEX = "5d1e7a90-2b3c-4d5e-8f60-718293a4b5c6";
const ME = "3f2504e0-4f89-11d3-9a0c-0305e82c3301";
const KARI = "6a1b2c3d-0000-4000-8000-0000000000b1";
const ADMIN_ID = "6a1b2c3d-0000-4000-8000-0000000000a1";
const WEEK = { start: "2026-10-05T00:00:00.000Z", end: "2026-10-12T00:00:00.000Z" };

function task(id: string, start: string, assigneeIds: string[], org = ACME): Task {
  return {
    id,
    title: id,
    start,
    duration: 1,
    categoryId: "c1",
    categoryName: "Work",
    categoryColor: "#2F7FE0",
    organizationId: org,
    organizationName: org === ACME ? "Acme" : "Globex",
    assignees: assigneeIds.map((userId) => ({ userId, displayName: userId.slice(-2), email: `${userId}@x.test` })),
    createdBy: { userId: ADMIN_ID, displayName: "Ada" },
  };
}

const updated = (t: Task): OrgEvent => ({ type: "TaskUpdated", organizationId: t.organizationId!, task: t });
const created = (t: Task): OrgEvent => ({ type: "TaskCreated", organizationId: t.organizationId!, task: t });
const slice = (tasks: Task[], memberId: string | null = null): ScheduleSlice => ({ orgId: ACME, range: WEEK, memberId, tasks });
const viewer = (role: OrgRole) => ({ meId: ME, role });
const ids = (tasks: readonly Task[]) => tasks.map((t) => t.id);

describe("schedule", () => {
  it("absorbs echoes: the same TaskCreated/TaskUpdated twice gives one task and no second change", () => {
    const standup = task("standup", "2026-10-06T09:00:00.000Z", [ME, KARI]);
    const once = applyScheduleEvent(slice([]), created(standup), viewer("Admin"));
    expect(ids(once)).toEqual(["standup"]);
    const twice = applyScheduleEvent(slice([...once]), created(standup), viewer("Admin"));
    expect(ids(twice)).toEqual(["standup"]);

    const moved = { ...standup, start: "2026-10-06T10:00:00.000Z" };
    const after = applyScheduleEvent(slice([...once]), updated(moved), viewer("Admin"));
    expect(after.map((t) => t.start)).toEqual(["2026-10-06T10:00:00.000Z"]);
    const state = [...after];
    expect(applyScheduleEvent(slice(state), updated(moved), viewer("Admin"))).toBe(state);
  });

  it("a member who was unassigned loses the task (Q6); an admin keeps it for the others", () => {
    const shared = task("shared", "2026-10-06T09:00:00.000Z", [ME, KARI]);
    const withoutMe = { ...shared, assignees: shared.assignees!.filter((a) => a.userId !== ME) };
    expect(ids(applyScheduleEvent(slice([shared]), updated(withoutMe), viewer("Member")))).toEqual([]);
    expect(ids(applyScheduleEvent(slice([shared]), updated(withoutMe), viewer("Admin")))).toEqual(["shared"]);
  });

  it("a task moved out of the loaded week or out of the member filter leaves; TaskDeleted removes it", () => {
    const t = task("t", "2026-10-06T09:00:00.000Z", [KARI]);
    const nextWeek = { ...t, start: "2026-10-13T09:00:00.000Z" };
    expect(ids(applyScheduleEvent(slice([t]), updated(nextWeek), viewer("Admin")))).toEqual([]);
    const forMe = { ...t, assignees: [{ userId: ME, displayName: "Me", email: "me@x.test" }] };
    expect(ids(applyScheduleEvent(slice([t], KARI), updated(forMe), viewer("Admin")))).toEqual([]);
    const deleted: OrgEvent = { type: "TaskDeleted", organizationId: ACME, taskId: "t" };
    expect(ids(applyScheduleEvent(slice([t]), deleted, viewer("Admin")))).toEqual([]);
  });

  it("ignores another organization's tasks", () => {
    const state = [task("a", "2026-10-06T09:00:00.000Z", [ME])];
    const other = task("g", "2026-10-06T09:00:00.000Z", [ME], GLOBEX);
    expect(applyScheduleEvent(slice(state), created(other), viewer("Admin"))).toBe(state);
    expect(applyScheduleEvent(slice(state), { type: "TaskDeleted", organizationId: GLOBEX, taskId: "a" }, viewer("Admin"))).toBe(state);
  });

  it("gives hub tasks (no capabilities) the server's permissions for my role", () => {
    const assigned = task("assigned", "2026-10-06T09:00:00.000Z", [ME]); // created by an admin
    const [asMember] = applyScheduleEvent(slice([]), created(assigned), viewer("Member"));
    expect(asMember!.capabilities).toEqual({ canEdit: false, canDelete: false, canReassign: false });
    const [asAdmin] = applyScheduleEvent(slice([]), created(assigned), viewer("Admin"));
    expect(asAdmin!.capabilities).toEqual({ canEdit: true, canDelete: true, canReassign: true });
  });
});

// ---------------------------------------------------------------------------------------------
function issue(id: string, panelId: string, extra: Partial<Issue> = {}): Issue {
  return {
    id,
    title: id,
    notes: null,
    categoryId: "c1",
    categoryName: "Work",
    categoryColor: "#2F7FE0",
    organizationId: ACME,
    issuePanelId: panelId,
    convertedToTaskId: null,
    createdOnUtc: "2026-10-01T08:00:00.000Z",
    ...extra,
  };
}

function board(): IssueBoard {
  return {
    organizationId: ACME,
    organizationName: "Acme",
    panels: [
      { id: "p1", name: "Backlog", issues: [issue("i1", "p1"), issue("i2", "p1", { createdOnUtc: "2026-10-02T08:00:00.000Z" })] },
      { id: "p2", name: "Doing", issues: [] },
    ],
  };
}

const panelIds = (b: IssueBoard | null) => b!.panels.map((p) => [p.id, p.issues.map((i) => i.id)]);

describe("board", () => {
  it("promote: the card leaves unless 'Show scheduled' is on, where it keeps its task id (badge)", () => {
    const promoted: OrgEvent = {
      type: "IssueUpdated",
      organizationId: ACME,
      issue: issue("i1", "p1", { convertedToTaskId: "task-9" }),
    };
    expect(panelIds(applyBoardEvent(board(), promoted, { includeScheduled: false }))).toEqual([
      ["p1", ["i2"]],
      ["p2", []],
    ]);
    const shown = applyBoardEvent(board(), promoted, { includeScheduled: true })!;
    expect(shown.panels[0]!.issues.find((i) => i.id === "i1")?.convertedToTaskId).toBe("task-9");
  });

  it("absorbs the echo of my own move and of a create; moves someone else's", () => {
    const b = board();
    const movedHere = applyBoardEvent(
      b,
      { type: "IssueMoved", organizationId: ACME, issueId: "i1", oldPanelId: "p1", newPanelId: "p2" },
      { includeScheduled: false }
    )!;
    expect(panelIds(movedHere)).toEqual([
      ["p1", ["i2"]],
      ["p2", ["i1"]],
    ]);
    // The echo of that move (it already happened on screen): nothing changes.
    const echo: OrgEvent = { type: "IssueMoved", organizationId: ACME, issueId: "i1", oldPanelId: "p1", newPanelId: "p2" };
    expect(applyBoardEvent(movedHere, echo, { includeScheduled: false })).toBe(movedHere);

    const createdEvent: OrgEvent = { type: "IssueCreated", organizationId: ACME, issue: issue("i3", "p2") };
    const once = applyBoardEvent(movedHere, createdEvent, { includeScheduled: false })!;
    expect(applyBoardEvent(once, createdEvent, { includeScheduled: false })).toBe(once);
    expect(panelIds(once)[1]).toEqual(["p2", ["i1", "i3"]]);
  });

  it("ignores another organization's board events", () => {
    const b = board();
    const other: OrgEvent = { type: "PanelDeleted", organizationId: GLOBEX, panelId: "p1" };
    expect(applyBoardEvent(b, other, { includeScheduled: false })).toBe(b);
  });
});

// ---------------------------------------------------------------------------------------------
function member(userId: string, name: string, role: OrgRole = "Member"): Membership {
  return {
    membershipId: `m-${userId}`,
    organizationId: ACME,
    organizationName: "Acme",
    userId,
    userEmail: `${name.toLowerCase()}@x.test`,
    displayName: name,
    role,
    status: "Active",
    statusMessage: null,
  };
}

describe("members", () => {
  const list = () => [member(ADMIN_ID, "Ada", "Owner"), member(ME, "Mia", "Admin")];

  it("a removed member stays as Removed for owners/admins and disappears for members", () => {
    const removed: OrgEvent = { type: "MemberRemoved", organizationId: ACME, userId: ME, tasksDeleted: false };
    expect(applyMembersEvent(list(), removed, { orgId: ACME, manage: true }).map((m) => m.status)).toEqual(["Active", "Removed"]);
    expect(applyMembersEvent(list(), removed, { orgId: ACME, manage: false }).map((m) => m.displayName)).toEqual(["Ada"]);
  });

  it("a join (also its echo) adds one row, in name order", () => {
    const joined: OrgEvent = { type: "MemberJoined", organizationId: ACME, membership: member(KARI, "Kari") };
    const once = applyMembersEvent(list(), joined, { orgId: ACME, manage: true });
    expect(once.map((m) => m.displayName)).toEqual(["Ada", "Kari", "Mia"]);
    expect(applyMembersEvent(once, joined, { orgId: ACME, manage: true })).toBe(once);
  });

  it("an ownership transfer swaps the roles", () => {
    const transfer: OrgEvent = { type: "OwnershipTransferred", organizationId: ACME, newOwnerId: ME, oldOwnerId: ADMIN_ID };
    expect(applyMembersEvent(list(), transfer, { orgId: ACME, manage: true }).map((m) => m.role)).toEqual(["Admin", "Owner"]);
  });
});

// ---------------------------------------------------------------------------------------------
function organization(id: string, name: string, myRole: OrgRole | null): Organization {
  return {
    id,
    name,
    ownerId: ADMIN_ID,
    timeZoneId: "America/New_York",
    color: "#2F7FE0",
    myRole,
    memberJoinCode: myRole === "Member" ? null : "ABCD2345",
    memberJoinCodeExpiryUtc: myRole === "Member" ? null : "2026-11-01T00:00:00.000Z",
    adminJoinCode: myRole === "Member" ? null : "WXYZ6789",
    adminJoinCodeExpiryUtc: myRole === "Member" ? null : "2026-11-01T00:00:00.000Z",
  };
}

describe("org list", () => {
  it("OrganizationUpdated keeps my role and the join codes, re-sorts by name, never adds an unknown org", () => {
    const orgs = [organization(ACME, "Acme", "Admin"), organization(GLOBEX, "Globex", "Member")];
    const renamed = { ...organization(ACME, "Zeta", null), timeZoneId: "Europe/Oslo" };
    const result = applyOrgListEvent(orgs, { type: "OrganizationUpdated", organizationId: ACME, organization: renamed });
    expect(result.map((o) => o.name)).toEqual(["Globex", "Zeta"]);
    const zeta = result.find((o) => o.id === ACME)!;
    expect([zeta.myRole, zeta.memberJoinCode, zeta.adminJoinCode, zeta.timeZoneId]).toEqual(["Admin", "ABCD2345", "WXYZ6789", "Europe/Oslo"]);

    const stranger = organization("0e0e0e0e-0000-4000-8000-000000000000", "Stranger", null);
    expect(applyOrgListEvent(orgs, { type: "OrganizationUpdated", organizationId: stranger.id, organization: stranger })).toBe(orgs);
  });
});

describe("self changes", () => {
  it("are mine only: removed, left, deleted, my new role", () => {
    expect(selfChangeOf({ type: "MemberRemoved", organizationId: ACME, userId: ME.toUpperCase(), tasksDeleted: true }, ME)).toEqual({
      kind: "lost",
      orgId: ACME,
      reason: "removed",
    });
    expect(selfChangeOf({ type: "MemberRemoved", organizationId: ACME, userId: KARI, tasksDeleted: true }, ME)).toBeNull();
    expect(selfChangeOf({ type: "MemberLeft", organizationId: ACME, userId: ME }, ME)?.kind).toBe("lost");
    expect(selfChangeOf({ type: "OrganizationDeleted", organizationId: ACME }, ME)).toEqual({ kind: "lost", orgId: ACME, reason: "deleted" });
    expect(selfChangeOf({ type: "MemberRoleUpdated", organizationId: ACME, userId: ME, role: "Member" }, ME)).toEqual({
      kind: "role",
      orgId: ACME,
      role: "Member",
    });
    expect(selfChangeOf({ type: "MemberRoleUpdated", organizationId: ACME, userId: KARI, role: "Admin" }, ME)).toBeNull();
  });
});
