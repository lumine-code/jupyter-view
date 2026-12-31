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
    this.pendingChecks = new Set();
    this.pendingScrolls = new Set();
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
        if (observer !== this.observer || !root.isConnected) return;
        if (this.inactive()) {
          this.deferChecks(entries);
          return;
        }
        if (!root.clientHeight) return;
        for (const { target, isIntersecting, boundingClientRect } of entries) {
          const cell = this.cells.get(target);
          if (!cell) continue;
          cell.setPreviewVisible(isIntersecting);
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
    if (target === this.root) return this.revealPreviews();
    if (!target.matches(".cell-editor-container, .jupyter-outputs")) return;
    if (this.inactive()) {
      this.pendingScrolls.add(target);
      return;
    }
    const element = target.closest(".jupyter-cell");
    const cell = this.cells.get(element) ?? this.view.getCellView(element?.dataset.cellId);
    if (!cell) return;
    const key = target === cell.editorContainer ? "input" : "output";
    cell.scrollOffsets ??= {};
    cell.scrollOffsets[key] = { top: target.scrollTop, left: target.scrollLeft };
  };

  // The thumb can jump beyond the observer margin in a single frame.
  // Reveal the new previews before paint, without constructing editors.
  revealPreviews() {
    const root = this.root;
    if (!this.view.deferPreviews || !root?.isConnected) return;
    if (this.inactive()) {
      this.pendingPreviews = true;
      return;
    }
    this.pendingPreviews = false;
    const bounds = root.getBoundingClientRect();
    if (!bounds.height) return;
    const rows = root.children;
    // Exclude the scroll-past-end spacer. Its box can be hidden and is
    // therefore not ordered with the cells above it.
    const count = Math.min(this.view.props.cells.length, rows.length);
    let low = 0;
    let high = count;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (rows[mid].getBoundingClientRect().bottom < bounds.top) low = mid + 1;
      else high = mid;
    }
    // Collect the entire visible band before changing any DOM.
    let end = low;
    while (end < count && rows[end].getBoundingClientRect().top <= bounds.bottom) end++;
    for (let i = low; i < end; i++) this.cells.get(rows[i])?.setPreviewVisible(true);
  }

  detach() {
    this.root?.removeEventListener("scroll", this.rememberScroll, true);
    this.root = null;
    this.observer?.disconnect();
    this.observer = null;
    this.frame.cancel();
    this.incoming.clear();
    this.outgoing.clear();
    this.pendingChecks.clear();
    this.pendingScrolls.clear();
    this.pendingPreviews = false;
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
    this.pendingChecks.delete(cell);
  }

  // Explicit navigation, a focused control or a drag can keep a cell
  // mounted outside the window. Recheck once that interaction ends.
  recheck(cell) {
    if (!this.cells.has(cell.element)) return;
    this.forget(cell);
    this.watch(cell);
  }

  inactive() {
    return this.view.props.editor?.isPaneInactive?.();
  }

  deferChecks(entries) {
    for (const { target, isIntersecting } of entries) {
      const cell = this.cells.get(target);
      if (cell && (isIntersecting || !cell.contentDeferred || cell.previewVisible))
        this.pendingChecks.add(cell);
    }
  }

  resume() {
    if (!this.observer) return;
    // Scroll events can arrive after the covering tab has taken over. Read
    // only surviving ports before a pending preview changes any cell boxes.
    for (const target of this.pendingScrolls)
      if (this.root.contains(target)) this.rememberScroll({ target });
    this.pendingScrolls.clear();
    if (this.pendingPreviews) this.revealPreviews();
    // A queued intersection or height can now describe a different viewport.
    // Re-observe just those cells, keeping the rest of a large notebook intact.
    this.deferChecks(this.observer.takeRecords());
    for (const cell of this.incoming) this.pendingChecks.add(cell);
    for (const cell of this.outgoing.keys()) this.pendingChecks.add(cell);
    this.frame.cancel();
    this.scrolled = false;
    for (const cell of this.pendingChecks) this.recheck(cell);
    this.pendingChecks.clear();
  }

  schedule() {
    if (this.observer && !this.inactive() && (this.incoming.size || this.outgoing.size))
      this.frame.schedule(this.window, this.flush);
  }

  flush = () => {
    const root = this.view.cellsContainer;
    if (!root?.isConnected || this.inactive() || !root.clientHeight) return;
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
