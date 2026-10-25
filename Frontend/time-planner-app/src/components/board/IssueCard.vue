<script setup lang="ts">
/**
 * IssueCard — one issue on the board.
 * The whole card is a button (Enter/click opens it: edit for owners/admins, read-only otherwise).
 * Owners/admins also get a "⋯" menu (Edit · Move to… · Schedule as task… · Delete) and, on the
 * focused card, M (the "Move to…" menu), P (schedule), Delete/Backspace (delete, with Undo) and
 * Shift+F10 / the context-menu key (the menu). Scheduled (promoted) issues are read-only: a badge,
 * no menu, no drag.
 * Props:
 *   issue: Issue
 *   panels: { id, name }[] — every panel of the board (the move menu lists the others)
 *   canManage: boolean — owners/admins (board.manage)
 *   busy?: boolean — a change of this issue is on its way (no second one)
 *   dragging?: boolean — this card is being dragged (shown as the placeholder)
 *   ghost?: boolean — the presentational copy that follows the pointer (no controls, aria-hidden)
 *   helpId?: string — id of the hidden keyboard help text (aria-describedby)
 * Emits: open(issue), move(issue, panelId), promote(issue), delete(issue),
 *   blocked(issue) — a change key on a scheduled card, pointerdown(event, issue, cardEl)
 * Exposes: focus()
 */
import { computed, nextTick, ref, useId } from "vue";
import { ArrowRightLeft, CalendarPlus, Ellipsis, Pencil, Trash2 } from "lucide-vue-next";
import UiBadge from "@/components/ui/UiBadge.vue";
import UiIconButton from "@/components/ui/UiIconButton.vue";
import UiMenu from "@/components/ui/UiMenu.vue";
import type { MenuItem } from "@/components/ui/types";
import { useBreakpoint } from "@/composables/useMediaQuery";
import { isScheduled } from "@/lib/board";
import { displayTitle } from "@/lib/plannerFormat";
import type { Issue } from "@/types/org";

const props = withDefaults(
  defineProps<{
    issue: Issue;
    panels: readonly { id: string; name: string }[];
    canManage: boolean;
    busy?: boolean;
    dragging?: boolean;
    ghost?: boolean;
    helpId?: string;
  }>(),
  { busy: false, dragging: false, ghost: false, helpId: undefined },
);
const emit = defineEmits<{
  open: [issue: Issue];
  move: [issue: Issue, panelId: string];
  promote: [issue: Issue];
  delete: [issue: Issue];
  blocked: [issue: Issue];
  pointerdown: [event: PointerEvent, issue: Issue, el: HTMLElement];
}>();

const { isCoarse } = useBreakpoint();
const uid = useId();
const metaId = `issue-card-meta-${uid}`;
const rootEl = ref<HTMLElement | null>(null);
const openEl = ref<HTMLButtonElement | null>(null);

const scheduled = computed(() => isScheduled(props.issue));
const title = computed(() => displayTitle(props.issue.title, "Untitled issue"));
const hasMenu = computed(() => props.canManage && !scheduled.value && !props.ghost);
const describedBy = computed(() => [metaId, hasMenu.value ? props.helpId : undefined].filter(Boolean).join(" "));

const menuOpen = ref(false);
const menuMode = ref<"main" | "move">("main");

const otherPanels = computed(() => props.panels.filter((p) => p.id.toLowerCase() !== props.issue.issuePanelId.toLowerCase()));

const menuItems = computed<MenuItem[]>(() => {
  if (menuMode.value === "move") {
    if (otherPanels.value.length === 0) {
      return [{ id: "none", label: "No other panels", group: "Move to", disabled: true, onSelect: () => undefined }];
    }
    return otherPanels.value.map((panel) => ({
      id: `move-${panel.id}`,
      label: panel.name,
      group: "Move to",
      onSelect: () => emit("move", props.issue, panel.id),
    }));
  }
  // Keyboard hints only where a keyboard is likely (not on touch screens).
  const keys = (...k: string[]) => (isCoarse.value ? undefined : k);
  return [
    { id: "edit", label: "Edit", icon: Pencil, shortcut: keys("Enter"), onSelect: () => emit("open", props.issue) },
    {
      id: "move",
      label: "Move to…",
      icon: ArrowRightLeft,
      shortcut: keys("M"),
      keepOpen: true,
      onSelect: () => {
        menuMode.value = "move";
        // Re-open on the panel list (UiMenu focuses its first item when it opens).
        menuOpen.value = false;
        void nextTick(() => {
          menuOpen.value = true;
        });
      },
    },
    { id: "promote", label: "Schedule as task…", icon: CalendarPlus, shortcut: keys("P"), onSelect: () => emit("promote", props.issue) },
    { id: "delete", label: "Delete", icon: Trash2, danger: true, shortcut: keys("Delete"), onSelect: () => emit("delete", props.issue) },
  ];
});

