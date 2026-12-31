const { CompositeDisposable, Disposable } = require("lumine");

const LINTER_SEVERITIES = new Set(["error", "warning", "info", "hint"]);

class NotebookScrollmap {
  constructor(editor, Simplemap) {
    this.editor = editor;
    this.Simplemap = Simplemap;
    this.headers = [];
    this.headerIndexes = new WeakMap();
    this.linterMessages = [];
    this.scrollmap = null;
    this.frame = null;
    this.observedContainer = null;
    this.selectionDispose = null;
    this.disposables = new CompositeDisposable();
    this.resizeObserver = null;
    this.destroyed = false;

    this.disposables.add(
      editor.observeNavigationHeaders((headers, options = {}) => {
        if (options.stateChanges) {
          if (!options.instant) {
            if (!options.stateChanges.length) return;
            if (this.updateVisibleMarkers(options.stateChanges)) return;
          }
          this.scheduleUpdate();
          return;
        }
        this.roots = headers || [];
        this.headers = flattenHeaders(this.roots);
        const indexes = new Map();
        this.headerIndexes = new WeakMap();
        for (const header of this.headers) {
          const index = indexes.get(header.cellIndex) ?? 0;
          this.headerIndexes.set(header, index);
          indexes.set(header.cellIndex, index + 1);
        }
        this.scheduleUpdate();
      }),
      editor.onDidChange?.(() => this.scheduleUpdate()),
      lumine.workspace.onDidChangeActivePaneItem((item) => {
        if (item === this.editor) {
          this.scheduleUpdate();
        }
      }),
      lumine.config.onDidChange("jupyter-view.scrollmap.enabled", () => this.scheduleUpdate()),
      lumine.config.onDidChange("jupyter-view.scrollmap.threshold", () => this.scheduleUpdate()),
      lumine.config.onDidChange("jupyter-view.scrollmap.depth", () => this.scheduleUpdate()),
      lumine.config.onDidChange("jupyter-view.input.maxHeight", () => this.scheduleUpdate()),
      lumine.config.onDidChange("jupyter-view.output.maxHeight", () => this.scheduleUpdate()),
      new Disposable(() => this.resizeObserver?.disconnect()),
      new Disposable(() => this.geometrySubscription?.dispose()),
      new Disposable(() => this.presentationAnchor?.remove()),
    );

    this.insertScrollmap();
    this.attachSelectionListener();
    this.scheduleUpdateAfterLoad();
    this.scheduleUpdate();
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.frame !== null) {
      this.frame.dispose();
      this.frame = null;
    }
    this.disposables.dispose();
    this.resizeObserver = null;
    this.resizeWindow = null;
    this.scrollmap?.destroy();
    this.scrollmap = null;
    this.editor = null;
    this.headers = [];
    this.roots = this.projection = this.afterMotion = null;
    this.selectionDispose = null;
  }

  // While the notebook is moving, only its visible heading classes change.
  // A geometry change still requests the full projection. Recheck positions
  // at rest too, when deferred Markdown may have replaced its placeholder.
  updateVisibleMarkers(changes) {
    if (this.editor?.isPaneInactive?.()) return false;
    if (!this.projection || this.frame) return false;
    const view = this.editor?.view;
    const motion = view?.pageScroller;
    // A precision device can already have issued scrollend for the current
    // pulse. Share the viewport's quiet period before measuring all headings.
    const finished = view?.cellViewport?.whenScrollEnds() ?? (motion?.active && motion.finished);
    if (!finished?.then) return false;
    const { items, markerFor } = this.projection;
    let updated = false;
    for (const { path } of changes) {
      let header;
      let branch = this.roots;
      for (const index of path) {
        header = branch[index];
        branch = header.children;
      }
      const marker = markerFor.get(header);
      if (!marker) continue;
      marker.cls = headerClasses(header);
      updated = true;
    }
    if (updated) this.scrollmap.setItems(items);
    if (finished !== this.afterMotion) {
      this.afterMotion = finished;
      finished.then(() => {
        if (this.destroyed || this.afterMotion !== finished) return;
        this.afterMotion = null;
        this.scheduleUpdate();
      });
    }
    return true;
  }

  scheduleUpdate() {
    if (this.destroyed || this.editor?.isPaneInactive?.()) return;
    if (this.frame !== null) return;
    this.frame = lumine.views.readDocument(() => {
      this.frame = null;
      this.update();
    });
  }

  scheduleUpdateAfterLoad() {
    const loadingPromise = this.editor?._loadingPromise;
    if (!loadingPromise) return;
    loadingPromise.finally(() => {
      if (this.editor) {
        this.scheduleUpdate();
      }
    });
  }

  insertScrollmap() {
    if (this.editor?.isPaneInactive?.()) return false;
    const notebookElement = this.editor?.view?.element;
    if (!notebookElement) {
      return false;
    }

    if (!this.scrollmap) {
      this.scrollmap = new this.Simplemap();
      this.scrollmap.element.classList.add("jupyter-header-map");
      // The track is a core-owned sibling layer and need not travel with the
      // notebook DOM. A private, hidden participant follows notebook adoption
      // without claiming the notebook view's own presentation registration.
      this.presentationAnchor = notebookElement.ownerDocument.createElement("span");
      this.presentationAnchor.hidden = true;
      notebookElement.appendChild(this.presentationAnchor);
      this.disposables.add(lumine.views.addWindowParticipant(this.presentationAnchor, this));
    }

    const container = this.editor.view.cellsContainer;
    this.scrollmap.setScrollElement?.(container);
    const track = container && lumine.scrollbars.getVerticalTrack(container);
    if (track && this.scrollmap.element.parentNode !== track)
      track.appendChild(this.scrollmap.element);
    else if (
      !track &&
      !this.scrollmap.setScrollElement &&
      this.scrollmap.element.parentNode !== notebookElement
    )
      notebookElement.appendChild(this.scrollmap.element);
    if (container !== this.geometryContainer) {
      this.geometrySubscription?.dispose();
      this.geometryContainer = container;
      this.geometrySubscription = container
        ? lumine.scrollbars.observe(container, () => this.scheduleUpdate())
        : null;
    }
    this.bindResizeObserver();
    return true;
  }

  didAttachToWindow() {
    this.bindResizeObserver();
    this.scheduleUpdate();
  }

  bindResizeObserver() {
    if (this.destroyed) return;
    const element = this.editor?.view?.element;
    if (!element) return;
    const window = element.ownerDocument.defaultView;
    if (this.resizeWindow === window) return;
    this.resizeObserver?.disconnect();
    this.resizeWindow = window;
    const observer = new window.ResizeObserver(() => {
      if (this.resizeObserver === observer) this.scheduleUpdate();
    });
    this.resizeObserver = observer;
    this.observedContainer = null;
    const container = this.editor.view.cellsContainer;
    if (container) {
      observer.observe(container);
      this.observedContainer = container;
    }
  }

  update() {
    this.projection = null;
    if (!this.editor || !this.Simplemap || this.editor.isPaneInactive?.()) return;
    if (!this.insertScrollmap()) {
      return;
    }

    if (!this.isEnabled()) {
      this.scrollmap.element.style.display = "none";
      this.scrollmap.setItems([]);
      return;
    }

    const view = this.editor.view;
    const container = view?.cellsContainer;
    if (!container || !this.scrollmap) {
      return;
    }
    this.attachSelectionListener();
    this.scrollmap.element.style.display = "block";

    if (this.observedContainer !== container) {
      this.resizeObserver.disconnect();
      this.resizeObserver.observe(container);
      this.observedContainer = container;
    }

    // Sample the extent from the same layout as the cell and heading positions.
    const { scrollHeight, clientHeight } = container;
    if (scrollHeight <= clientHeight) {
      this.scrollmap.setItems([]);
      return;
    }

    // One read of the shared container, and one heading query per cell, for
    // this geometry snapshot. A later render can replace the cell DOM.
    const markerFor = new WeakMap();
    this.layoutSnapshot = {
      container,
      top: container.getBoundingClientRect().top,
      scrollTop: container.scrollTop,
      scrollHeight,
      offsets: new Map(),
      headings: new Map(),
      markerFor,
    };
    const threshold = this.getThreshold();
    const items = [];
    try {
      for (const marker of this.markers(container)) {
        if (!marker) continue;
        items.push(marker);
        // Once the strip is suppressed no later measurement can change it.
        if (threshold > 0 && items.length > threshold) {
          items.length = 0;
          break;
        }
      }
    } finally {
      this.layoutSnapshot = null;
    }
    items.sort((a, b) => a.prc - b.prc);
    this.projection = { items, markerFor };
    this.scrollmap.setItems(items);
  }

  isEnabled() {
    return lumine.config.get("jupyter-view.scrollmap.enabled") !== false;
  }

  getThreshold() {
    return lumine.config.get("jupyter-view.scrollmap.threshold") || 0;
  }

  getDepth() {
    return lumine.config.get("jupyter-view.scrollmap.depth") || 0;
  }

  attachSelectionListener() {
    const view = this.editor?.view;
    if (this.selectionDispose || !view?.onDidChangeSelection) return;
    this.selectionDispose = view.onDidChangeSelection(() => this.scheduleUpdate());
    this.disposables.add(this.selectionDispose);
  }

  topInContainer(element, container) {
    const snapshot = this.layoutSnapshot;
    if (snapshot?.container !== container) return elementTopInContainer(element, container);
    if (!snapshot.offsets.has(element))
      snapshot.offsets.set(
        element,
        snapshot.scrollTop + element.getBoundingClientRect().top - snapshot.top,
      );
    return snapshot.offsets.get(element);
  }

  totalHeight(container) {
    return this.layoutSnapshot?.container === container
      ? this.layoutSnapshot.scrollHeight
      : container.scrollHeight;
  }

  markerForHeader(header, container) {
    const cell = this.editor.document?.cells?.[header.cellIndex];
    const cellView = cell ? this.editor.view?.getCellView(cell.id) : null;
    const cellElement = cellView?.element;
    if (!cellElement) return null;

    const y = this.getHeaderOffset(header, cellView, cellElement, container);
    const prc = clamp((y / this.totalHeight(container)) * 100, 0, 100);
    const marker = { prc, cls: headerClasses(header) };
    this.layoutSnapshot?.markerFor.set(header, marker);
    return marker;
  }

  *markers(container) {
    const view = this.editor?.view;
    const mode = view?.getMode?.() === "edit" ? "edit" : "command";
    for (const { index, active } of this.getMarkedCellIndexes(view)) {
      const cell = this.editor.document?.cells?.[index];
      const element = cell ? view.getCellView(cell.id)?.element : null;
      if (!element) continue;

      const top = this.topInContainer(element, container);
      const bottom = top + element.offsetHeight;
      const prc = clamp((top / this.totalHeight(container)) * 100, 0, 100);
      const end = clamp((bottom / this.totalHeight(container)) * 100, prc, 100);

      yield {
        prc,
        end,
        cls: active
          ? `marker-jupyter-active marker-jupyter-active-${mode}`
          : "marker-jupyter-selected",
      };
    }

    const depth = this.getDepth();
    for (const header of this.headers) {
      if (depth <= 0 || (header.level || 1) <= depth) yield this.markerForHeader(header, container);
    }
    for (const message of this.linterMessages)
      yield this.markerForLinterMessage(message, container);
  }

  setLinterMessages(messages) {
    const list = Array.isArray(messages) ? messages : [];
    if (!this.editor?.ownsLinterMessage) {
      this.linterMessages = [];
      this.scheduleUpdate();
      return;
    }
    this.linterMessages = list.filter((m) => this.editor.ownsLinterMessage(m));
    this.scheduleUpdate();
  }

  markerForLinterMessage(message, container) {
    if (!this.editor?.getLinterMessageCellIndex) return null;
    const cellIndex = this.editor.getLinterMessageCellIndex(message);
    if (cellIndex == null || cellIndex < 0) return null;
    const cell = this.editor.document?.cells?.[cellIndex];
    if (!cell) return null;
    const cellView = this.editor.view?.getCellView(cell.id);
    const cellElement = cellView?.element;
    if (!cellElement) return null;

    const position = message?.location?.position;
    const startRow = position?.start?.row ?? 0;
    const endRow = position?.end?.row ?? startRow;

    const cellTopInContainer = this.topInContainer(cellElement, container);
    const cellEditor = cellView.editor;
    const cellEditorElement = cellView.editorElement;
    const range = cellView.contentDeferred ? null : rowPixelRange(cellEditor, startRow, endRow);

    let top;
    let bottom;
    if (cellEditorElement && range) {
      const editorTop = this.topInContainer(cellEditorElement, container);
      top = editorTop + range.top;
      bottom = editorTop + range.bottom;
    } else {
      top = cellTopInContainer;
      bottom = cellTopInContainer + cellElement.offsetHeight;
    }

    const prc = clamp((top / this.totalHeight(container)) * 100, 0, 100);
    const end = clamp((bottom / this.totalHeight(container)) * 100, prc, 100);
    // Hints render here unlike marker-linter's opt-in: this strip is only
    // jupyter-view's own, so a parallel setting would double a niche view's
    // config surface for nothing.
    const severity = normalizeLinterSeverity(message?.severity);

    return {
      prc,
      end,
      cls: `left marker-linter ${severity}`,
    };
  }

  getMarkedCellIndexes(view) {
    if (!view) return [];
    const cells = new Map();
    for (const index of view.getSelectedCells?.() || []) {
      cells.set(index, { index, active: false, selected: true });
    }

    const activeIndex = this.editor?.activeCellIndex;
    if (activeIndex != null && activeIndex >= 0) {
      const existing = cells.get(activeIndex);
      cells.set(activeIndex, {
        index: activeIndex,
        active: true,
        selected: Boolean(existing?.selected),
      });
    }

    return Array.from(cells.values()).sort((a, b) => a.index - b.index);
  }

  getHeaderOffset(header, cellView, cellElement, container) {
    if (cellView.contentDeferred) return this.topInContainer(cellElement, container);
    const heading = this.findRenderedHeading(header, cellElement);
    if (heading) {
      return this.topInContainer(heading, container);
    }

    const editorElement = cellView.editorElement;
    const editor = cellView.editor;
    if (editorElement && editor) {
      const range = rowPixelRange(editor, header.cellRow || 0, header.cellRow || 0);
      if (range) return this.topInContainer(editorElement, container) + range.top;
    }

    return this.topInContainer(cellElement, container);
  }

  findRenderedHeading(header, cellElement) {
    const cached = this.layoutSnapshot?.headings;
    let headings = cached?.get(cellElement);
    if (!headings) {
      headings = Array.from(
        cellElement.querySelectorAll(
          ".markdown-rendered h1, .markdown-rendered h2, .markdown-rendered h3, " +
            ".markdown-rendered h4, .markdown-rendered h5, .markdown-rendered h6",
        ),
      );
      cached?.set(cellElement, headings);
    }
    if (!headings.length) return null;

    const indexInCell = this.headerIndexes.get(header) ?? 0;

    return headings[indexInCell] || headings[0];
  }
}

