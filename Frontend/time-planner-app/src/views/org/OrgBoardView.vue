<script setup lang="ts">
/**
 * OrgBoardView — the organization's board: panels of issues that get scheduled as org tasks
 * (docs/plans/organizations-phase3.md §5 3D). Rendered inside OrgLayout (membership confirmed).
 *
 * Tablets/desktop: the panels side by side in a horizontal scroller, each with its own vertical
 * scroll; owners/admins drag cards between them with a mouse or pen (useBoardDrag).
 * Phones: one panel at a time, chosen with a picker; cards move through their menu.
 * Keyboard on a focused card (owners/admins): M "Move to…", P schedule, Enter open, Delete
 * delete (Undo re-creates); focus follows the card (or its neighbour when it leaves the view).
 * Members get a read-only board: cards open read-only, no drag, no create, no menus.
 * "Show scheduled" (off by default) also lists promoted issues, read-only with a badge.
 */
import { computed, nextTick, ref, watch } from "vue";
import { useRouter } from "vue-router";
import { Plus, SquareKanban } from "lucide-vue-next";
import UiPageHeader from "@/components/ui/UiPageHeader.vue";
import UiEmptyState from "@/components/ui/UiEmptyState.vue";
import UiErrorState from "@/components/ui/UiErrorState.vue";
import UiButton from "@/components/ui/UiButton.vue";
import UiSelect from "@/components/ui/UiSelect.vue";
import UiSkeleton from "@/components/ui/UiSkeleton.vue";
import UiLoadingBar from "@/components/ui/UiLoadingBar.vue";
import type { SelectOption } from "@/components/ui/types";
import BoardColumn from "@/components/board/BoardColumn.vue";
import IssueCard from "@/components/board/IssueCard.vue";
import IssueDialog from "@/components/board/IssueDialog.vue";
import PromoteIssueDialog from "@/components/board/PromoteIssueDialog.vue";
import PanelDialog from "@/components/board/PanelDialog.vue";
import PanelMenu from "@/components/board/PanelMenu.vue";
import { useBoardDrag } from "@/components/board/useBoardDrag";
import { useWorkspace } from "@/components/shell/useWorkspace";
import { orgPagePath } from "@/components/shell/navItems";
import { useOrgPermissions } from "@/composables/useOrgPermissions";
import { useBreakpoint } from "@/composables/useMediaQuery";
import { onSessionChange } from "@/composables/useSessionBound";
import { useIssueBoardStore } from "@/stores/issueBoardStore";
import { useTaskStore } from "@/stores/taskStore";
import { useUIStore } from "@/stores/uiStore";
import { findIssue, findPanel, isScheduled } from "@/lib/board";
import { formatDate, formatTime, formatWeekdayShort, isInRange, toDateKey, todayKey, weekRange } from "@/lib/datetime";
import { displayTitle } from "@/lib/plannerFormat";
import type { Task } from "@/types";
import type { Issue, IssueBoardPanel } from "@/types/org";

const CARD_HELP_ID = "board-card-help";

const router = useRouter();
const store = useIssueBoardStore();
const ui = useUIStore();
const { org, orgId } = useWorkspace();
const perms = useOrgPermissions();
const { isMobile, prefersReducedMotion } = useBreakpoint();

const canManage = computed(() => perms.allowed("board.manage"));
const panels = computed(() => store.panels);
const panelRefs = computed(() => panels.value.map((p) => ({ id: p.id, name: p.name })));
const sameId = (a: string | null | undefined, b: string | null | undefined) =>
  !!a && !!b && a.toLowerCase() === b.toLowerCase();

watch(
  orgId,
  (id) => {
    if (id) void store.open(id);
  },
  { immediate: true }
);

// ------------------------------------------------------------------ states
const showSkeleton = computed(() => !store.board && store.isLoading && !store.loadError);
const showError = computed(() => !store.board && !!store.loadError);
const isEmpty = computed(() => !!store.board && panels.value.length === 0);
const issueCount = computed(() => panels.value.reduce((n, p) => n + p.issues.length, 0));

