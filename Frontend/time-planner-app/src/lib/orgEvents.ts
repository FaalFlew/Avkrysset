// src/lib/orgEvents.ts — the real-time organization events (docs/plans/organizations-phase3.md §3,
// as clarified by the 3F notes) and pure reducers that apply them to each slice of client state:
// the org list, an org's schedule, My planner, the board and the members list.
//
// Rules every reducer follows:
// - Idempotent by id: applying the same event twice (or the echo of my own change, which the hub
//   sends back to me too) gives the same state as applying it once. Nothing is ever duplicated.
// - Unchanged → the SAME reference, so a caller can tell "nothing to do" from "changed" (stores use
//   that to skip writes and to decide whether an event disagrees with a change still in flight).
// - An event for another organization than the slice's is ignored.
// - Hub payloads carry no viewer-specific data: tasks have no capabilities (filled in from my role,
//   = the server's TaskCapabilities.For) and OrganizationUpdated has no role or join codes (the
//   known ones are kept).

import type { Task } from "@/types";
import type { Issue, IssueBoard, IssuePanel, Membership, OrgRole, Organization } from "@/types/org";
import { compareInstants, isInRange, type InstantRange } from "@/lib/datetime";
import { taskCapabilitiesFor } from "@/lib/orgPermissions";
import { isAssignedTo, matchesMemberFilter } from "@/lib/orgSchedule";
import { findIssue, findPanel, isScheduled, removeIssue, removePanel, upsertIssue, upsertPanel } from "@/lib/board";

// ---------------------------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------------------------

export type OrgEvent =
  | { type: "TaskCreated" | "TaskUpdated"; organizationId: string; task: Task }
  | { type: "TaskDeleted"; organizationId: string; taskId: string }
  | { type: "IssueCreated" | "IssueUpdated"; organizationId: string; issue: Issue }
  | { type: "IssueDeleted"; organizationId: string; panelId: string; issueId: string }
  | { type: "IssueMoved"; organizationId: string; issueId: string; oldPanelId: string; newPanelId: string }
  | { type: "PanelCreated" | "PanelUpdated"; organizationId: string; panel: IssuePanel }
  | { type: "PanelDeleted"; organizationId: string; panelId: string }
  /** `organization.myRole` and the join codes are null (one payload for every member). */
  | { type: "OrganizationUpdated"; organizationId: string; organization: Organization }
  | { type: "OrganizationDeleted"; organizationId: string }
  | { type: "MemberJoined" | "MemberSettingsUpdated"; organizationId: string; membership: Membership }
  | { type: "MemberLeft"; organizationId: string; userId: string }
  /** Arrives AFTER the TaskDeleted/TaskUpdated events of the removal (3F note 6). */
  | { type: "MemberRemoved"; organizationId: string; userId: string; tasksDeleted: boolean }
  | { type: "MemberRoleUpdated"; organizationId: string; userId: string; role: OrgRole }
  | { type: "OwnershipTransferred"; organizationId: string; newOwnerId: string; oldOwnerId: string }
  /** Owner/Admin: the org's pending invitations changed; refetch them. */
  | { type: "InvitationsChanged"; organizationId: string }
  /** My invitation inbox changed; refetch it. */
  | { type: "MyInvitationsChanged" };

export type OrgEventType = OrgEvent["type"];

/** Every hub method the client listens to (the event names are the SignalR method names). */
export const ORG_EVENT_TYPES: readonly OrgEventType[] = [
  "TaskCreated",
  "TaskUpdated",
  "TaskDeleted",
  "IssueCreated",
  "IssueUpdated",
  "IssueDeleted",
  "IssueMoved",
  "PanelCreated",
  "PanelUpdated",
  "PanelDeleted",
  "OrganizationUpdated",
  "OrganizationDeleted",
  "MemberJoined",
  "MemberLeft",
  "MemberRemoved",
  "MemberRoleUpdated",
  "MemberSettingsUpdated",
  "OwnershipTransferred",
  "InvitationsChanged",
  "MyInvitationsChanged",
];

type TaskEvent = Extract<OrgEvent, { type: "TaskCreated" | "TaskUpdated" | "TaskDeleted" }>;

const sameId = (a: string | null | undefined, b: string | null | undefined) =>
  !!a && !!b && a.toLowerCase() === b.toLowerCase();

const isAdminOrOwner = (role: OrgRole | null | undefined) => role === "Owner" || role === "Admin";

/** The organization an event is about (null for my personal inbox). */
export function eventOrgId(event: OrgEvent): string | null {
  return event.type === "MyInvitationsChanged" ? null : event.organizationId;
}

export function isTaskEvent(event: OrgEvent): event is TaskEvent {
  return event.type === "TaskCreated" || event.type === "TaskUpdated" || event.type === "TaskDeleted";
}

