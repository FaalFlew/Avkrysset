// src/stores/issueBoardStore.ts — the board (panels + issues) of the organization being viewed
// (docs/plans/organizations-phase3.md §5 3D, contracts §2.6).
//
// Moves and deletes are optimistic: the card changes at once and the request follows.
//   network / 5xx / 403 → rollback + toast
//   404 (move)          → the issue (or its target panel) is gone: remove it + toast, then refetch
//   404 (delete)        → already gone: removed, no error (3A contract)
//   409                 → the server knows better (converted, moved): rollback + toast, then refetch
// Panel and issue edits, creates and promotes wait for the server and throw to the caller, which
// shows the message inline (apiErrorMessage); 404/409 refetch the board first so it stays right.
//
// Race guards (like taskStore's week): every answer is checked against the session epoch and the
// org it was asked for, so a late answer after an org switch or a logout is dropped; a board load
// that overlapped a local change is not applied (it may predate it) and is asked again once no
// change is in flight. One change per issue at a time (`busy`).

import { defineStore } from "pinia";
import { sessionBound, useAuthStore } from "./authStore";
import { useOrgStore } from "./orgStore";
import { useTaskStore } from "./taskStore";
import { useUIStore } from "./uiStore";
import { orgService } from "@/services/orgService";
import { apiErrorMessage, httpStatus, isSessionChangedError } from "@/lib/apiErrors";
import {
  findIssue,
  findPanel,
  isScheduled,
  markScheduled,
  moveIssue as moveOnBoard,
  removeIssue,
  removePanel,
  restoreCategoryId,
  restorePanel,
  upsertIssue,
  upsertPanel,
  withoutScheduled,
} from "@/lib/board";
import { displayTitle } from "@/lib/plannerFormat";
import { applyBoardEvent, eventOrgId, issueIdOf, type OrgEvent } from "@/lib/orgEvents";
import type { Task } from "@/types";
import type { Issue, IssueBoard, IssueBoardPanel, IssueInput, IssuePanel, PromoteIssueInput } from "@/types/org";

export const BOARD_LOAD_ERROR = "Couldn't load the board.";

/** Panels and issues a live event took off the board, and why. */
export interface LiveRemoval {
  panels: { id: string; name: string }[];
  issues: { id: string; title: string; reason: "deleted" | "scheduled" }[];
}

function liveRemovalOf(before: IssueBoard, after: IssueBoard, event: OrgEvent): LiveRemoval | null {
  const panels = before.panels.filter((p) => !findPanel(after, p.id)).map((p) => ({ id: p.id, name: p.name }));
  const reason = event.type === "IssueUpdated" && event.issue.convertedToTaskId ? "scheduled" : "deleted";
  const issues = before.panels
    .flatMap((p) => p.issues)
    .filter((i) => !findIssue(after, i.id))
    .map((i) => ({ id: i.id, title: i.title, reason: reason as LiveRemoval["issues"][number]["reason"] }));
  return panels.length > 0 || issues.length > 0 ? { panels, issues } : null;
}
const ISSUE_GONE = "That issue no longer exists.";

const sameId = (a: string | null | undefined, b: string | null | undefined) =>
  !!a && !!b && a.toLowerCase() === b.toLowerCase();

const quoted = (title: string) => `“${displayTitle(title, "Untitled issue")}”`;

// Request bookkeeping (not reactive). `generation` changes on every reset, so a change that was
// in flight for a previous org/session never touches the counters of the current one.
let generation = 0;
let loadSeq = 0;
/** Bumped when a local change starts and when it settles. */
let mutations = 0;
let inFlight = 0;
let reloadWhenIdle = false;

