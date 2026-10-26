// src/stores/orgScheduleStore.ts — the organization schedule (3C): one org's tasks for the
// VIEWER's week (weekRange from datetime.ts: planners render in the viewer's zone, D5 — this is
// not an org-zone range), optionally filtered to one member (Owner/Admin; members only ever get
// their own tasks, Q6), and every change made in it.
//
// Race guards (same as taskStore's week):
// - request sequence: only the latest load writes (week, member filter or org switched mid-load);
// - org check: an answer for another org than the one shown is dropped;
// - mutation counter: a load that started before a change (or while one was in flight) may predate
//   it, so it is re-asked instead of overwriting the optimistic state;
// - session epoch: requests run in sessionBound() and the state resets when the session changes,
//   so nothing of one session reaches another (Undo checks the epoch too).
//
// Changes are optimistic (update, move, reassign, delete) and roll back with the server's message
// on failure; 403/409 also refetch (the server knows more: permissions, a stale view). Delete,
// cross-week moves and pastes offer Undo; Undo of a delete re-creates the task with its original
// assignees (when I may assign) through orgService. Overlaps never block (Q3); after a drag or a
// paste the toast mentions loaded tasks that share an assignee.
// After every successful change taskStore.syncPersonalCopy() keeps My planner in step (D7).
// Live task events (3G, applyLive) keep the schedule current; the echo of my own change is
// absorbed (upsert by id) and never makes a task jump while that change is still in flight.

import { defineStore } from "pinia";
import { ref, watch } from "vue";
import type { Task, TaskCapabilities } from "@/types";
import type { OrgTaskInput, SelectableMember } from "@/types/org";
import type { ToastAction } from "@/components/ui/types";
import { sessionBound, useAuthStore } from "./authStore";
import { useUIStore } from "./uiStore";
import { useTaskStore } from "./taskStore";
import { useOrgStore } from "./orgStore";
import { orgService } from "@/services/orgService";
import { useCurrentUserId } from "@/composables/useCurrentUser";
import { taskCapabilitiesFor } from "@/lib/orgPermissions";
import {
  assigneeIdsOf,
  formatNameList,
  matchesMemberFilter,
  overlapWarnings,
  sameIdSet,
  summarizeOverlapWarnings,
} from "@/lib/orgSchedule";
import { ownCategoryId } from "@/lib/taskClipboard";
import { readLastCategory } from "@/lib/lastCategory";
import { applyScheduleEvent, isTaskEvent, taskIdOf, type OrgEvent } from "@/lib/orgEvents";
import { apiErrorMessage, isBadRequest, isConflict, isForbidden, isNotFound, isSessionChangedError } from "@/lib/apiErrors";
import { displayTitle, formatMoveAnnouncement } from "@/lib/plannerFormat";
import {
  formatDate,
  toApiInstant,
  toDateKey,
  tryParseApiInstant,
  type InstantRange,
  type UtcIsoString,
} from "@/lib/datetime";

export const ORG_WEEK_ERROR_MESSAGE =
  "Couldn't load this week's schedule. Check your connection — what's on screen may be out of date.";

export const ORG_TOAST_KEYS = {
  add: "orgtask:add",
  update: (id: string) => `orgtask:update:${id}`,
  assignees: (id: string) => `orgtask:assignees:${id}`,
  delete: (id: string) => `orgtask:delete:${id}`,
} as const;

const sameId = (a: string | null | undefined, b: string | null | undefined) =>
  !!a && !!b && a.toLowerCase() === b.toLowerCase();

const canonicalStart = (start: string): UtcIsoString | null => {
  const ms = tryParseApiInstant(start);
  return ms === null ? null : toApiInstant(ms);
};

const shortTitle = (title: string) => {
  const full = displayTitle(title);
  return full.length > 40 ? `${full.slice(0, 39).trimEnd()}…` : full;
};

export interface OrgUpdateOptions {
  /** No toasts at all. */
  silent?: boolean;
  /** Action on the error toast of a 400 (e.g. "Edit"). */
  errorAction?: ToastAction;
}