/** The task a task event is about. */
export function taskIdOf(event: OrgEvent): string | null {
  if (event.type === "TaskCreated" || event.type === "TaskUpdated") return event.task.id;
  if (event.type === "TaskDeleted") return event.taskId;
  return null;
}

/** The issue an issue event is about. */
export function issueIdOf(event: OrgEvent): string | null {
  if (event.type === "IssueCreated" || event.type === "IssueUpdated") return event.issue.id;
  if (event.type === "IssueDeleted" || event.type === "IssueMoved") return event.issueId;
  return null;
}

/** Who is looking: my user id and my role in the event's organization. */
export interface Viewer {
  meId: string | null;
  role: OrgRole | null;
}

// ---------------------------------------------------------------------------------------------
// Me: removed, left, org deleted, my role changed
// ---------------------------------------------------------------------------------------------

export type SelfChange =
  | { kind: "lost"; orgId: string; reason: "removed" | "left" | "deleted" }
  | { kind: "role"; orgId: string; role: OrgRole };

/** What the event means for me, or null when it is about someone else. */
export function selfChangeOf(event: OrgEvent, meId: string | null): SelfChange | null {
  switch (event.type) {
    case "OrganizationDeleted":
      return { kind: "lost", orgId: event.organizationId, reason: "deleted" };
    case "MemberLeft":
      return sameId(event.userId, meId) ? { kind: "lost", orgId: event.organizationId, reason: "left" } : null;
    case "MemberRemoved":
      return sameId(event.userId, meId) ? { kind: "lost", orgId: event.organizationId, reason: "removed" } : null;
    case "MemberRoleUpdated":
      return sameId(event.userId, meId) ? { kind: "role", orgId: event.organizationId, role: event.role } : null;
    default:
      return null;
  }
}

/**
 * The toast for a lost membership. Leaving and deleting can only be my own doing (here or in
 * another tab): those read like the page's own confirmation, so an echo that beats the page's
 * request reads the same.
 */
export function lostMembershipMessage(
  reason: "removed" | "left" | "deleted",
  orgName: string | null | undefined,
  myRole: OrgRole | null
): string {
  const name = orgName?.trim() || "the organization";
  if (reason === "removed") return `You were removed from ${name}.`;
  if (reason === "left") return `You left ${name}.`;
  return myRole === "Owner" ? `Deleted ${name}.` : `${name} was deleted.`;
}

/** The toast for my new role ("You're now an admin of Acme."). */
export function roleChangedMessage(role: OrgRole, orgName: string | null | undefined): string {
  const name = orgName?.trim() || "the organization";
  if (role === "Owner") return `You're now the owner of ${name}.`;
  return role === "Admin" ? `You're now an admin of ${name}.` : `You're now a member of ${name}.`;
}

// ---------------------------------------------------------------------------------------------
// Org list (orgStore.orgs; my role and self changes go through the store's own actions)
// ---------------------------------------------------------------------------------------------

const byName = (a: Organization, b: Organization) =>
  a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * OrganizationUpdated (name, zone, colour, owner — never my role or the codes) and
 * OwnershipTransferred (the owner id) for an org I list. Orgs I don't list are never added.
 */
export function applyOrgListEvent(orgs: readonly Organization[], event: OrgEvent): readonly Organization[] {
  if (event.type !== "OrganizationUpdated" && event.type !== "OwnershipTransferred") return orgs;
  const index = orgs.findIndex((o) => sameId(o.id, event.organizationId));
  if (index === -1) return orgs;
  const known = orgs[index]!;
  const next: Organization =
    event.type === "OrganizationUpdated"
      ? {
          ...known,
          name: event.organization.name || known.name,
          timeZoneId: event.organization.timeZoneId || known.timeZoneId,
          color: event.organization.color || known.color,
          ownerId: event.organization.ownerId || known.ownerId,
        }
      : { ...known, ownerId: event.newOwnerId };
  if (
    next.name === known.name &&
    next.timeZoneId === known.timeZoneId &&
    next.color === known.color &&
    next.ownerId === known.ownerId
  ) {
    return orgs;
  }
  const result = [...orgs];
  result[index] = next;
  return result.sort(byName);
}

// ---------------------------------------------------------------------------------------------
// Tasks: an org's schedule and My planner
// ---------------------------------------------------------------------------------------------

/** A hub task with the capabilities the server would give me (hub payloads have none). */
export function liveTask(task: Task, viewer: Viewer): Task {
  return task.capabilities ? task : { ...task, capabilities: taskCapabilitiesFor(viewer.role, task, viewer.meId) };
}