export const useIssueBoardStore = defineStore("issueBoard", {
  state: () => ({
    /** The org whose board this is (null before open). */
    orgId: null as string | null,
    /** The session epoch the state belongs to. */
    epoch: -1,
    board: null as IssueBoard | null,
    /** "Show scheduled": also list converted issues (read-only, with a badge). Off by default (§8 Q-D). */
    includeScheduled: false,
    isLoading: false,
    loadError: null as string | null,
    /** Issues with a change in flight. */
    busy: {} as Record<string, true>,
    /**
     * What the last live event took off the board (someone else deleted a panel or an issue, or
     * scheduled an issue while "Show scheduled" is off): open dialogs for those close (the view).
     */
    lastLiveRemoval: null as LiveRemoval | null,
  }),

  getters: {
    panels: (state): IssueBoardPanel[] => state.board?.panels ?? [],
    isBusy:
      (state) =>
      (issueId: string): boolean =>
        !!state.busy[issueId.toLowerCase()],
  },

  actions: {
    /** Forget everything (another org, or the session changed). */
    reset() {
      generation += 1;
      loadSeq += 1;
      inFlight = 0;
      reloadWhenIdle = false;
      this.orgId = null;
      this.epoch = useAuthStore().sessionEpoch;
      this.board = null;
      this.includeScheduled = false;
      this.isLoading = false;
      this.loadError = null;
      this.busy = {};
      this.lastLiveRemoval = null;
    },

    /** Show `orgId`'s board: keeps a cached board of the same org (and session) while it refreshes. */
    open(orgId: string): Promise<void> {
      const auth = useAuthStore();
      if (!sameId(this.orgId, orgId) || this.epoch !== auth.sessionEpoch) {
        this.reset();
        this.orgId = orgId;
      }
      return this.load();
    },

    /** The answer of a request made for (`orgId`, `epoch`) still belongs here. */
    isCurrent(orgId: string, epoch: number): boolean {
      return useAuthStore().sessionEpoch === epoch && this.epoch === epoch && sameId(this.orgId, orgId);
    },

    /** (Re)load the board. Never throws; failures set `loadError` (the view shows Retry). */
    async load(): Promise<void> {
      const orgId = this.orgId;
      if (!orgId) return;
      const epoch = this.epoch;
      const seq = ++loadSeq;
      const mutationsAtStart = mutations;
      const includeScheduled = this.includeScheduled;
      this.isLoading = true;
      try {
        const result = await sessionBound(() => orgService.getIssueBoard(orgId, { includeScheduled }));
        if (seq !== loadSeq || !this.isCurrent(orgId, epoch)) return;
        if (inFlight > 0) {
          // A change is still on its way: this answer may not contain it. Ask again afterwards.
          reloadWhenIdle = true;
          return;
        }
        if (mutations !== mutationsAtStart) {
          void this.load();
          return;
        }
        this.board = this.includeScheduled ? result : withoutScheduled(result);
        this.loadError = null;
      } catch (error) {
        if (isSessionChangedError(error) || seq !== loadSeq || !this.isCurrent(orgId, epoch)) return;
        this.loadError = apiErrorMessage(error, BOARD_LOAD_ERROR);
        // Not a member (any more): the membership re-check sends OrgLayout back to /orgs.
        if (httpStatus(error) === 404) void useOrgStore().refreshMembership(orgId);
      } finally {
        if (seq === loadSeq && this.isCurrent(orgId, epoch)) this.isLoading = false;
      }
    },

    /** "Show scheduled". Turning it off hides converted issues at once; both directions refetch. */
    setIncludeScheduled(value: boolean): Promise<void> {
      if (this.includeScheduled === value) return Promise.resolve();
      this.includeScheduled = value;
      if (!value && this.board) this.board = withoutScheduled(this.board);
      return this.load();
    },

    // ------------------------------------------------------------------ bookkeeping

    /** Start a local change; returns the function that ends it (refetch = load once it settled). */
    beginChange(issueId: string | null): (refetch?: boolean) => void {
      const gen = generation;
      const key = issueId?.toLowerCase() ?? null;
      mutations += 1;
      inFlight += 1;
      if (key) this.busy = { ...this.busy, [key]: true };
      return (refetch = false) => {
        if (gen !== generation) return; // reset meanwhile (other org / session)
        mutations += 1;
        inFlight = Math.max(0, inFlight - 1);
        if (key) {
          const busy = { ...this.busy };
          delete busy[key];
          this.busy = busy;
        }
        if (refetch) reloadWhenIdle = true;
        if (inFlight === 0 && reloadWhenIdle) {
          reloadWhenIdle = false;
          void this.load();
        }
      };
    },

    // ------------------------------------------------------------------ issues

    /**
     * Move an issue to another panel (drag, the card's "Move to…" menu, or M). Resolves true when
     * the server accepted it. `undoable` (default) offers Undo in the success toast; `afterUndo`
     * runs once that Undo settled (the view puts focus back on the card).
     */
    async moveIssue(
      issueId: string,
      toPanelId: string,
      options: { undoable?: boolean; afterUndo?: (ok: boolean) => void } = {}
    ): Promise<boolean> {
      const orgId = this.orgId;
      const epoch = this.epoch;
      if (!orgId || !this.board || this.isBusy(issueId)) return false;
      const move = moveOnBoard(this.board, issueId, toPanelId);
      if (!move) return false;
      const ui = useUIStore();
      const fromName = findPanel(this.board, move.fromPanelId)?.name ?? "";
      const toName = findPanel(this.board, move.toPanelId)?.name ?? "";

      this.board = move.board;
      const end = this.beginChange(issueId);
      let refetch = false;
      try {
        await sessionBound(() => orgService.moveIssue(orgId, move.issue.id, move.toPanelId));
      } catch (error) {
        if (isSessionChangedError(error) || !this.isCurrent(orgId, epoch)) return false;
        const status = httpStatus(error);
        if (status === 404) {
          this.board = removeIssue(this.board!, issueId);
          refetch = true; // the target panel may be the one that is gone
          ui.showToast(apiErrorMessage(error, ISSUE_GONE), "error");
        } else {
          if (this.board) this.board = move.undo(this.board);
          refetch = status === 409;
          ui.showToast(apiErrorMessage(error, `Couldn't move ${quoted(move.issue.title)}.`), "error");
        }
        return false;
      } finally {
        end(refetch);
      }
      if (!this.isCurrent(orgId, epoch)) return true;
      ui.announce(`Moved ${quoted(move.issue.title)} to ${toName}.`);
      if (options.undoable !== false) {
        ui.showToast(`Moved to ${toName}`, "success", 6000, {
          undo: true,
          action: {
            label: "Undo",
            onClick: () => {
              if (!this.isCurrent(orgId, epoch)) return;
              void this.moveIssue(move.issue.id, move.fromPanelId, { undoable: false }).then((ok) => {
                if (ok) ui.announce(`Moved ${quoted(move.issue.title)} back to ${fromName}.`);
                options.afterUndo?.(ok);
              });
            },
          },
        });
      }
      return true;
    },

    /**
     * Delete an issue (optimistic; Undo re-creates it, then `afterUndo` gets the new issue). A 404
     * means it is already gone, which is what we wanted: no error.
     */
    async deleteIssue(issueId: string, options: { afterUndo?: (restored: Issue | null) => void } = {}): Promise<boolean> {
      const orgId = this.orgId;
      const epoch = this.epoch;
      if (!orgId || !this.board || this.isBusy(issueId)) return false;
      const found = findIssue(this.board, issueId);
      if (!found || isScheduled(found.issue)) return false;
      const snapshot = found.issue;
      const ui = useUIStore();

      this.board = removeIssue(this.board, issueId);
      const end = this.beginChange(issueId);
      let refetch = false;
      try {
        await sessionBound(() => orgService.deleteIssue(orgId, found.panel.id, snapshot.id));
      } catch (error) {
        if (isSessionChangedError(error) || !this.isCurrent(orgId, epoch)) return false;
        const status = httpStatus(error);
        if (status !== 404) {
          if (this.board) this.board = upsertIssue(this.board, snapshot);
          refetch = status === 409;
          ui.showToast(apiErrorMessage(error, `Couldn't delete ${quoted(snapshot.title)}.`), "error");
          return false;
        }
      } finally {
        end(refetch);
      }
      if (!this.isCurrent(orgId, epoch)) return true;
      ui.showToast(`Deleted ${quoted(snapshot.title)}`, "info", 6000, {
        undo: true,
        action: {
          label: "Undo",
          onClick: () => void this.restoreIssue(orgId, epoch, snapshot).then((restored) => options.afterUndo?.(restored)),
        },
      });
      return true;
    },

    /** Undo a delete: re-create the issue in its panel (a new id; it lists as the newest). */
    async restoreIssue(orgId: string, epoch: number, snapshot: Issue): Promise<Issue | null> {
      if (!this.isCurrent(orgId, epoch)) return null;
      const ui = useUIStore();
      const categoryId = restoreCategoryId(snapshot, useTaskStore().categories);
      if (!categoryId) {
        ui.showToast("Add a category first, then create the issue again.", "error");
        return null;
      }
      const end = this.beginChange(null);
      let refetch = false;
      try {
        const created = await sessionBound(() =>
          orgService.createIssue(orgId, snapshot.issuePanelId, { title: snapshot.title, notes: snapshot.notes, categoryId })
        );
        if (!this.isCurrent(orgId, epoch)) return null;
        if (this.board) this.board = upsertIssue(this.board, created);
        ui.announce(`Restored ${quoted(created.title)}.`);
        return created;
      } catch (error) {
        if (isSessionChangedError(error) || !this.isCurrent(orgId, epoch)) return null;
        refetch = httpStatus(error) === 404; // its panel was deleted meanwhile
        ui.showToast(apiErrorMessage(error, `Couldn't restore ${quoted(snapshot.title)}.`), "error");
        return null;
      } finally {
        end(refetch);
      }
    },

    /** Create an issue in a panel. Throws (the dialog shows why); 404 = the panel is gone (refetches). */
    async createIssue(panelId: string, input: IssueInput): Promise<Issue> {
      const orgId = this.requireOrg();
      const epoch = this.epoch;
      const end = this.beginChange(null);
      let refetch = false;
      try {
        const created = await sessionBound(() => orgService.createIssue(orgId, panelId, input));
        if (this.isCurrent(orgId, epoch) && this.board) this.board = upsertIssue(this.board, created);
        return created;
      } catch (error) {
        refetch = httpStatus(error) === 404;
        throw error;
      } finally {
        end(refetch);
      }
    },

    /**
     * Save an issue's title, notes and category. `category` is the chosen category's name and
     * colour (for the card until the next load). Throws; 404/409 (deleted, moved, converted) refetch.
     */
    async updateIssue(issueId: string, input: IssueInput, category: { name: string; color: string }): Promise<void> {
      const orgId = this.requireOrg();
      const epoch = this.epoch;
      const found = this.board ? findIssue(this.board, issueId) : null;
      if (!found) throw Object.assign(new Error(ISSUE_GONE), { response: { status: 404, data: { message: ISSUE_GONE } } });
      const end = this.beginChange(issueId);
      let refetch = false;
      try {
        await sessionBound(() => orgService.updateIssue(orgId, found.panel.id, found.issue.id, input));
        if (!this.isCurrent(orgId, epoch) || !this.board) return;
        const current = findIssue(this.board, issueId);
        if (!current) return;
        this.board = upsertIssue(this.board, {
          ...current.issue,
          title: input.title,
          notes: input.notes?.trim() || null,
          categoryId: input.categoryId,
          categoryName: category.name,
          categoryColor: category.color,
        });
      } catch (error) {
        const status = httpStatus(error);
        refetch = status === 404 || status === 409;
        throw error;
      } finally {
        end(refetch);
      }
    },

    /**
     * Schedule an issue as an org task. The card then leaves the board (or, with "Show scheduled",
     * keeps a "Scheduled" badge). Throws; 409 (already converted, e.g. from another tab) and 404
     * refetch, so the board shows what the server has.
     */
    async promoteIssue(issueId: string, input: PromoteIssueInput): Promise<Task> {
      const orgId = this.requireOrg();
      const epoch = this.epoch;
      const end = this.beginChange(issueId);
      let refetch = false;
      try {
        const task = await sessionBound(() => orgService.promoteIssue(orgId, issueId, input));
        if (this.isCurrent(orgId, epoch) && this.board) {
          this.board = markScheduled(this.board, issueId, task.id, this.includeScheduled);
        }
        return task;
      } catch (error) {
        const status = httpStatus(error);
        if (status === 404 && this.isCurrent(orgId, epoch) && this.board) this.board = removeIssue(this.board, issueId);
        refetch = status === 404 || status === 409;
        throw error;
      } finally {
        end(refetch);
      }
    },

    // ------------------------------------------------------------------ panels

    /** Create a panel (it goes last). Throws; 409 = the name is taken (shown inline). */
    async createPanel(name: string): Promise<IssuePanel> {
      const orgId = this.requireOrg();
      const epoch = this.epoch;
      const end = this.beginChange(null);
      try {
        const panel = await sessionBound(() => orgService.createPanel(orgId, name));
        if (this.isCurrent(orgId, epoch) && this.board) this.board = upsertPanel(this.board, panel);
        return panel;
      } finally {
        end();
      }
    },

    /** Rename a panel. Throws; 409 = the name is taken (inline), 404 = deleted meanwhile (refetches). */
    async renamePanel(panelId: string, name: string): Promise<void> {
      const orgId = this.requireOrg();
      const epoch = this.epoch;
      const trimmed = name.trim();
      const end = this.beginChange(null);
      let refetch = false;
      try {
        await sessionBound(() => orgService.renamePanel(orgId, panelId, trimmed));
        if (this.isCurrent(orgId, epoch) && this.board) this.board = upsertPanel(this.board, { id: panelId, name: trimmed });
      } catch (error) {
        refetch = httpStatus(error) === 404;
        throw error;
      } finally {
        end(refetch);
      }
    },

    /** Delete a panel and its issues (optimistic; confirmed by the caller). */
    async deletePanel(panelId: string): Promise<boolean> {
      const orgId = this.orgId;
      const epoch = this.epoch;
      if (!orgId || !this.board) return false;
      const index = this.board.panels.findIndex((p) => sameId(p.id, panelId));
      const panel = this.board.panels[index];
      if (!panel) return false;
      const ui = useUIStore();

      this.board = removePanel(this.board, panelId);
      const end = this.beginChange(null);
      try {
        await sessionBound(() => orgService.deletePanel(orgId, panel.id));
      } catch (error) {
        if (isSessionChangedError(error) || !this.isCurrent(orgId, epoch)) return false;
        if (this.board) this.board = restorePanel(this.board, panel, index);
        ui.showToast(apiErrorMessage(error, `Couldn't delete “${panel.name}”.`), "error");
        return false;
      } finally {
        end();
      }
      if (this.isCurrent(orgId, epoch)) ui.showToast(`Deleted “${panel.name}”`, "info");
      return true;
    },

    requireOrg(): string {
      if (!this.orgId) throw new Error("No organization board is open.");
      return this.orgId;
    },

    // ------------------------------------------------------------------ live events (3G)

    /**
     * A board event from the organization hub (useOrgLive), applied with lib/orgEvents
     * applyBoardEvent ("Show scheduled" decides whether a promoted issue stays with its badge).
     * My own changes echo back and are absorbed (same state → nothing happens). An event for an
     * issue with a change of mine in flight that disagrees with the screen is held back and the
     * board is refetched once my changes settled, so a card never jumps back and forth.
     */
    applyLive(event: OrgEvent) {
      if (!this.board || !this.orgId || this.epoch !== useAuthStore().sessionEpoch) return;
      if (!sameId(eventOrgId(event), this.orgId)) return;
      const next = applyBoardEvent(this.board, event, { includeScheduled: this.includeScheduled });
      if (next === this.board || !next) return;
      const issueId = issueIdOf(event);
      if (issueId && this.isBusy(issueId)) {
        reloadWhenIdle = true;
        return;
      }
      const removal = liveRemovalOf(this.board, next, event);
      this.board = next;
      mutations += 1; // a board load in flight may predate this event: it is asked again
      if (removal) this.lastLiveRemoval = removal;
    },
  },
});
