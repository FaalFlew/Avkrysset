// src/components/board/useBoardDrag.ts — pointer drag of issue cards between board panels
// (mouse and pen; touch uses the card's "Move to…" menu, so scrolling the board is never hijacked).
//
//   const drag = useBoardDrag({ scroller, canDrag, onDrop });
//   <IssueCard @pointerdown="drag.onPointerDown" />      // arms; the drag starts after 5 px
//   <section :data-panel-drop="panel.id">                 // drop targets (the column)
//   <div :data-panel-scroll>                              // a column's scrolling card list
//   card @open → if (drag.consumeClickSuppression()) return;
//
// While dragging: `state` gives the pointer position, the grab offset and the card size (the view
// renders a ghost card there) and the panel under the pointer. The board scrolls sideways when the
// pointer is near its left/right edge, and a column list scrolls near its top/bottom edge.
// Esc, a lost pointer (pointercancel) or the window losing focus cancels. Dropping on another
// panel calls onDrop(issue, panelId); dropping anywhere else does nothing.

import { onBeforeUnmount, reactive, type Ref } from "vue";
import type { Issue } from "@/types/org";

const THRESHOLD_PX = 5;
const EDGE_PX = 56;
const MAX_SCROLL_PX = 18;

export interface BoardDragState {
  active: boolean;
  issue: Issue | null;
  fromPanelId: string | null;
  /** The panel under the pointer (null outside every panel). */
  overPanelId: string | null;
  x: number;
  y: number;
  offsetX: number;
  offsetY: number;
  width: number;
}

export interface BoardDragOptions {
  /** The horizontal scroller holding the columns (auto-scrolls at its edges). */
  scroller: Ref<HTMLElement | null>;
  canDrag: (issue: Issue) => boolean;
  onDrop: (issue: Issue, toPanelId: string) => void;
}

/** Which panel (data-panel-drop) is at a viewport point. */
function panelAt(x: number, y: number): string | null {
  const el = document.elementFromPoint(x, y);
  return el?.closest<HTMLElement>("[data-panel-drop]")?.dataset.panelDrop ?? null;
}

/** Scroll speed for a pointer `distance` px inside an edge zone (0 outside it). */
function edgeSpeed(distance: number): number {
  if (distance >= EDGE_PX) return 0;
  return Math.ceil(MAX_SCROLL_PX * (1 - Math.max(0, distance) / EDGE_PX));
}