function samePeople(a: Task["assignees"], b: Task["assignees"]): boolean {
  const left = a ?? [];
  const right = b ?? [];
  return (
    left.length === right.length &&
    left.every(
      (p, i) => sameId(p.userId, right[i]!.userId) && p.displayName === right[i]!.displayName && p.email === right[i]!.email
    )
  );
}

/** Same task, field by field (what a block, the editor and the permissions read). */
export function sameTask(a: Task, b: Task): boolean {
  return (
    a.id === b.id &&
    a.title === b.title &&
    compareInstants(a.start, b.start) === 0 &&
    Math.abs(a.duration - b.duration) < 1e-9 &&
    a.categoryId === b.categoryId &&
    a.categoryName === b.categoryName &&
    a.categoryColor === b.categoryColor &&
    (a.organizationId ?? null) === (b.organizationId ?? null) &&
    (a.organizationName ?? null) === (b.organizationName ?? null) &&
    samePeople(a.assignees, b.assignees) &&
    sameId(a.createdBy?.userId ?? "-", b.createdBy?.userId ?? "-") &&
    (a.createdBy?.displayName ?? "") === (b.createdBy?.displayName ?? "") &&
    !!a.capabilities === !!b.capabilities &&
    (!a.capabilities ||
      (a.capabilities.canEdit === b.capabilities!.canEdit &&
        a.capabilities.canDelete === b.capabilities!.canDelete &&
        a.capabilities.canReassign === b.capabilities!.canReassign))
  );
}

function upsertTask(tasks: readonly Task[], task: Task): readonly Task[] {
  const index = tasks.findIndex((t) => t.id === task.id);
  if (index !== -1 && sameTask(tasks[index]!, task)) return tasks;
  const next = [...tasks];
  if (index === -1) next.push(task);
  else next[index] = task;
  return next;
}

function withoutTask(tasks: readonly Task[], taskId: string): readonly Task[] {
  return tasks.some((t) => t.id === taskId) ? tasks.filter((t) => t.id !== taskId) : tasks;
}

/** What orgScheduleStore shows: one org's tasks starting in the viewer's week, maybe for one member. */
export interface ScheduleSlice {
  orgId: string | null;
  /** The viewer's week (half-open, device zone) that was loaded. */
  range: InstantRange | null;
  /** Owner/Admin member filter; null = everyone. */
  memberId: string | null;
  tasks: readonly Task[];
}

/**
 * A task event on an org's schedule. A task stays (inserted or replaced) only while it starts in
 * the loaded week, matches the member filter and is one I may see: Owner/Admin see every task,
 * members only the ones assigned to them (Q6) — so a member who was just unassigned (they get
 * that TaskUpdated too, 3F note 5) loses it. TaskDeleted removes it.
 */
export function applyScheduleEvent(slice: ScheduleSlice, event: OrgEvent, viewer: Viewer): readonly Task[] {
  if (!slice.orgId || !isTaskEvent(event) || !sameId(event.organizationId, slice.orgId)) return slice.tasks;
  if (event.type === "TaskDeleted") return withoutTask(slice.tasks, event.taskId);
  const task = liveTask(event.task, viewer);
  const visible =
    !!slice.range &&
    isInRange(task.start, slice.range) &&
    matchesMemberFilter(task, slice.memberId) &&
    (isAdminOrOwner(viewer.role) || isAssignedTo(task, viewer.meId));
  return visible ? upsertTask(slice.tasks, task) : withoutTask(slice.tasks, task.id);
}

/**
 * What a task event means for My planner (D7), applied by taskStore.syncPersonalCopy (3C): it
 * keeps the task while I'm an assignee and it starts in the loaded week (and in the Today list
 * when it starts that day), and removes it otherwise — so "no longer listing me" removes it and
 * a task created for me in the loaded week appears.
 */
export type PersonalPlannerChange = { kind: "sync"; task: Task } | { kind: "remove"; taskId: string } | null;

export function personalPlannerChange(event: OrgEvent, viewer: Viewer): PersonalPlannerChange {
  if (event.type === "TaskCreated" || event.type === "TaskUpdated") return { kind: "sync", task: liveTask(event.task, viewer) };
  if (event.type === "TaskDeleted") return { kind: "remove", taskId: event.taskId };
  return null;
}

// ---------------------------------------------------------------------------------------------
// Board
// ---------------------------------------------------------------------------------------------

function sameIssue(a: Issue, b: Issue): boolean {
  return (
    a.id.toLowerCase() === b.id.toLowerCase() &&
    a.title === b.title &&
    (a.notes ?? null) === (b.notes ?? null) &&
    a.categoryId === b.categoryId &&
    a.categoryName === b.categoryName &&
    a.categoryColor === b.categoryColor &&
    sameId(a.issuePanelId, b.issuePanelId) &&
    (a.convertedToTaskId ?? null)?.toLowerCase() === (b.convertedToTaskId ?? null)?.toLowerCase() &&
    (a.createdOnUtc ?? null) === (b.createdOnUtc ?? null)
  );
}