function openMenu(mode: "main" | "move"): void {
  if (!hasMenu.value) return;
  menuMode.value = mode;
  menuOpen.value = true;
}

function onTriggerClick(toggle: () => void): void {
  if (!menuOpen.value) menuMode.value = "main";
  toggle();
}

/** UiMenu's trigger props, with ↓/↑ opening the main menu (not a "Move to…" list left over). */
function triggerBindings<T extends { onKeydown: (event: KeyboardEvent) => void }>(triggerProps: T): T {
  return {
    ...triggerProps,
    onKeydown: (event: KeyboardEvent) => {
      if (!menuOpen.value && (event.key === "ArrowDown" || event.key === "ArrowUp")) menuMode.value = "main";
      triggerProps.onKeydown(event);
    },
  };
}

function onKeydown(event: KeyboardEvent): void {
  // Enter/Space/arrows stay with the focused button (open the card / the "⋯" menu); the open
  // menu itself is teleported, so its keys never reach the card.
  if (props.ghost || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
  const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
  const isMenuKey = key === "ContextMenu" || (key === "F10" && event.shiftKey);
  const isChange = key === "m" || key === "p" || key === "Delete" || key === "Backspace" || isMenuKey;
  if (!isChange || !props.canManage) return;
  event.preventDefault();
  event.stopPropagation();
  if (scheduled.value) {
    emit("blocked", props.issue);
    return;
  }
  if (props.busy) return;
  if (key === "m") openMenu("move");
  else if (key === "p") emit("promote", props.issue);
  else if (isMenuKey) openMenu("main");
  else emit("delete", props.issue);
}

function onPointerDown(event: PointerEvent): void {
  if (props.ghost || !rootEl.value) return;
  if (event.target instanceof HTMLElement && event.target.closest(".issue-card__menu")) return;
  emit("pointerdown", event, props.issue, rootEl.value);
}

defineExpose({ focus: () => openEl.value?.focus({ preventScroll: false }) });
</script>

<template>
  <div v-if="ghost" class="issue-card is-ghost" aria-hidden="true">
    <div class="issue-card__open">
      <span class="issue-card__title">{{ title }}</span>
      <span v-if="issue.notes" class="issue-card__notes">{{ issue.notes }}</span>
      <span class="issue-card__meta">
        <span class="issue-card__category">
          <span class="issue-card__dot" :style="{ backgroundColor: issue.categoryColor }" />
          <span class="issue-card__category-name">{{ issue.categoryName }}</span>
        </span>
      </span>
    </div>
  </div>
  <li
    v-else
    ref="rootEl"
    class="issue-card"
    :class="{
      'is-scheduled': scheduled,
      'is-draggable': canManage && !scheduled,
      'is-dragging': dragging,
      'is-busy': busy,
      'has-menu': hasMenu,
    }"
    :data-issue-id="issue.id"
    :aria-busy="busy || undefined"
    @keydown="onKeydown"
    @pointerdown="onPointerDown"
  >
    <button
      ref="openEl"
      type="button"
      class="issue-card__open"
      :aria-describedby="describedBy"
      :aria-keyshortcuts="hasMenu ? 'M P Delete' : undefined"
      @click="emit('open', issue)"
    >
      <span class="issue-card__title">{{ title }}</span>
      <span v-if="issue.notes" class="issue-card__notes">{{ issue.notes }}</span>
      <span :id="metaId" class="issue-card__meta">
        <span class="issue-card__category">
          <span class="issue-card__dot" :style="{ backgroundColor: issue.categoryColor }" aria-hidden="true" />
          <span class="issue-card__category-name">{{ issue.categoryName }}</span>
        </span>
        <UiBadge v-if="scheduled" tone="success">Scheduled</UiBadge>
      </span>
    </button>

    <div v-if="hasMenu" class="issue-card__menu">
      <UiMenu v-model:open="menuOpen" :items="menuItems" placement="bottom-end">
        <template #trigger="{ toggle, triggerProps }">
          <UiIconButton
            :label="`Actions for ${title}`"
            size="sm"
            :tooltip="false"
            v-bind="triggerBindings(triggerProps)"
            :disabled="busy"
            @click="onTriggerClick(toggle)"
          >
            <Ellipsis :size="16" />
          </UiIconButton>
        </template>
      </UiMenu>
    </div>
  </li>