function retry(): void {
  void store.load();
}

// ------------------------------------------------------------------ phones: one panel
const selectedPanelId = ref<string | null>(null);
watch(
  () => panels.value.map((p) => p.id),
  (ids) => {
    if (!ids.some((id) => sameId(id, selectedPanelId.value))) selectedPanelId.value = ids[0] ?? null;
  },
  { immediate: true }
);
const selectedPanel = computed(() => panels.value.find((p) => sameId(p.id, selectedPanelId.value)) ?? null);
const panelOptions = computed<SelectOption<string>[]>(() =>
  panels.value.map((p) => ({ value: p.id, label: `${p.name} (${p.issues.length})` }))
);

// ------------------------------------------------------------------ focus management
function cardButton(issueId: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-issue-id="${CSS.escape(issueId)}"] .issue-card__open`);
}

function focusCard(issueId: string): boolean {
  const el = cardButton(issueId);
  if (!el) return false;
  el.focus({ preventScroll: true });
  el.scrollIntoView({ block: "nearest", inline: "nearest", behavior: prefersReducedMotion.value ? "auto" : "smooth" });
  return true;
}

/** Where an issue is now (to focus its neighbour once it has left). */
function positionOf(issue: Issue): { panelId: string; index: number } | null {
  const panel = store.board ? findIssue(store.board, issue.id)?.panel : undefined;
  if (!panel) return null;
  return { panelId: panel.id, index: panel.issues.findIndex((i) => sameId(i.id, issue.id)) };
}

/** Focus the card now at `index` of a panel (or the one before), else that panel's "Add issue", else the page heading. */
function focusNeighbour(position: { panelId: string; index: number } | null): void {
  const panel = position && store.board ? findPanel(store.board, position.panelId) : undefined;
  if (panel && position) {
    const target = panel.issues[Math.min(position.index, panel.issues.length - 1)];
    if (target && focusCard(target.id)) return;
    const add = document.querySelector<HTMLElement>(`[data-panel-drop="${CSS.escape(panel.id)}"] .board-column__add`);
    if (add) {
      add.focus();
      return;
    }
  }
  document.querySelector<HTMLElement>("#main [data-page-heading]")?.focus();
}

/** After a dialog closed on a card that is gone: focus lands on <body>; put it somewhere useful. */
function focusIsLost(): boolean {
  const active = document.activeElement;
  return !active || active === document.body || !document.contains(active);
}

// A card can vanish under the keyboard focus without a local action: the refetch after a
// conflict (promoted or deleted in another tab), a 404, another admin's change. Focus would
// drop to <body>; keep it on the card where it went, else on its neighbour.
let focusedCard: { issueId: string; el: Element } | null = null;
watch(
  () => store.board,
  () => {
    // Before the cards re-render: which one (if any) has the focus.
    const el = document.activeElement;
    const issueId = el?.closest<HTMLElement>("li[data-issue-id]")?.dataset.issueId;
    focusedCard = el && issueId ? { issueId, el } : null;
  },
  { flush: "pre" }
);
watch(
  () => store.board,
  (board, previous) => {
    const last = focusedCard;
    focusedCard = null;
    if (!last || last.el.isConnected || !focusIsLost()) return;
    if (board && findIssue(board, last.issueId) && focusCard(last.issueId)) return;
    const before = previous ? findIssue(previous, last.issueId) : null;
    focusNeighbour(
      before ? { panelId: before.panel.id, index: before.panel.issues.findIndex((i) => sameId(i.id, last.issueId)) } : null
    );
  },
  { flush: "post" }
);

// ------------------------------------------------------------------ issue actions
/** After an Undo (toast button or Ctrl/⌘+Z) the card re-renders elsewhere: keep focus on it. */
function refocusAfterUndo(issueId: string | null | undefined): void {
  if (!issueId) return;
  void nextTick(() => {
    if (focusIsLost()) focusCard(issueId);
  });
}

async function moveIssue(issue: Issue, panelId: string, viaKeyboard: boolean): Promise<void> {
  const before = positionOf(issue);
  const pending = store.moveIssue(issue.id, panelId, { afterUndo: (ok) => ok && refocusAfterUndo(issue.id) });
  if (viaKeyboard) {
    await nextTick();
    // Desktop: the card is in its new column. Phones: it left the panel on screen.
    if (isMobile.value || !focusCard(issue.id)) focusNeighbour(before);
  }
  const ok = await pending;
  if (!ok && viaKeyboard) {
    await nextTick();
    if (focusIsLost() || !isMobile.value) focusCard(issue.id);
  }
}

async function deleteIssue(issue: Issue): Promise<void> {
  const before = positionOf(issue);
  const pending = store.deleteIssue(issue.id, { afterUndo: (restored) => refocusAfterUndo(restored?.id) });
  await nextTick();
  if (focusIsLost() || !cardButton(issue.id)) focusNeighbour(before);
  await pending;
}

function onBlocked(): void {
  ui.showToast("Scheduled issues can't be changed. Change the task in the schedule instead.", "info");
}

// ------------------------------------------------------------------ dialogs
const issueDialogOpen = ref(false);
const issueDialogMode = ref<"create" | "edit" | "view">("view");
const dialogIssue = ref<Issue | null>(null);
const dialogPanelId = ref<string | null>(null);
const dialogPanelName = computed(() => {
  const id = dialogPanelId.value ?? dialogIssue.value?.issuePanelId;
  return (id && store.board ? findPanel(store.board, id)?.name : undefined) ?? "";
});

function openIssue(issue: Issue): void {
  if (drag.consumeClickSuppression()) return;
  const current = store.board ? (findIssue(store.board, issue.id)?.issue ?? issue) : issue;
  dialogIssue.value = current;
  dialogPanelId.value = current.issuePanelId;
  issueDialogMode.value = canManage.value && !isScheduled(current) ? "edit" : "view";
  issueDialogOpen.value = true;
}

function openCreateIssue(panelId: string): void {
  dialogIssue.value = null;
  dialogPanelId.value = panelId;
  issueDialogMode.value = "create";
  issueDialogOpen.value = true;
}

async function onIssueSaved(created: Issue | null): Promise<void> {
  if (!created) return;
  ui.announce(`Added ${quoted(created.title)}.`);
  await nextTick();
  focusCard(created.id);
}

const promoteOpen = ref(false);
const promoteIssue = ref<Issue | null>(null);
let promoteFrom: { panelId: string; index: number } | null = null;

function openPromote(issue: Issue): void {
  if (isScheduled(issue)) {
    onBlocked();
    return;
  }
  promoteIssue.value = issue;
  promoteFrom = positionOf(issue);
  promoteOpen.value = true;
}

const quoted = (title: string) => `“${displayTitle(title, "Untitled issue")}”`;

/** "Mon 09:00" this week, "Mon, Nov 2, 09:00" otherwise (viewer's zone). */
function scheduledWhen(start: string): string {
  if (isInRange(start, weekRange(todayKey()))) return `${formatWeekdayShort(toDateKey(start))} ${formatTime(start)}`;
  return `${formatDate(start, "weekdayShort")}, ${formatTime(start)}`;
}

function openSchedule(task: Task): void {
  const id = orgId.value;
  if (!id) return;
  ui.currentDate = toDateKey(task.start);
  void router.push(orgPagePath(id, "schedule"));
}

async function onPromoted(task: Task, issue: Issue): Promise<void> {
  ui.showToast(`Scheduled ${quoted(issue.title)} for ${scheduledWhen(task.start)}`, "success", 8000, {
    action: { label: "Open schedule", onClick: () => openSchedule(task) },
  });
  // A task assigned to me shows in My planner too: refresh its loaded week.
  const me = perms.meId.value;
  if (me && task.assignees?.some((a) => sameId(a.userId, me))) useTaskStore().refreshAfterConflict();
  await nextTick();
  if (focusIsLost() || !cardButton(issue.id)) {
    if (!(store.includeScheduled && focusCard(issue.id))) focusNeighbour(promoteFrom);
  }
}

const panelDialogOpen = ref(false);
const panelDialogPanel = ref<{ id: string; name: string } | null>(null);

function openCreatePanel(): void {
  panelDialogPanel.value = null;
  panelDialogOpen.value = true;
}

function openRenamePanel(panel: IssueBoardPanel): void {
  panelDialogPanel.value = { id: panel.id, name: panel.name };
  panelDialogOpen.value = true;
}

async function onPanelSaved(panel: { id: string; name: string }): Promise<void> {
  if (panelDialogPanel.value) return; // renamed in place
  selectedPanelId.value = panel.id;
  await nextTick();
  const column = document.querySelector<HTMLElement>(`[data-panel-drop="${CSS.escape(panel.id)}"]`);
  column?.scrollIntoView({ inline: "end", block: "nearest", behavior: prefersReducedMotion.value ? "auto" : "smooth" });
  column?.querySelector<HTMLElement>(".board-column__add")?.focus({ preventScroll: true });
}

async function confirmDeletePanel(panel: IssueBoardPanel): Promise<void> {
  const n = panel.issues.length;
  const what = n === 0 ? "" : n === 1 ? " and its issue" : ` and its ${n} issues`;
  const confirmed = await ui.confirm(
    `Delete “${panel.name}”${what}?`,
    n === 0
      ? "This can't be undone."
      : "The issues are deleted with it. Tasks already scheduled from it stay in the schedule. This can't be undone.",
    { confirmText: "Delete panel", tone: "danger" }
  );
  if (!confirmed) return;
  const index = panels.value.findIndex((p) => sameId(p.id, panel.id));
  const ok = await store.deletePanel(panel.id);
  if (!ok) return;
  await nextTick();
  const next = panels.value[Math.min(index, panels.value.length - 1)];
  const target = next ? document.querySelector<HTMLElement>(`[data-panel-drop="${CSS.escape(next.id)}"] button`) : null;
  (target ?? document.querySelector<HTMLElement>("#main [data-page-heading]"))?.focus();
}

// Someone else deleted (or scheduled) what an open dialog is about (live update): close it and say why.
watch(
  () => store.lastLiveRemoval,
  (removal) => {
    if (!removal) return;
    const gonePanel = (id: string | null | undefined) => removal.panels.find((p) => sameId(p.id, id));
    const goneIssue = (id: string | null | undefined) => removal.issues.find((i) => sameId(i.id, id));
    const issueMessage = (gone: { title: string; reason: "deleted" | "scheduled" }) =>
      `${quoted(gone.title)} was ${gone.reason === "scheduled" ? "scheduled" : "deleted"} by someone else.`;
    let message: string | null = null;
    if (issueDialogOpen.value) {
      const panel = issueDialogMode.value === "create" ? gonePanel(dialogPanelId.value) : undefined;
      const issue = issueDialogMode.value !== "create" ? goneIssue(dialogIssue.value?.id) : undefined;
      if (panel) message = `“${panel.name}” was deleted by someone else.`;
      else if (issue) message = issueMessage(issue);
      if (message) issueDialogOpen.value = false;
    }
    const promoted = promoteOpen.value ? goneIssue(promoteIssue.value?.id) : undefined;
    if (promoted) {
      promoteOpen.value = false;
      message ??= issueMessage(promoted);
    }
    const renamed = panelDialogOpen.value && panelDialogPanel.value ? gonePanel(panelDialogPanel.value.id) : undefined;
    if (renamed) {
      panelDialogOpen.value = false;
      message ??= `“${renamed.name}” was deleted by someone else.`;
    }
    if (message) ui.showToast(message, "info");
  }
);

// The dialogs belong to the session they were opened in.
onSessionChange(() => {
  issueDialogOpen.value = false;
  promoteOpen.value = false;
  panelDialogOpen.value = false;
  drag.cancel();
  store.reset();
});

// ------------------------------------------------------------------ drag (mouse / pen)
const scroller = ref<HTMLElement | null>(null);
const drag = useBoardDrag({
  scroller,
  canDrag: (issue) => canManage.value && !isMobile.value && !isScheduled(issue) && !store.isBusy(issue.id),
  onDrop: (issue, panelId) => void moveIssue(issue, panelId, false),
});
const dropTargetId = computed(() =>
  drag.state.active && drag.state.overPanelId && !sameId(drag.state.overPanelId, drag.state.fromPanelId)
    ? drag.state.overPanelId
    : null
);
const ghostStyle = computed(() => ({
  width: `${drag.state.width}px`,
  transform: `translate3d(${drag.state.x - drag.state.offsetX}px, ${drag.state.y - drag.state.offsetY}px, 0)`,
}));
const ghostIssue = computed(() => (drag.state.active ? drag.state.issue : null));
</script>

<template>
  <div class="board-page" :class="{ 'is-phone': isMobile }">
    <UiPageHeader title="Board" :subtitle="org?.name" class="board-page__inset">
      <template #actions>
        <button
          type="button"
          role="switch"
          class="board-switch"
          :aria-checked="store.includeScheduled"
          @click="store.setIncludeScheduled(!store.includeScheduled)"
        >
          <span class="board-switch__track" aria-hidden="true"><span class="board-switch__thumb" /></span>
          <span class="board-switch__label">Show scheduled</span>
        </button>
        <UiButton v-if="canManage && !isEmpty && !showError" variant="primary" @click="openCreatePanel">
          <template #leading><Plus :size="16" /></template>
          New panel
        </UiButton>
      </template>
      <p v-if="!canManage && store.board" class="board-page__note">
        Only the owner and admins can change the board. Open a card to read it.
      </p>
    </UiPageHeader>

    <div class="board-page__progress board-page__inset">
      <UiLoadingBar :active="store.isLoading && !!store.board" />
    </div>

    <UiErrorState
      v-if="showError"
      class="board-page__inset"
      title="Couldn't load the board"
      :description="store.loadError ?? undefined"
      :retrying="store.isLoading"
      @retry="retry"
    />

    <div v-else-if="showSkeleton" class="board-skeleton" aria-busy="true">
      <span class="sr-only" role="status">Loading the board…</span>
      <div v-for="n in (isMobile ? 1 : 3)" :key="n" class="board-skeleton__column">
        <UiSkeleton width="50%" :height="14" />
        <UiSkeleton v-for="c in 3" :key="c" :height="64" radius="var(--radius-md)" />
      </div>
    </div>

    <UiEmptyState
      v-else-if="isEmpty"
      class="board-page__inset"
      :icon="SquareKanban"
      :title="canManage ? 'No panels yet' : 'The board is empty'"
      :description="
        canManage
          ? 'Panels group issues, like “Backlog”, “This week” or “Bugs”. Add a panel, collect issues in it, then schedule them as tasks.'
          : `The owner and admins${org ? ` of ${org.name}` : ''} haven't added any panels yet.`
      "
    >
      <template v-if="canManage" #actions>
        <UiButton variant="primary" @click="openCreatePanel">
          <template #leading><Plus :size="16" /></template>
          New panel
        </UiButton>
      </template>
    </UiEmptyState>

    <!-- Phones: one panel at a time -->
    <div v-else-if="store.board && isMobile" class="board-phone">
      <div class="board-phone__bar">
        <UiSelect v-model="selectedPanelId" :options="panelOptions" label="Panel" hide-label class="board-phone__picker" />
        <PanelMenu
          v-if="canManage && selectedPanel"
          :panel-name="selectedPanel.name"
          :issue-count="selectedPanel.issues.length"
          @rename="openRenamePanel(selectedPanel)"
          @delete="confirmDeletePanel(selectedPanel)"
        />
      </div>
      <BoardColumn
        v-if="selectedPanel"
        :key="selectedPanel.id"
        phone
        :panel="selectedPanel"
        :panels="panelRefs"
        :can-manage="canManage"
        :is-busy="store.isBusy"
        :help-id="CARD_HELP_ID"
        @open="openIssue"
        @move="(issue, panelId) => moveIssue(issue, panelId, true)"
        @promote="openPromote"
        @delete="deleteIssue"
        @blocked="onBlocked"
        @add-issue="openCreateIssue"
        @rename="openRenamePanel"
        @delete-panel="confirmDeletePanel"
      />
    </div>

    <!-- Tablets / desktop: every panel side by side -->
    <div v-else-if="store.board" ref="scroller" class="board-scroller" :aria-busy="store.isLoading || undefined">
      <div class="board-row">
        <BoardColumn
          v-for="panel in panels"
          :key="panel.id"
          :panel="panel"
          :panels="panelRefs"
          :can-manage="canManage"
          :drop-active="dropTargetId !== null && sameId(dropTargetId, panel.id)"
          :dragging-id="drag.state.active ? (drag.state.issue?.id ?? null) : null"
          :is-busy="store.isBusy"
          :help-id="CARD_HELP_ID"
          @open="openIssue"
          @move="(issue, panelId) => moveIssue(issue, panelId, true)"
          @promote="openPromote"
          @delete="deleteIssue"
          @blocked="onBlocked"
          @card-pointerdown="drag.onPointerDown"
          @add-issue="openCreateIssue"
          @rename="openRenamePanel"
          @delete-panel="confirmDeletePanel"
        />
        <button v-if="canManage" type="button" class="board-add-panel" @click="openCreatePanel">
          <Plus :size="16" aria-hidden="true" />
          New panel
        </button>
      </div>
    </div>

    <p v-if="store.board && issueCount === 0 && panels.length > 0 && !canManage" class="sr-only" role="status">No issues on the board.</p>
    <p :id="CARD_HELP_ID" class="sr-only">Press M to move it to another panel, P to schedule it as a task, Delete to delete it.</p>

    <IssueDialog
      v-if="orgId"
      v-model:open="issueDialogOpen"
      :mode="issueDialogMode"
      :issue="dialogIssue"
      :panel-id="dialogPanelId"
      :panel-name="dialogPanelName"
      :org-id="orgId"
      :org-name="org?.name"
      @saved="onIssueSaved"
      @promote="openPromote"
      @delete="deleteIssue"
      @open-schedule="openSchedule"
    />
    <PromoteIssueDialog v-model:open="promoteOpen" :issue="promoteIssue" :org="org ?? null" @promoted="onPromoted" />
    <PanelDialog v-model:open="panelDialogOpen" :panel="panelDialogPanel" @saved="onPanelSaved" />

    <Teleport to="body">
      <div v-if="ghostIssue" class="board-ghost" :style="ghostStyle">
        <IssueCard ghost :issue="ghostIssue" :panels="panelRefs" :can-manage="canManage" />
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.board-page {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  height: 100%;
  min-height: 0;
  padding: var(--space-8) 0 var(--space-4);
}
.board-page__inset {
  margin-inline: var(--space-6);
}
.board-page__note {
  margin-top: var(--space-2);
  font-size: var(--fs-13);
  line-height: var(--lh-13);
  color: var(--text-secondary);
}
.board-page__progress {
  height: 2px;
  margin-top: calc(var(--space-4) * -1);
}