/**
 * A board event. Promoted issues (IssueUpdated with `convertedToTaskId`, 3F note 7) leave the
 * board unless "Show scheduled" is on, where they keep a read-only "Scheduled" badge.
 */
export function applyBoardEvent(
  board: IssueBoard | null,
  event: OrgEvent,
  options: { includeScheduled: boolean }
): IssueBoard | null {
  if (!board || eventOrgId(event) === null || !sameId(eventOrgId(event), board.organizationId)) return board;
  switch (event.type) {
    case "IssueCreated":
    case "IssueUpdated": {
      const issue = event.issue;
      if (isScheduled(issue) && !options.includeScheduled) return removeIssue(board, issue.id);
      const found = findIssue(board, issue.id);
      if (found && sameIssue(found.issue, issue)) return board;
      return upsertIssue(board, issue);
    }
    case "IssueDeleted":
      return removeIssue(board, event.issueId);
    case "IssueMoved": {
      const found = findIssue(board, event.issueId);
      if (!found || sameId(found.panel.id, event.newPanelId)) return board;
      // An unknown target panel (the board is behind): upsertIssue only takes it off its old one.
      return upsertIssue(board, { ...found.issue, issuePanelId: event.newPanelId });
    }
    case "PanelCreated":
    case "PanelUpdated": {
      const known = findPanel(board, event.panel.id);
      if (known && known.name === event.panel.name) return board;
      return upsertPanel(board, event.panel);
    }
    case "PanelDeleted":
      return removePanel(board, event.panelId);
    default:
      return board;
  }
}

// ---------------------------------------------------------------------------------------------
// Members (the Members page of one org)
// ---------------------------------------------------------------------------------------------

const memberName = (m: Membership) => m.displayName || m.userEmail;

function sameMembership(a: Membership, b: Membership): boolean {
  return (
    sameId(a.userId, b.userId) &&
    a.membershipId === b.membershipId &&
    a.displayName === b.displayName &&
    a.userEmail === b.userEmail &&
    a.role === b.role &&
    a.status === b.status &&
    (a.statusMessage ?? null) === (b.statusMessage ?? null)
  );
}

function patchMembers(
  members: readonly Membership[],
  userId: string,
  patch: (m: Membership) => Membership | null
): readonly Membership[] {
  const index = members.findIndex((m) => sameId(m.userId, userId));
  if (index === -1) return members;
  const next = patch(members[index]!);
  if (next && sameMembership(next, members[index]!)) return members;
  const result = [...members];
  if (next) result[index] = next;
  else result.splice(index, 1);
  return result;
}

/**
 * A member event on the Members page. `manage` (Owner/Admin) lists former members too, so someone
 * who left or was removed stays as Left/Removed; members only see active members, so the row goes.
 * A new member is inserted by name (the server's order) without reordering the others.
 */
export function applyMembersEvent(
  members: readonly Membership[],
  event: OrgEvent,
  options: { orgId: string | null; manage: boolean }
): readonly Membership[] {
  if (!options.orgId || eventOrgId(event) === null || !sameId(eventOrgId(event), options.orgId)) return members;
  switch (event.type) {
    case "MemberJoined": {
      const joined = event.membership;
      if (members.some((m) => sameId(m.userId, joined.userId))) return patchMembers(members, joined.userId, () => joined);
      const result = [...members];
      const at = result.findIndex(
        (m) => memberName(m).localeCompare(memberName(joined), undefined, { sensitivity: "base" }) > 0
      );
      result.splice(at === -1 ? result.length : at, 0, joined);
      return result;
    }
    case "MemberSettingsUpdated":
      return patchMembers(members, event.membership.userId, (m) => ({
        ...m,
        displayName: event.membership.displayName || m.displayName,
        statusMessage: event.membership.statusMessage,
      }));
    case "MemberLeft":
    case "MemberRemoved": {
      const status = event.type === "MemberLeft" ? "Left" : "Removed";
      return patchMembers(members, event.userId, (m) => (options.manage ? { ...m, status } : null));
    }
    case "MemberRoleUpdated":
      return patchMembers(members, event.userId, (m) => ({ ...m, role: event.role }));
    case "OwnershipTransferred": {
      const withOwner = patchMembers(members, event.newOwnerId, (m) => ({ ...m, role: "Owner" }));
      return patchMembers(withOwner, event.oldOwnerId, (m) => ({ ...m, role: "Admin" }));
    }
    default:
      return members;
  }
}
