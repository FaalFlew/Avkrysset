<script setup lang="ts">
/**
 * BoardColumn — one panel of the board: heading with the issue count, the panel menu (owners and
 * admins), the cards (oldest first), and "Add issue".
 * On tablets/desktop columns sit side by side with their own vertical scroll; on phones the view
 * shows one column at a time (`phone`: no visible heading — the panel picker names it).
 * Props:
 *   panel: IssueBoardPanel
 *   panels: { id, name }[] — every panel (the cards' "Move to…" menu)
 *   canManage: boolean
 *   dropActive?: boolean — a card from another panel is being dragged over this one
 *   draggingId?: string | null — the card being dragged (placeholder look)
 *   isBusy: (issueId) => boolean
 *   helpId?: string — hidden keyboard help for the cards
 *   phone?: boolean
 * Emits: open, move, promote, delete, blocked, cardPointerdown (from the cards), addIssue(panelId),
 *   rename(panel), deletePanel(panel)
 * Marks itself as a drop target (data-panel-drop) and its list as scrollable (data-panel-scroll)
 * for useBoardDrag.
 */
import { useId } from "vue";
import { Plus } from "lucide-vue-next";
import UiButton from "@/components/ui/UiButton.vue";
import IssueCard from "./IssueCard.vue";
import PanelMenu from "./PanelMenu.vue";
import type { Issue, IssueBoardPanel } from "@/types/org";

withDefaults(
  defineProps<{
    panel: IssueBoardPanel;
    panels: readonly { id: string; name: string }[];
    canManage: boolean;
    dropActive?: boolean;
    draggingId?: string | null;
    isBusy: (issueId: string) => boolean;
    helpId?: string;
    phone?: boolean;
  }>(),
  { dropActive: false, draggingId: null, helpId: undefined, phone: false },
);
const emit = defineEmits<{
  open: [issue: Issue];
  move: [issue: Issue, panelId: string];
  promote: [issue: Issue];
  delete: [issue: Issue];
  blocked: [issue: Issue];
  cardPointerdown: [event: PointerEvent, issue: Issue, el: HTMLElement];
  addIssue: [panelId: string];
  rename: [panel: IssueBoardPanel];
  deletePanel: [panel: IssueBoardPanel];
}>();

const headingId = `board-column-${useId()}`;
const issueWord = (n: number) => (n === 1 ? "issue" : "issues");
</script>

<template>
  <section
    class="board-column"
    :class="{ 'is-drop-target': dropActive, 'is-phone': phone }"
    :data-panel-drop="panel.id"
    :aria-labelledby="headingId"
  >
    <header v-if="!phone" class="board-column__header">
      <h2 :id="headingId" class="board-column__title">
        <span class="board-column__name">{{ panel.name }}</span>
        <span class="board-column__count tabular">
          {{ panel.issues.length }}<span class="sr-only"> {{ issueWord(panel.issues.length) }}</span>
        </span>
      </h2>
      <PanelMenu
        v-if="canManage"
        :panel-name="panel.name"
        :issue-count="panel.issues.length"
        @rename="emit('rename', panel)"
        @delete="emit('deletePanel', panel)"
      />
    </header>
    <h2 v-else :id="headingId" class="sr-only">{{ panel.name }}, {{ panel.issues.length }} {{ issueWord(panel.issues.length) }}</h2>

    <div class="board-column__body" data-panel-scroll>
      <ul v-if="panel.issues.length > 0" role="list" class="board-column__list">
        <IssueCard
          v-for="issue in panel.issues"
          :key="issue.id"
          :issue="issue"
          :panels="panels"
          :can-manage="canManage"
          :busy="isBusy(issue.id)"
          :dragging="draggingId === issue.id"
          :help-id="helpId"
          @open="emit('open', $event)"
          @move="(i, panelId) => emit('move', i, panelId)"
          @promote="emit('promote', $event)"
          @delete="emit('delete', $event)"
          @blocked="emit('blocked', $event)"
          @pointerdown="(event, i, el) => emit('cardPointerdown', event, i, el)"
        />
      </ul>
      <p v-else class="board-column__empty">{{ canManage ? "No issues yet." : "No issues." }}</p>
    </div>

    <footer v-if="canManage" class="board-column__footer">
      <UiButton
        variant="ghost"
        size="sm"
        block
        class="board-column__add"
        :aria-label="`Add an issue to ${panel.name}`"
        @click="emit('addIssue', panel.id)"
      >
        <template #leading><Plus :size="16" /></template>
        Add issue
      </UiButton>
    </footer>
  </section>
</template>

<style scoped>
.board-column {
  display: flex;
  flex-direction: column;
  flex: 0 0 auto;
  width: 288px;
  max-height: 100%;
  min-height: 0;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-lg);
  background-color: var(--bg-inset);
  transition: border-color var(--dur-fast) var(--ease-standard), background-color var(--dur-fast) var(--ease-standard);
}
.board-column.is-drop-target {
  border-color: var(--accent);
  background-color: var(--accent-subtle);
}
.board-column.is-phone {
  width: 100%;
  max-height: none;
}
@media (prefers-reduced-motion: reduce) {
  .board-column {
    transition: none;
  }
}

.board-column__header {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-height: 44px;
  padding: var(--space-1-5) var(--space-1-5) var(--space-1-5) var(--space-3);
}
.board-column__title {
  display: flex;
  align-items: baseline;
  gap: var(--space-2);
  flex: 1 1 auto;
  min-width: 0;
  font-size: var(--fs-14);
  line-height: var(--lh-14);
  font-weight: var(--fw-semibold);
  color: var(--text-primary);
}
.board-column__name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.board-column__count {
  flex-shrink: 0;
  font-size: var(--fs-12);
  line-height: var(--lh-12);
  font-weight: var(--fw-medium);
  color: var(--text-tertiary);
}

.board-column__body {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: var(--space-1) var(--space-2) var(--space-2);
}
.board-column.is-phone .board-column__body {
  overflow: visible;
  padding-top: var(--space-2);
}
.board-column__list {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  margin: 0;
  padding: 0;
  list-style: none;
}
.board-column__empty {
  padding: var(--space-4) var(--space-2);
  font-size: var(--fs-13);
  line-height: var(--lh-13);
  color: var(--text-tertiary);
  text-align: center;
}

.board-column__footer {
  padding: 0 var(--space-2) var(--space-2);
}
.board-column__add {
  justify-content: flex-start;
  color: var(--text-secondary);
}
</style>