/* ----- columns ----- */
.board-scroller {
  flex: 1 1 auto;
  min-height: 0;
  overflow-x: auto;
  overflow-y: hidden;
  overscroll-behavior-x: contain;
  scroll-padding-inline: var(--space-6);
}
.board-row {
  display: flex;
  align-items: flex-start;
  gap: var(--space-3);
  height: 100%;
  width: max-content;
  padding: 0 var(--space-6) var(--space-2);
}
.board-add-panel {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: var(--space-2);
  flex: 0 0 auto;
  width: 220px;
  min-height: 44px;
  border: 1px dashed var(--border-strong);
  border-radius: var(--radius-lg);
  background: transparent;
  font-size: var(--fs-13);
  line-height: var(--lh-13);
  font-weight: var(--fw-medium);
  color: var(--text-secondary);
  transition: background-color var(--dur-fast) var(--ease-standard), color var(--dur-fast) var(--ease-standard);
}
.board-add-panel:hover {
  background-color: var(--bg-subtle);
  color: var(--text-primary);
}
.board-add-panel:focus-visible {
  outline: 2px solid var(--focus-ring);
  outline-offset: 2px;
}

.board-skeleton {
  display: flex;
  gap: var(--space-3);
  padding: 0 var(--space-6);
}
.board-skeleton__column {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  width: 288px;
  padding: var(--space-3);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-lg);
  background-color: var(--bg-inset);
}

