"use strict";

const { AnimationFrame } = require("lumine");

// Keep cell shells in document order so native scrolling, selection and
// drag targets keep working even before the expensive contents are ready.
const FRAME_BUDGET = 4;
const VIEWPORT_MARGIN = 400;
// Precision input can produce a separate scrollend for every pulse. Leave
// the mounted editors alone across short gaps while previews track the port.
const SCROLL_QUIET_MS = 50;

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
        // A resize or a change to an earlier cell can cross an edge of the
        // observed band without a scroll event.
        const visible = this.view.deferPreviews ? this.revealPreviews() : null;
        for (const { target, isIntersecting, boundingClientRect } of entries) {
          const cell = this.cells.get(target);
          if (!cell) continue;
          if (this.band && !this.band.has(target)) {
            if (isIntersecting) continue; // An entry from before a jump.
            observer.unobserve(target);
          }
          // A delayed exit can describe the previous side of a reversal.
          // The current visible rows were measured together above.
          const present = isIntersecting || !!visible?.has(target);
          cell.setPreviewVisible(present);
          if (present) {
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
      { root, rootMargin: `${VIEWPORT_MARGIN}px 0px` },
    );
    this.observer = observer;
    if (this.view.deferPreviews) this.band = new Set();
    for (const cell of this.cells.values()) {
      if (!this.band || cell.previewVisible || !cell.contentDeferred)
        observer.observe(cell.element);
    }
    if (this.band) this.revealPreviews();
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
    if (!root) return;
    if (!this.view.deferPreviews) {
      if (this.band || this.sizeObserver) {
        this.band = null;
        this.sizeObserver?.disconnect();
        this.sizeObserver = null;
        for (const element of this.cells.keys()) this.observer.observe(element);
      }
      return;
    }
    // At first attach the port can still be detached or have zero size.
    // Wait for that one box instead of subscribing to every cell first.
    if (!this.sizeObserver) {
      const observer = new this.window.ResizeObserver(() => {
        if (observer === this.sizeObserver) this.revealPreviews();
      });
      this.sizeObserver = observer;
      observer.observe(root);
    }
    if (!root.isConnected) return;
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
    const count =
      root.lastElementChild === this.view.refs.scrollTail ? rows.length - 1 : rows.length;
    let low = 0;
    let high = count;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (rows[mid].getBoundingClientRect().bottom < bounds.top - VIEWPORT_MARGIN) low = mid + 1;
      else high = mid;
    }
    // Include a neighbor at each end so an expanding viewport triggers the
    // observer even if every currently visible cell remains inside it.
    let end = low;
    const visible = new Set();
    while (end < count) {
      const rect = rows[end].getBoundingClientRect();
      if (rect.top > bounds.bottom + VIEWPORT_MARGIN) break;
      if (rect.bottom >= bounds.top && rect.top <= bounds.bottom) visible.add(rows[end]);
      end++;
    }
    this.observeBand(rows, Math.max(0, low - 2), Math.min(count, end + 2));
    for (const row of visible) this.cells.get(row)?.setPreviewVisible(true);
    return visible;
  }

  // Keep the native observer proportional to the viewport. A previously
  // visible cell gets one final measurement before it leaves observation,
  // including when the thumb skipped the observer's entire margin.
  observeBand(rows, first, end) {
    const next = new Set();
    for (let i = first; i < end; i++) {
      const row = rows[i];
      if (!this.cells.has(row)) continue;
      next.add(row);
      if (!this.band?.has(row)) this.observer.observe(row);
    }
    for (const row of this.band ?? this.cells.keys()) {
      if (next.has(row)) continue;
      this.observer.unobserve(row);
      const cell = this.cells.get(row);
      if (cell && (cell.previewVisible || !cell.contentDeferred)) this.observer.observe(row);
    }
    this.band = next;
  }

  detach() {
    this.root?.removeEventListener("scroll", this.rememberScroll, true);
    this.root = null;
    this.observer?.disconnect();
    this.observer = null;
    this.sizeObserver?.disconnect();
    this.sizeObserver = null;
    this.band = null;
    this.frame.cancel();
    this.incoming.clear();
    this.outgoing.clear();
    this.pendingChecks.clear();
    this.pendingScrolls.clear();
    this.pendingPreviews = false;
    this.finishScroll();
    this.window = null;
  }

  watch(cell) {
    this.cells.set(cell.element, cell);
    if (!this.view.deferPreviews || !cell.contentDeferred || cell.previewVisible)
      this.observer?.observe(cell.element);
  }

  forget(cell) {
    this.cells.delete(cell.element);
    this.band?.delete(cell.element);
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
    this.cells.set(cell.element, cell);
    this.observer?.observe(cell.element);
  }

  inactive() {
    return this.view.props.editor?.isPaneInactive?.();
  }

  didScroll() {
    if (this.window && !this.inactive())
      this.scrollDeadline = this.window.performance.now() + SCROLL_QUIET_MS;
  }

  get scrolling() {
    return (
      this.view.pageScroller?.active ||
      (this.scrollDeadline != null && this.window.performance.now() < this.scrollDeadline)
    );
  }

  whenScrollEnds() {
    if (!this.observer || !this.scrolling) return;
    this.scrollEnd ??= Promise.withResolvers();
    this.schedule();
    return this.scrollEnd.promise;
  }

  finishScroll() {
    this.scrollDeadline = null;
    this.scrollEnd?.resolve();
    this.scrollEnd = null;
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
    if (this.pendingPreviews || this.band) this.revealPreviews();
    // A queued intersection or height can now describe a different viewport.
    // Re-observe just those cells, keeping the rest of a large notebook intact.
    this.deferChecks(this.observer.takeRecords());
    for (const cell of this.incoming) this.pendingChecks.add(cell);
    for (const cell of this.outgoing.keys()) this.pendingChecks.add(cell);
    this.frame.cancel();
    this.finishScroll();
    for (const cell of this.pendingChecks) this.recheck(cell);
    this.pendingChecks.clear();
  }

  schedule() {
    if (
      this.observer &&
      !this.inactive() &&
      (this.incoming.size || this.outgoing.size || this.scrollEnd)
    )
      this.frame.schedule(this.window, this.flush);
  }

  flush = () => {
    const { root, observer } = this;
    if (!observer || !root.isConnected || this.inactive()) return;
    // Both creating and retiring a fragment updates language-service
    // bindings. On reversal the intersection observer can cancel both.
    if (this.scrolling) {
      this.schedule();
      return;
    }
    if (!root.clientHeight) return this.finishScroll();
    const deadline = this.window.performance.now() + FRAME_BUDGET;
    for (const [cell, height] of this.outgoing) {
      this.outgoing.delete(cell);
      cell.defer(height);
      // Creating or destroying an editor can synchronously close a tab or
      // move the notebook into another window with a new observer and queue.
      if (observer !== this.observer || !root.isConnected || this.inactive()) return;
      if (this.window.performance.now() >= deadline || this.scrolling) break;
    }

    for (const cell of this.incoming) {
      if (this.window.performance.now() >= deadline || this.scrolling) break;
      this.incoming.delete(cell);
      cell.materialize({ fromViewport: true });
      if (observer !== this.observer || !root.isConnected || this.inactive()) return;
    }
    if (!this.incoming.size && !this.outgoing.size && !this.scrolling) this.finishScroll();
    this.schedule();
  };

  destroy() {
    this.detach();
    this.frame.dispose();
    this.cells.clear();
  }
};