function headerClasses(header) {
  const level = Math.max(1, Math.min(header.level || 1, 6));
  const cls = [`marker-jupyter-h${level}`];
  if (header.visibility > 0) cls.push("visible");
  if (header.currentCount > 0 || header.stackCount > 0) cls.push("current");
  return cls.join(" ");
}

function flattenHeaders(headers, result = []) {
  for (const header of headers) {
    result.push(header);
    flattenHeaders(header.children || [], result);
  }
  return result;
}

function elementTopInContainer(element, container) {
  const elementRect = element.getBoundingClientRect();
  const containerRect = container.getBoundingClientRect();
  return container.scrollTop + elementRect.top - containerRect.top;
}

function rowPixelRange(editor, startRow, endRow) {
  const component = editor?.getElement?.()?.component;
  if (!component) return null;
  const start = editor.screenPositionForBufferPosition([startRow, 0]);
  const end = editor.screenPositionForBufferPosition([endRow, Infinity]);
  return {
    top: component.pixelPositionAfterBlocksForRow(start.row),
    bottom: component.pixelPositionAfterBlocksForRow(end.row) + component.getLineHeight(),
  };
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function normalizeLinterSeverity(severity) {
  if (LINTER_SEVERITIES.has(severity)) return severity;
  // Reachable in a release build: the hub validates severities only in dev mode,
  // so degrade a stray one to the neutral middle rather than paint it as error.
  return "info";
}

// Exposed for the specs: the class needs a live editor, this does not.
NotebookScrollmap.normalizeLinterSeverity = normalizeLinterSeverity;
NotebookScrollmap.rowPixelRange = rowPixelRange;

module.exports = NotebookScrollmap;
