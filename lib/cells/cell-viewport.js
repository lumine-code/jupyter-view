"use strict";

const { AnimationFrame } = require("lumine");

// Keep cell shells in document order so native scrolling, selection and
// drag targets keep working even before the expensive contents are ready.
const FRAME_BUDGET = 4;

module.exports = class CellViewport {
  constructor(view) {
    this.view = view;
    this.cells = new Map();
    this.incoming = new Set();
    this.outgoing = new Map();
    this.frame = new AnimationFrame();
  }

  attach() {
    this.detach();
    const root = this.view.cellsContainer;
    if (!root || this.view.destroyed) return;
    this.root = root;
    this.window = root.ownerDocument.defaultView;
    root.addEventListener("scroll", this.rememberScroll, true);
    const observer = new this.window.IntersectionObserver(
      (entries) => {
        if (observer !== this.observer || !root.isConnected || !root.clientHeight) return;
        for (const { target, isIntersecting, boundingClientRect } of entries) {
          const cell = this.cells.get(target);
          if (!cell) continue;
          if (isIntersecting) {
            this.outgoing.delete(cell);
            if (cell.contentDeferred) this.incoming.add(cell);
          } else {
            this.incoming.delete(cell);
            if (!cell.contentDeferred && boundingClientRect.height > 0)
              this.outgoing.set(cell, boundingClientRect.height);
          }
        }
        this.schedule();
      },
      { root, rootMargin: "400px 0px" },
    );
    this.observer = observer;
    for (const element of this.cells.keys()) observer.observe(element);
  }

  // Save nested scroll offsets on actual movement. Reading them while
  // retiring several cells would force layout between consecutive patches.
  rememberScroll = ({ target }) => {
    if (target === this.root || !target.matches(".cell-editor-container, .jupyter-outputs")) return;
    const element = target.closest(".jupyter-cell");
    const cell = this.cells.get(element) ?? this.view.getCellView(element?.dataset.cellId);
    if (!cell) return;
    const key = target === cell.editorContainer ? "input" : "output";
    cell.scrollOffsets ??= {};
    cell.scrollOffsets[key] = { top: target.scrollTop, left: target.scrollLeft };
  };

  detach() {
    this.root?.removeEventListener("scroll", this.rememberScroll, true);
    this.root = null;
    this.observer?.disconnect();
    this.observer = null;
    this.frame.cancel();
    this.incoming.clear();
    this.outgoing.clear();
    this.scrolled = false;
    this.window = null;
  }

  watch(cell) {
    this.cells.set(cell.element, cell);
    this.observer?.observe(cell.element);
  }

  forget(cell) {
    this.cells.delete(cell.element);
    this.observer?.unobserve(cell.element);
    this.incoming.delete(cell);
    this.outgoing.delete(cell);
  }

  // Explicit navigation, a focused control or a drag can keep a cell
  // mounted outside the window. Recheck once that interaction ends.
  recheck(cell) {
    if (!this.cells.has(cell.element)) return;
    this.forget(cell);
    this.watch(cell);
  }

  schedule() {
    if (this.observer && (this.incoming.size || this.outgoing.size))
      this.frame.schedule(this.window, this.flush);
  }

  flush = () => {
    const root = this.view.cellsContainer;
    if (!root?.isConnected || !root.clientHeight) return;
    const deadline = this.window.performance.now() + FRAME_BUDGET;
    for (const [cell, height] of this.outgoing) {
      this.outgoing.delete(cell);
      cell.defer(height);
      if (this.window.performance.now() >= deadline) break;
    }

    // Both thumb drags and wheel bursts can traverse many cells per
    // frame. Don't construct fragment editors that will leave immediately.
    if (!this.scrolled && !this.view.pageScroller?.active) {
      for (const cell of this.incoming) {
        if (this.window.performance.now() >= deadline) break;
        this.incoming.delete(cell);
        cell.materialize({ fromViewport: true });
      }
    }
    this.scrolled = false;
    this.schedule();
  };

  destroy() {
    this.detach();
    this.frame.dispose();
    this.cells.clear();
  }
};