export const useOrgScheduleStore = defineStore("orgSchedule", () => {
  const auth = useAuthStore();
  const meId = useCurrentUserId();

  /** The org whose schedule is loaded (null before the first load and after a session change). */
  const orgId = ref<string | null>(null);
  /** The viewer's week that was asked for (half-open, device zone). */
  const range = ref<InstantRange | null>(null);
  /** Owner/Admin member filter; null = everyone. */
  const memberId = ref<string | null>(null);
  const tasks = ref<Task[]>([]);
  const isLoading = ref(false);
  const error = ref<string | null>(null);

  // Request bookkeeping (per store instance; not reactive).
  let requestSeq = 0;
  /** Changes so far (optimistic ones count when applied and again when settled). */
  let mutations = 0;

  // Live events (3G) next to optimistic changes: my own changes echo back. An event for a task
  // with a change of mine still in flight is not applied when it disagrees with what is on screen
  // (it may be the echo of an older step: applying it would make the task jump back and forth);
  // the schedule is refetched once those changes settled instead. Tasks deleted here or by an
  // event never come back from a late event.
  /** Task id → number of my changes in flight. */
  const pendingChanges = new Map<string, number>();
  let reloadWhenSettled = false;
  const deletedIds = new Set<string>();
  const MAX_DELETED_IDS = 500;
  /** Bumped by reset(): a change of the previous session/org never touches the new bookkeeping. */
  let generation = 0;

  function beginChange(id: string): () => void {
    pendingChanges.set(id, (pendingChanges.get(id) ?? 0) + 1);
    const gen = generation;
    let done = false;
    return () => {
      if (done || gen !== generation) return;
      done = true;
      const left = (pendingChanges.get(id) ?? 1) - 1;
      if (left > 0) pendingChanges.set(id, left);
      else pendingChanges.delete(id);
      if (pendingChanges.size === 0 && reloadWhenSettled) {
        reloadWhenSettled = false;
        // After the change's own bookkeeping (it runs right after this), so the load isn't
        // mistaken for one that overlapped the change.
        void Promise.resolve().then(() => reload());
      }
    };
  }

  function rememberDeleted(id: string): void {
    deletedIds.add(id);
    if (deletedIds.size > MAX_DELETED_IDS) deletedIds.delete(deletedIds.values().next().value!);
  }

  function reset(): void {
    requestSeq += 1; // whatever is in flight belongs to the old session
    generation += 1;
    pendingChanges.clear();
    reloadWhenSettled = false;
    deletedIds.clear();
    orgId.value = null;
    range.value = null;
    memberId.value = null;
    tasks.value = [];
    isLoading.value = false;
    error.value = null;
  }
  // A session that ends or starts forgets everything of the old one.
  watch(() => auth.sessionEpoch, reset, { flush: "sync" });

  const isCurrentOrg = (id: string | null | undefined) => sameId(orgId.value, id);

  /**
   * Load `id`'s tasks starting in `r` (the viewer's week), for `member` (null = everyone; a member
   * gets their own tasks whatever is asked). Switching org clears the old org's tasks at once;
   * switching to a member filter hides the others at once (the answer follows).
   */
  async function load(id: string, r: InstantRange, member: string | null = null): Promise<void> {
    if (!auth.isAuthenticated) return;
    if (!isCurrentOrg(id)) tasks.value = [];
    else if (member) tasks.value = tasks.value.filter((t) => matchesMemberFilter(t, member));
    orgId.value = id;
    range.value = r;
    memberId.value = member;

    const seq = ++requestSeq;
    const mutationsAtStart = mutations;
    isLoading.value = true;
    error.value = null;
    try {
      const loaded = await sessionBound(() => orgService.getOrganizationTasks(id, r, member));
      if (seq !== requestSeq || !isCurrentOrg(id)) return; // a newer week/filter/org was asked for
      if (mutations !== mutationsAtStart) {
        // Changed while in flight: the answer may predate it. Keep the optimistic state, ask again.
        void load(id, r, member);
        return;
      }
      tasks.value = loaded;
    } catch (e) {
      if (seq !== requestSeq || isSessionChangedError(e)) return;
      console.error("Failed to load the org schedule:", e);
      error.value = ORG_WEEK_ERROR_MESSAGE;
    } finally {
      if (seq === requestSeq) isLoading.value = false;
    }
  }

  /** Re-run the current load (Retry, after a 403/409). */
  function reload(): Promise<void> {
    if (!orgId.value || !range.value) return Promise.resolve();
    return load(orgId.value, range.value, memberId.value);
  }

  function refreshAfterRejection(e: unknown): void {
    if (isConflict(e) || isForbidden(e)) void reload();
  }

  // ------------------------------------------------------------------ permissions
  /** The server's capabilities; computed from my role when absent (hub payloads). */
  function capabilitiesOf(task: Task): TaskCapabilities {
    return task.capabilities ?? taskCapabilitiesFor(useOrgStore().roleIn(task.organizationId), task, meId.value);
  }

  function orgNameOf(task: Pick<Task, "organizationId" | "organizationName">): string {
    return task.organizationName?.trim() || useOrgStore().orgById(task.organizationId)?.name || "this organization";
  }

  /** Why a member can't move/edit a task an admin assigned (Q1). */
  function readOnlyMessage(task: Task): string {
    return `Only an admin of ${orgNameOf(task)} can change this task.`;
  }

  // ------------------------------------------------------------------ local state
  function find(id: string): Task | undefined {
    return tasks.value.find((t) => t.id === id);
  }

  /** Insert/replace a task of the shown org, or drop it when it no longer matches the filter. */
  function putLocal(task: Task): void {
    if (!isCurrentOrg(task.organizationId)) return;
    const index = tasks.value.findIndex((t) => t.id === task.id);
    const keep = matchesMemberFilter(task, memberId.value);
    if (keep && index !== -1) tasks.value[index] = task;
    else if (keep) tasks.value.push(task);
    else if (index !== -1) tasks.value.splice(index, 1);
  }

  function removeLocal(id: string): void {
    const index = tasks.value.findIndex((t) => t.id === id);
    if (index !== -1) tasks.value.splice(index, 1);
  }

  function syncPersonal(task: Task): void {
    useTaskStore().syncPersonalCopy(task, meId.value);
  }

  /** What a toast says about overlaps of `task` with loaded tasks of the same people (or ""). */
  function warningText(task: Task): string {
    const warnings = overlapWarnings(
      { id: task.id, start: task.start, duration: task.duration, assigneeIds: assigneeIdsOf(task) },
      tasks.value
    );
    return summarizeOverlapWarnings(warnings, meId.value);
  }

  /** Mention overlaps without replacing a toast that has an action (Undo stays reachable). */
  function noteWarning(text: string): void {
    if (!text) return;
    const ui = useUIStore();
    if (ui.toast.isVisible && ui.toast.action) ui.announce(`${text}.`);
    else ui.showToast(text, "info", 5000);
  }

  /** A category of mine for a task created by me (org endpoints only take my own). */
  function ownCategoryFor(categoryId: string): string | null {
    return ownCategoryId(categoryId, useTaskStore().categories, readLastCategory());
  }

  // ------------------------------------------------------------------ changes
  /**
   * Save a task's title/start/duration/category (optimistic). Returns true on success. A 404
   * (deleted meanwhile) removes it; 403/409 refetch; every failure is toasted unless `silent`.
   */
  async function update(updated: Task, options: OrgUpdateOptions = {}): Promise<boolean> {
    const ui = useUIStore();
    const key = ORG_TOAST_KEYS.update(updated.id);
    const fail = (message: string, action?: ToastAction): false => {
      if (!options.silent) ui.showToast(message, "error", action ? 8000 : 4000, action ? { action, key } : { key });
      return false;
    };
    const org = updated.organizationId;
    if (!org) return false;
    if (!capabilitiesOf(updated).canEdit) return fail(readOnlyMessage(updated));
    const start = canonicalStart(updated.start);
    if (start === null) return fail("Please enter a valid date and start time.");
    const category = useTaskStore().getCategoryById(updated.categoryId);
    const next: Task = {
      ...updated,
      start,
      categoryName: category?.name ?? updated.categoryName,
      categoryColor: category?.color ?? updated.categoryColor,
    };

    const previous = find(updated.id);
    putLocal(next);
    mutations += 1;
    const settle = beginChange(next.id);
    try {
      await sessionBound(() =>
        orgService.updateOrganizationTask(org, next.id, {
          title: next.title,
          start: next.start,
          duration: next.duration,
          categoryId: next.categoryId,
        })
      );
    } catch (e) {
      if (isSessionChangedError(e)) return false;
      if (previous) putLocal(previous);
      else removeLocal(next.id);
      if (isNotFound(e)) {
        removeLocal(next.id);
        useTaskStore().removePersonalCopy(next.id);
        return fail("This task was deleted in the meantime.");
      }
      refreshAfterRejection(e);
      return fail(apiErrorMessage(e, "Couldn't save the task."), isBadRequest(e) ? options.errorAction : undefined);
    } finally {
      settle();
    }
    mutations += 1;
    syncPersonal(next);
    ui.dismissToast(key);
    return true;
  }

  /**
   * Save a drag/keyboard move. A move to another week (day on phones) toasts "Moved to …" with
   * Undo, which moves it back and shows its day again. Overlaps are mentioned, never refused.
   */
  async function move(
    updated: Task,
    original: Task,
    options: { announceDestination?: boolean; errorAction?: ToastAction } = {}
  ): Promise<boolean> {
    const ui = useUIStore();
    const ok = await update(updated, { errorAction: options.errorAction });
    if (!ok) return false;
    const warning = warningText(updated);
    if (!options.announceDestination) {
      noteWarning(warning);
      return true;
    }
    const epoch = auth.sessionEpoch;
    const moved = `Moved to ${formatDate(toDateKey(updated.start), "weekday")}`;
    ui.showToast(warning ? `${moved} · ${warning}` : moved, "success", 6000, {
      undo: true,
      action: {
        label: "Undo",
        onClick: () => {
          if (auth.sessionEpoch !== epoch) return;
          const current = find(updated.id) ?? updated;
          const back: Task = { ...current, start: original.start, duration: original.duration };
          void update(back).then((restored) => {
            if (!restored) return;
            ui.currentDate = toDateKey(original.start);
            ui.requestTaskFocus(original.id);
          });
        },
      },
    });
    return true;
  }

  /**
   * Replace the assignees (Owner/Admin, ≥ 1; optimistic). `people` names new assignees until the
   * next load. A task that leaves the member filter leaves the list.
   */
  async function setAssignees(task: Task, assigneeIds: string[], people: readonly SelectableMember[] = []): Promise<boolean> {
    const ui = useUIStore();
    const key = ORG_TOAST_KEYS.assignees(task.id);
    const org = task.organizationId;
    if (!org || assigneeIds.length === 0) return false;
    if (!capabilitiesOf(task).canReassign) {
      ui.showToast("Only the owner and admins can reassign tasks.", "error", 4000, { key });
      return false;
    }
    const previous = find(task.id) ?? task;
    const assignees = assigneeIds.map((id) => {
      const known = (previous.assignees ?? []).find((a) => sameId(a.userId, id));
      if (known) return known;
      const member = people.find((m) => sameId(m.userId, id));
      return { userId: id, displayName: member?.displayName ?? "", email: member?.userEmail ?? "" };
    });
    const next: Task = { ...previous, ...task, assignees };
    putLocal(next);
    mutations += 1;
    const settle = beginChange(task.id);
    try {
      await sessionBound(() => orgService.setTaskAssignees(org, task.id, assigneeIds));
    } catch (e) {
      if (isSessionChangedError(e)) return false;
      if (find(task.id) || isCurrentOrg(org)) putLocal(previous);
      refreshAfterRejection(e);
      ui.showToast(apiErrorMessage(e, "Couldn't change who the task is for."), "error", 4000, { key });
      return false;
    } finally {
      settle();
    }
    mutations += 1;
    syncPersonal(next);
    ui.dismissToast(key);
    return true;
  }

  /**
   * The editor's Save: the fields (when changed), then the assignees (when given and changed).
   * Resolves false when either part failed (toasted); the editor then stays open.
   */
  async function save(updated: Task, assigneeIds: string[] | null, people: readonly SelectableMember[] = []): Promise<boolean> {
    const current = find(updated.id) ?? updated;
    const fieldsChanged =
      current.title !== updated.title ||
      current.start !== updated.start ||
      Math.abs(current.duration - updated.duration) > 1e-9 ||
      current.categoryId !== updated.categoryId;
    // Saving an unchanged task still confirms it with the server (as the personal editor does).
    if (fieldsChanged || !assigneeIds) {
      if (!(await update(updated))) return false;
    }
    if (assigneeIds && !sameIdSet(assigneeIds, assigneeIdsOf(current))) {
      return setAssignees(find(updated.id) ?? updated, assigneeIds, people);
    }
    return true;
  }

  /**
   * Create an org task: for `assigneeIds` (Owner/Admin, `/tasks`) or for me (`null`,
   * `/tasks/personal`). Not optimistic (the server gives the id). Null on failure (toasted unless
   * `silent`).
   */
  async function create(
    org: string,
    input: OrgTaskInput,
    assigneeIds: string[] | null,
    options: { silent?: boolean } = {}
  ): Promise<Task | null> {
    const ui = useUIStore();
    const fail = (message: string): null => {
      if (!options.silent) ui.showToast(message, "error", 4000, { key: ORG_TOAST_KEYS.add });
      return null;
    };
    const start = canonicalStart(input.start);
    if (start === null) return fail("Please enter a valid date and start time.");
    const body: OrgTaskInput = { title: input.title, start, duration: input.duration, categoryId: input.categoryId };
    let created: Task;
    try {
      created = await sessionBound(() =>
        assigneeIds && assigneeIds.length > 0
          ? orgService.createOrganizationTask(org, { ...body, assigneeIds })
          : orgService.createOwnOrganizationTask(org, body)
      );
    } catch (e) {
      if (isSessionChangedError(e)) return null;
      refreshAfterRejection(e);
      return fail(apiErrorMessage(e, "Couldn't add the task."));
    }
    mutations += 1;
    putLocal(created);
    syncPersonal(created);
    ui.dismissToast(ORG_TOAST_KEYS.add);
    return created;
  }

  /**
   * Paste/duplicate into the schedule (§8 Q-C): create, then "Pasted “X”" with Undo (deletes just
   * this copy). Overlaps are mentioned, never refused (Q3).
   */
  async function createCopy(
    org: string,
    input: OrgTaskInput,
    assigneeIds: string[] | null,
    kind: "paste" | "duplicate"
  ): Promise<Task | null> {
    const ui = useUIStore();
    const epoch = auth.sessionEpoch;
    const created = await create(org, input, assigneeIds);
    if (!created) return null;

    const title = shortTitle(created.title);
    let message =
      kind === "paste" ? `Pasted “${title}”` : `Duplicated “${title}” to ${formatDate(created.start, "weekdayShort")}`;
    // Not on screen (the schedule is filtered to someone else): say who it went to.
    if (!matchesMemberFilter(created, memberId.value)) {
      const names = (created.assignees ?? []).map((a) => a.displayName || a.email).filter(Boolean);
      if (names.length > 0) message += ` for ${formatNameList(names)}`;
    }
    const warning = warningText(created);
    if (warning) message += ` · ${warning}`;
    ui.showToast(message, "success", 6000, {
      undo: true,
      action: {
        label: "Undo",
        onClick: () => {
          if (auth.sessionEpoch !== epoch) return;
          void remove(created.id, { undo: false, task: created });
        },
      },
    });
    ui.announce(formatMoveAnnouncement(created, kind === "paste" ? "Pasted" : "Duplicated"));
    return created;
  }

  /**
   * Delete (optimistic) with a "Task deleted" Undo toast. The server refusing restores it. Undo
   * waits for the DELETE, then re-creates the task with its original assignees when I may assign
   * (else as my own org task); it gets a new id.
   */
  async function remove(id: string, options: { undo?: boolean; task?: Task } = {}): Promise<boolean> {
    const ui = useUIStore();
    const original = find(id) ?? options.task;
    if (!original || !original.organizationId) return false;
    const caps = capabilitiesOf(original);
    if (!caps.canDelete) {
      ui.showToast(
        caps.canEdit ? "Only admins or the person who created this task can delete it." : readOnlyMessage(original),
        "info"
      );
      return false;
    }
    const org = original.organizationId;
    const index = tasks.value.findIndex((t) => t.id === id);
    if (index !== -1) tasks.value.splice(index, 1);
    mutations += 1;
    const settle = beginChange(id);

    const epoch = auth.sessionEpoch;
    const key = ORG_TOAST_KEYS.delete(id);
    const deleted: Promise<boolean> = sessionBound(() => orgService.deleteOrganizationTask(org, id)).then(
      () => {
        mutations += 1;
        rememberDeleted(id);
        settle();
        useTaskStore().removePersonalCopy(id);
        ui.dismissToast(key);
        return true;
      },
      (e: unknown) => {
        if (isSessionChangedError(e)) return false;
        console.error(e);
        if (index !== -1 && isCurrentOrg(org) && !find(id)) tasks.value.splice(Math.min(index, tasks.value.length), 0, original);
        settle();
        refreshAfterRejection(e);
        ui.showToast(apiErrorMessage(e, "Couldn't delete the task."), "error", 4000, { key });
        return false;
      }
    );

    if (options.undo ?? true) {
      ui.showToast("Task deleted", "info", 6000, {
        undo: true,
        action: {
          label: "Undo",
          onClick: () => {
            void deleted.then((ok) => {
              if (!ok || auth.sessionEpoch !== epoch) return;
              void restore(original);
            });
          },
        },
      });
    }
    return deleted;
  }

  /** Re-create a deleted task (Undo). */
  async function restore(original: Task): Promise<Task | null> {
    if (!original.organizationId) return null;
    const assigneeIds = capabilitiesOf(original).canReassign ? assigneeIdsOf(original) : [];
    const categoryId = ownCategoryFor(original.categoryId);
    if (!categoryId) {
      useUIStore().showToast("Add a category first.", "error");
      return null;
    }
    return create(
      original.organizationId,
      { title: original.title, start: original.start, duration: original.duration, categoryId },
      assigneeIds.length > 0 ? assigneeIds : null
    );
  }

  // ------------------------------------------------------------------ live events (3G)
  /**
   * A task event from the organization hub (useOrgLive). Applied when it is about the shown org
   * (lib/orgEvents applyScheduleEvent: week, member filter, members see only their own tasks);
   * held back while a change of mine to that task is in flight and the event disagrees with the
   * screen (refetched once it settled); ignored for a task deleted meanwhile.
   */
  function applyLive(event: OrgEvent): void {
    if (!orgId.value || !isTaskEvent(event) || !isCurrentOrg(event.organizationId)) return;
    const id = taskIdOf(event)!;
    if (event.type !== "TaskDeleted" && deletedIds.has(id)) return;
    const viewer = { meId: meId.value, role: useOrgStore().roleIn(orgId.value) };
    const next = applyScheduleEvent(
      { orgId: orgId.value, range: range.value, memberId: memberId.value, tasks: tasks.value },
      event,
      viewer
    );
    if (event.type === "TaskDeleted") rememberDeleted(id);
    if (next === tasks.value) return;
    if (pendingChanges.has(id)) {
      reloadWhenSettled = true;
      return;
    }
    tasks.value = next as Task[];
    mutations += 1; // a load in flight may predate this event: it is asked again
  }

  return {
    orgId,
    range,
    memberId,
    tasks,
    isLoading,
    error,
    load,
    reload,
    reset,
    applyLive,
    capabilitiesOf,
    readOnlyMessage,
    update,
    move,
    setAssignees,
    save,
    create,
    createCopy,
    remove,
    restore,
  };
});