/* ----- phones ----- */
.board-page.is-phone {
  height: auto;
  min-height: 100%;
  padding: var(--space-5) var(--space-4) var(--space-10);
}
.board-page.is-phone .board-page__inset {
  margin-inline: 0;
}
.board-page.is-phone .board-skeleton {
  padding: 0;
}
.board-page.is-phone .board-skeleton__column {
  width: 100%;
}
.board-phone {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}
.board-phone__bar {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}
.board-phone__picker {
  flex: 1 1 auto;
  min-width: 0;
}

/* ----- "Show scheduled" switch ----- */
.board-switch {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  min-height: 40px;
  padding: 0 var(--space-2);
  border: 0;
  border-radius: var(--radius-md);
  background: transparent;
  font-size: var(--fs-13);
  line-height: var(--lh-13);
  font-weight: var(--fw-medium);
  color: var(--text-secondary);
  cursor: pointer;
}
.board-switch:hover {
  background-color: var(--bg-subtle);
  color: var(--text-primary);
}
.board-switch:focus-visible {
  outline: 2px solid var(--focus-ring);
  outline-offset: 2px;
}
.board-switch__track {
  position: relative;
  flex-shrink: 0;
  width: 32px;
  height: 18px;
  border-radius: var(--radius-full);
  background-color: var(--bg-muted);
  box-shadow: inset 0 0 0 1px var(--border-strong);
  transition: background-color var(--dur-fast) var(--ease-standard);
}
.board-switch__thumb {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 14px;
  height: 14px;
  border-radius: var(--radius-full);
  background-color: var(--bg-raised);
  box-shadow: var(--shadow-sm);
  transition: transform var(--dur-fast) var(--ease-standard);
}
.board-switch[aria-checked="true"] .board-switch__track {
  background-color: var(--accent);
  box-shadow: none;
}
.board-switch[aria-checked="true"] .board-switch__thumb {
  transform: translateX(14px);
}
@media (prefers-reduced-motion: reduce) {
  .board-switch__track,
  .board-switch__thumb,
  .board-add-panel {
    transition: none;
  }
}
@media (forced-colors: active) {
  .board-switch__track {
    border: 1px solid CanvasText;
  }
  .board-switch[aria-checked="true"] .board-switch__thumb {
    background-color: Highlight;
  }
}

/* ----- drag ghost (teleported) ----- */
.board-ghost {
  position: fixed;
  top: 0;
  left: 0;
  z-index: var(--z-popover);
  pointer-events: none;
  will-change: transform;
}
</style>

<style>
/* While a card is dragged the whole page shows the grabbing cursor (useBoardDrag sets the class). */
:root.is-board-dragging,
:root.is-board-dragging * {
  cursor: grabbing !important;
}
</style>
