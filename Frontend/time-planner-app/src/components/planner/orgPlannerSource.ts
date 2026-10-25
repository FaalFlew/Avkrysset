// src/components/planner/orgPlannerSource.ts — the PlannerSource of an organization's schedule
// (see plannerSource.ts). Tasks and changes go through orgScheduleStore; the grid renders in the
// viewer's zone like My planner (D5).
// - Never blocks overlaps (Q3); `warningsOf` = loaded tasks that share an assignee.
// - Permissions: the server's capabilities, else TaskCapabilities.For (orgPermissions.ts). A member
//   can't move, resize or delete a task an admin assigned (Q1).
// - New tasks open the editor in org mode: the assignee picker (Owner/Admin) preselects the member
//   the schedule is filtered to, else me; members create for themselves.
// - Copy/paste/duplicate create org tasks in this org (§8 Q-C).

import type { PlannerSource } from "./plannerSource";
import type { EditorTarget } from "@/composables/useTaskEditor";
import { useTaskEditor } from "@/composables/useTaskEditor";
import { useCurrentUserId } from "@/composables/useCurrentUser";
import { useOrgScheduleStore } from "@/stores/orgScheduleStore";
import { useOrgStore } from "@/stores/orgStore";
import { useClipboardStore } from "@/stores/clipboardStore";
import { assigneeBadge, assigneeIdsOf, overlapWarnings } from "@/lib/orgSchedule";
import type { OrgPasteContext } from "@/lib/taskClipboard";
import { OTHER_COLOR } from "@/lib/categoryPalette";

const sameId = (a: string | null | undefined, b: string | null | undefined) =>
  !!a && !!b && a.toLowerCase() === b.toLowerCase();

/**
 * Who a paste/duplicate into `orgId`'s schedule is for (taskClipboard.resolveOrgPasteAssignees):
 * my role, me, the schedule's member filter, the org's active members when loaded.
 */
export function orgPasteContext(orgId: string): OrgPasteContext {
  const store = useOrgScheduleStore();
  const orgStore = useOrgStore();
  return {
    orgId,
    role: orgStore.roleIn(orgId),
    meId: useCurrentUserId().value,
    filterMemberId: sameId(store.orgId, orgId) ? store.memberId : null,
    activeMemberIds: orgStore.selectable[orgId]?.map((m) => m.userId) ?? null,
  };
}

export function createOrgPlannerSource(orgId: string): PlannerSource {
  const store = useOrgScheduleStore();
  const clipboard = useClipboardStore();
  const editor = useTaskEditor();
  const meId = useCurrentUserId();

  /** Only this org's tasks (the store may still hold another org's for a moment). */
  const tasks = () => (sameId(store.orgId, orgId) ? store.tasks : []);
  const target = (defaultAssigneeIds: string[]): EditorTarget => ({ kind: "org", orgId, defaultAssigneeIds });
  const defaultAssignees = (): string[] => {
    if (store.memberId && sameId(store.orgId, orgId)) return [store.memberId];
    return meId.value ? [meId.value] : [];
  };
  const pasteContext = () => orgPasteContext(orgId);

  return {
    kind: "org",
    orgId,
    tasks,
    isLoading: () => store.isLoading,
    getTaskById: (id) => tasks().find((t) => t.id === id),
    // The task's own category (the creator's, possibly another admin's).
    categoryOf: (task) => ({ name: task.categoryName, color: task.categoryColor || OTHER_COLOR }),
    canEdit: (task) => store.capabilitiesOf(task).canEdit,
    canDelete: (task) => store.capabilitiesOf(task).canDelete,
    conflictOf: () => undefined,
    warningsOf: (task) =>
      overlapWarnings(
        { id: task.id, start: task.start, duration: task.duration, assigneeIds: assigneeIdsOf(task) },
        tasks()
      ).map((w) => w.task),
    readOnlyMessage: (task) => store.readOnlyMessage(task),
    orgNameOf: () => null,
    peopleOf: (task) => assigneeBadge(task, meId.value),
    copyNote: () => undefined,
    move: (task, original, options) => store.move(task, original, options),
    remove: (id) => store.remove(id),
    openCreate: (options) => editor.openCreate({ ...options, target: target(defaultAssignees()) }),
    openEdit: (task, anchor) => editor.openEdit(task, anchor ?? null, { target: target(assigneeIdsOf(task)) }),
    copy: (task, options) => void clipboard.copy(task, options),
    paste: (start) => clipboard.pasteToOrg(start, pasteContext()),
    duplicate: (task, days) => clipboard.duplicateInOrg(task, days, pasteContext()),
  };
}