</template>

<style scoped>
.issue-card {
  position: relative;
  border: 1px solid var(--border-default);
  border-radius: var(--radius-md);
  background-color: var(--bg-surface);
  box-shadow: var(--shadow-xs);
  transition: border-color var(--dur-fast) var(--ease-standard), box-shadow var(--dur-fast) var(--ease-standard),
    opacity var(--dur-fast) var(--ease-standard);
}
.issue-card:hover,
.issue-card:focus-within {
  border-color: var(--border-strong);
}
/* Dragging moves the card, not its text. */
.issue-card.is-draggable {
  user-select: none;
  -webkit-user-select: none;
}
.issue-card.is-dragging {
  border-style: dashed;
  border-color: var(--border-strong);
  box-shadow: none;
  opacity: 0.45;
}
.issue-card.is-busy {
  opacity: 0.7;
}
.issue-card.is-scheduled {
  border-style: dashed;
  background-color: var(--bg-subtle);
  box-shadow: none;
}
.issue-card.is-ghost {
  border-color: var(--accent-border);
  box-shadow: var(--shadow-lg);
  transform: rotate(1.5deg);
}
@media (prefers-reduced-motion: reduce) {
  .issue-card {
    transition: none;
  }
  .issue-card.is-ghost {
    transform: none;
  }
}

.issue-card__open {
  display: flex;
  flex-direction: column;
  gap: var(--space-1-5);
  width: 100%;
  min-height: 44px;
  padding: var(--space-2-5) var(--space-3);
  border: 0;
  border-radius: inherit;
  background: transparent;
  color: inherit;
  text-align: left;
  cursor: pointer;
}
.issue-card.is-draggable .issue-card__open {
  cursor: grab;
}
.issue-card.has-menu .issue-card__open {
  padding-right: calc(var(--space-3) + 28px);
}
.issue-card__open:focus-visible {
  outline: 2px solid var(--focus-ring);
  outline-offset: 2px;
}
@media (pointer: coarse) {
  .issue-card.has-menu .issue-card__open {
    padding-right: calc(var(--space-3) + 40px);
  }
}

.issue-card__title {
  display: -webkit-box;
  overflow: hidden;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 3;
  line-clamp: 3;
  font-size: var(--fs-14);
  line-height: var(--lh-14);
  font-weight: var(--fw-medium);
  color: var(--text-primary);
  overflow-wrap: anywhere;
}
.issue-card.is-scheduled .issue-card__title {
  color: var(--text-secondary);
}
.issue-card__notes {
  display: -webkit-box;
  overflow: hidden;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  line-clamp: 2;
  font-size: var(--fs-12);
  line-height: var(--lh-12);
  color: var(--text-tertiary);
  white-space: pre-line;
  overflow-wrap: anywhere;
}
.issue-card__meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  min-width: 0;
}
.issue-card__category {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1-5);
  min-width: 0;
  font-size: var(--fs-12);
  line-height: var(--lh-12);
  color: var(--text-secondary);
}
.issue-card__dot {
  flex-shrink: 0;
  width: 8px;
  height: 8px;
  border-radius: var(--radius-full);
}
.issue-card__category-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.issue-card__menu {
  position: absolute;
  top: var(--space-1-5);
  right: var(--space-1-5);
  color: var(--text-tertiary);
}

@media (forced-colors: active) {
  .issue-card {
    border: 1px solid CanvasText;
  }
}
</style>