export function useBoardDrag(options: BoardDragOptions) {
  const state = reactive<BoardDragState>({
    active: false,
    issue: null,
    fromPanelId: null,
    overPanelId: null,
    x: 0,
    y: 0,
    offsetX: 0,
    offsetY: 0,
    width: 0,
  });

  let pending: { pointerId: number; startX: number; startY: number; issue: Issue; el: HTMLElement } | null = null;
  let suppressClick = false;
  let frame = 0;

  function listen(on: boolean): void {
    if (on) {
      window.addEventListener("pointermove", onPointerMove, { passive: false });
      window.addEventListener("pointerup", onPointerUp);
      window.addEventListener("pointercancel", cancel);
      window.addEventListener("blur", cancel);
      window.addEventListener("keydown", onKeydown, true);
    } else {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("blur", cancel);
      window.removeEventListener("keydown", onKeydown, true);
    }
  }

  function onPointerDown(event: PointerEvent, issue: Issue, el: HTMLElement): void {
    if (state.active || pending) return;
    if (event.button !== 0 || event.pointerType === "touch" || !options.canDrag(issue)) return;
    pending = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, issue, el };
    listen(true);
  }

  function start(event: PointerEvent): void {
    if (!pending) return;
    const rect = pending.el.getBoundingClientRect();
    state.issue = pending.issue;
    state.fromPanelId = pending.issue.issuePanelId;
    state.offsetX = pending.startX - rect.left;
    state.offsetY = pending.startY - rect.top;
    state.width = rect.width;
    state.active = true;
    try {
      pending.el.setPointerCapture(event.pointerId);
    } catch {
      // The pointer may already be gone; window listeners still finish the drag.
    }
    document.documentElement.classList.add("is-board-dragging");
    frame = requestAnimationFrame(autoScroll);
  }

  function onPointerMove(event: PointerEvent): void {
    if (!pending || event.pointerId !== pending.pointerId) return;
    if (!state.active) {
      const dx = event.clientX - pending.startX;
      const dy = event.clientY - pending.startY;
      if (Math.hypot(dx, dy) < THRESHOLD_PX) return;
      start(event);
    }
    event.preventDefault();
    state.x = event.clientX;
    state.y = event.clientY;
    state.overPanelId = panelAt(event.clientX, event.clientY);
  }

  function autoScroll(): void {
    if (!state.active) return;
    const scroller = options.scroller.value;
    let scrolled = false;
    if (scroller) {
      const rect = scroller.getBoundingClientRect();
      const left = edgeSpeed(state.x - rect.left);
      const right = edgeSpeed(rect.right - state.x);
      if (left > 0 && scroller.scrollLeft > 0) {
        scroller.scrollLeft -= left;
        scrolled = true;
      } else if (right > 0 && scroller.scrollLeft + scroller.clientWidth < scroller.scrollWidth) {
        scroller.scrollLeft += right;
        scrolled = true;
      }
    }
    const list = document.elementFromPoint(state.x, state.y)?.closest<HTMLElement>("[data-panel-scroll]");
    if (list) {
      const rect = list.getBoundingClientRect();
      const up = edgeSpeed(state.y - rect.top);
      const down = edgeSpeed(rect.bottom - state.y);
      if (up > 0 && list.scrollTop > 0) {
        list.scrollTop -= up;
        scrolled = true;
      } else if (down > 0 && list.scrollTop + list.clientHeight < list.scrollHeight) {
        list.scrollTop += down;
        scrolled = true;
      }
    }
    if (scrolled) state.overPanelId = panelAt(state.x, state.y);
    frame = requestAnimationFrame(autoScroll);
  }

  function finish(): void {
    if (pending) {
      try {
        if (pending.el.hasPointerCapture(pending.pointerId)) pending.el.releasePointerCapture(pending.pointerId);
      } catch {
        // already released
      }
    }
    pending = null;
    listen(false);
    cancelAnimationFrame(frame);
    frame = 0;
    document.documentElement.classList.remove("is-board-dragging");
    state.active = false;
    state.issue = null;
    state.fromPanelId = null;
    state.overPanelId = null;
  }

  function onPointerUp(event: PointerEvent): void {
    if (!pending || event.pointerId !== pending.pointerId) return;
    if (!state.active) {
      finish(); // a plain click: the card's click handler opens it
      return;
    }
    const issue = state.issue;
    const from = state.fromPanelId;
    const target = panelAt(event.clientX, event.clientY) ?? state.overPanelId;
    suppressClick = true;
    // The click that follows this pointerup (if any) arrives in the same task; drop the flag after.
    window.setTimeout(() => {
      suppressClick = false;
    }, 0);
    finish();
    if (issue && target && from && target.toLowerCase() !== from.toLowerCase()) options.onDrop(issue, target);
  }

  function cancel(): void {
    if (!pending) return;
    if (state.active) {
      suppressClick = true;
      window.setTimeout(() => {
        suppressClick = false;
      }, 0);
    }
    finish();
  }

  function onKeydown(event: KeyboardEvent): void {
    if (event.key !== "Escape" || !state.active) return;
    event.preventDefault();
    event.stopPropagation();
    cancel();
  }

  /** True once after a drag ended (the click it produced must not open the card). */
  function consumeClickSuppression(): boolean {
    if (!suppressClick) return false;
    suppressClick = false;
    return true;
  }

  onBeforeUnmount(finish);

  return { state, onPointerDown, consumeClickSuppression, cancel };
}
