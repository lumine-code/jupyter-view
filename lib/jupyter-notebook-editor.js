/**
 * JupyterNotebookEditor - the pane item for a Jupyter notebook.
 */

const { Emitter, CompositeDisposable, Disposable, Point, Range } = require("lumine");
const path = require("path");
const { showChrome } = require("./notebook-chrome");
const { renderMarkdown } = require("./markdown");
const PresentationFrames = require("./presentation-frames");
const { NotebookNavigation, buildNavigationTree } = require("./notebook-navigation");

const HISTORY_METADATA_KEY = "jupyter_view";
const HISTORY_STATE_KEY = "history_state";
const EMPTY_NAVIGATION_HEADINGS = Object.freeze([]);
const HEADING_INDEPENDENT_CHANGES = new Set(["notebook-metadata", "cell-language", "line-endings"]);

// Lazy load components
let NotebookView = null;

function getNotebookView() {
  if (!NotebookView) {
    NotebookView = require("./notebook-view");
  }
  return NotebookView;
}

/**
 * JupyterNotebookEditor is a view/editor for a NotebookDocument.
 * Multiple editors can share the same document (like Lumine's TextEditor/TextBuffer).
 */
class JupyterNotebookEditor {
  static deserialize(state, deserializeServices = null) {
    return new JupyterNotebookEditor(null, state, deserializeServices);
  }

  constructor(notebookDocument, deserializeState = null, deserializeServices = null) {
    this.emitter = new Emitter();
    this.disposables = new CompositeDisposable();
    this.activeCellIndex = 0;
    this.view = null;
    this.document = null;
    this._loading = false;
    this._loadError = null;
    this._destroyed = false;
    this.sourceEditor = null;
    this.deferredCellCursors = new Map();
    this.cellIdsByBuffer = new WeakMap();
    this.deserializeServices = deserializeServices;
    this._applyingRuntimeCellData = false;
    this._serializedSourceEditorState = null;

    // Clipboard for cut/copy/paste
    this.cellClipboard = null;

    // Create a stable container element that ViewRegistry will cache.
    // We swap its contents between placeholder and view to work around
    // ViewRegistry's caching behavior (it caches getElement() result once).
    this._containerElement = window.document.createElement("div");
    this._containerElement.className = "jupyter-view jupyter-notebook-container";
    this._containerElement._jupyterNotebookEditor = this;
    this.frames = new PresentationFrames(this._containerElement);
    this.disposables.add(
      lumine.views.addWindowParticipant(this._containerElement, this.frames),
      new Disposable(() => this.frames.destroy()),
    );

    if (notebookDocument) {
      // Normal construction with document
      this._initWithDocument(notebookDocument);
    } else if (deserializeState) {
      // Create placeholder and async load from serialized state
      this._createPlaceholder();
      this._loadFromState(deserializeState);
    }
  }

  _createPlaceholder() {
    this._chrome = showChrome(this._containerElement);
  }

  requestFrame(callback, onCancel) {
    return this.frames.request(callback, onCancel);
  }

  cancelFrame(frame) {
    this.frames.cancel(frame);
  }

  _showLoadError(message) {
    this._chrome = showChrome(this._containerElement, { error: message });
  }

  async _loadFromState(state) {
    // Guard against concurrent calls
    if (this._loadingPromise) {
      return this._loadingPromise;
    }

    this._loading = true;
    this._deserializeState = state;

    this._loadingPromise = (async () => {
      let reservation = null;
      try {
        const { documentRegistry } = this._getDeserializeServices();
        reservation = documentRegistry.reserveDocumentView({ documentId: state.documentId });

        const doc = state.documentId
          ? await documentRegistry.getOrCreateDocumentById(state.documentId)
          : null;

        if (this._destroyed) return;

        if (doc) {
          this.activeCellIndex = Math.max(
            0,
            Math.min(state.viewState?.activeCellIndex || 0, Math.max(0, doc.getCellCount() - 1)),
          );
          this._initWithDocument(doc);
          await this._sourceEditorSetupPromise;
          if (this._destroyed) return;
          this.restorePaneViewState(state.viewState);
        } else {
          // No document loaded - show error
          this._showLoadError("No document");
        }
      } catch (error) {
        if (this._destroyed) return;
        this._loadError = error;
        console.error("[jupyter-view] Failed to load notebook:", error);
        this._showLoadError(error.message);
      } finally {
        reservation?.dispose();
        this._loading = false;
        this._loadingPromise = null;
        // Notify that title has changed (was "Loading...", now is actual filename)
        if (!this._destroyed) this.emitter.emit("did-change-title");
      }
    })();

    return this._loadingPromise;
  }

  _getDeserializeServices() {
    const { documentRegistry } = this.deserializeServices || {};
    if (!documentRegistry) {
      throw new Error("Cannot restore notebook without document services");
    }
    return { documentRegistry };
  }

  _initWithDocument(notebookDocument) {
    if (this._destroyed || notebookDocument.isDestroyed()) return;
    this.document = notebookDocument;
    this.document.retain();

    // Create the view
    const NotebookViewClass = getNotebookView();
    this.view = new NotebookViewClass({
      editor: this,
      cells: this.document.cells,
      activeCellIndex: this.activeCellIndex,
    });

    // Replace container contents with the view element
    // This handles both initial load and deserialization (replaces placeholder)
    if (this._chrome) {
      this._chrome.destroy();
      this._chrome = null;
    }
    this._containerElement.innerHTML = "";
    this._containerElement.appendChild(this.view.element);
    lumine.hooks.trigger?.("jupyter.adapter:item-used");

    // Subscribe to document changes
    this.subscribeToDocument();

    // Register a backing editor so editor services can lint the notebook as .ipynb JSON.
    this._sourceEditorSetupPromise = this.setupSourceEditor();

    // Subscribe to pane item activation to redirect focus appropriately
    this.subscribeToActivation();

    this.emitter.emit("did-change-file-state", this.document.getFileState());

    // Notify services (e.g. navigation-panel) that headers are now available
    this.emitter.emit("did-change");
    this.emitter.emit("did-change-navigation");

    // A restored item exists before its document does; consumers tracking the
    // item (the language-server bridge) hear here that the document arrived.
    this.emitter.emit("did-attach-document", notebookDocument);
  }

  /**
   * The document attached to this item. Fires once for a deserialized item,
   * whose document loads asynchronously after construction; an item built
   * with its document never fires it.
   */
  onDidAttachDocument(callback) {
    return this.emitter.on("did-attach-document", callback);
  }

  subscribeToDocument() {
    this.disposables.add(
      this.document.onDidChange((event) => {
        if (event?.structural) {
          this.activeCellIndex = Math.max(
            0,
            Math.min(this.activeCellIndex, this.document.getCellCount() - 1),
          );
          for (const cellId of this.deferredCellCursors.keys()) {
            if (this.document.getCellIndexById(cellId) < 0) this.deferredCellCursors.delete(cellId);
          }
        }
        this.updateView(event);
        this.emitter.emit("did-change");
        if (event?.category === "history") {
          const headersChanged = event.structural || !HEADING_INDEPENDENT_CHANGES.has(event.reason);
          if (headersChanged) this.navigationHeadings = null;
          this.emitter.emit("did-change-navigation", { headersChanged });
        }
      }),

      this.document.onDidSave(() => {
        this.updateSourceEditorFromNotebook("save");
        this.emitter.emit("did-save", { path: this.document.filePath });
      }),

      this.document.onDidChangePath(() => {
        this.updateSourceEditorFromNotebook("path-change");
        this.emitter.emit("did-change-path", this.document.filePath);
        this.emitter.emit("did-change-title");
      }),

      this.document.onDidReload(() => {
        this.activeCellIndex = Math.max(
          0,
          Math.min(this.activeCellIndex, this.document.getCellCount() - 1),
        );
        this.updateView();
        this.updateSourceEditorFromNotebook("reload");
        this.navigationHeadings = null;
        this.emitter.emit("did-change-navigation");
      }),

      this.document.onDidInsertCell(({ index }) => {
        // Adjust active cell index if needed
        if (index <= this.activeCellIndex) {
          this.activeCellIndex++;
        }
        // Adjust selected cell indices in view
        this._adjustSelectionForInsert(index);
      }),

      this.document.onDidInsertCells(({ index, cells }) => {
        for (let offset = 0; offset < cells.length; offset++) {
          if (index + offset <= this.activeCellIndex) this.activeCellIndex++;
          this._adjustSelectionForInsert(index + offset);
        }
      }),

      this.document.onDidDeleteCell(({ index }) => {
        // Adjust active cell index if needed
        if (index < this.activeCellIndex) {
          this.activeCellIndex--;
        } else if (
          index === this.activeCellIndex &&
          this.activeCellIndex >= this.document.getCellCount()
        ) {
          this.activeCellIndex = Math.max(0, this.document.getCellCount() - 1);
        }
        // Adjust selected cell indices in view
        this._adjustSelectionForDelete(index);
      }),

      this.document.onDidDeleteCells(({ indices }) => {
        for (const index of indices) {
          if (index < this.activeCellIndex) this.activeCellIndex--;
          else if (index === this.activeCellIndex) {
            this.activeCellIndex = Math.min(
              this.activeCellIndex,
              Math.max(0, this.document.getCellCount() - 1),
            );
          }
          this._adjustSelectionForDelete(index);
        }
      }),

      this.document.onDidMoveCell(({ fromIndex, toIndex }) => {
        // Adjust active cell index if it was moved
        if (this.activeCellIndex === fromIndex) {
          this.activeCellIndex = toIndex;
        } else if (fromIndex < this.activeCellIndex && toIndex >= this.activeCellIndex) {
          this.activeCellIndex--;
        } else if (fromIndex > this.activeCellIndex && toIndex <= this.activeCellIndex) {
          this.activeCellIndex++;
        }
        // Adjust selected cell indices in view
        this._adjustSelectionForMove(fromIndex, toIndex);
      }),

      this.document.onDidMoveCells(({ indices, targetIndex }) => {
        this.activeCellIndex = this._mapIndexForMultiMove(
          this.activeCellIndex,
          indices,
          targetIndex,
        );
        if (this.view?.selectedCells?.size) {
          this.view.selectedCells = new Set(
            Array.from(this.view.selectedCells).map((index) =>
              this._mapIndexForMultiMove(index, indices, targetIndex),
            ),
          );
        }
      }),

      this.document.onDidDestroy(() => {
        this.destroy();
      }),

      this.document.onDidChangeFileState((fileState) => {
        this.emitter.emit("did-change-file-state", fileState);
        if (fileState !== "unmodified") {
          this.terminatePendingState();
        }
      }),
    );
  }

  subscribeToActivation() {
    // When this pane item becomes active, restore focus without scrolling.
    // Focusing the notebook container is enough — the user's scroll position
    // is preserved and they can click or press Enter to resume editing.
    this.disposables.add(
      lumine.workspace.onDidChangeActivePaneItem((item) => {
        if (item === this && this.view && !this.cellReveal) {
          this.requestFrame(() => {
            if (
              this.cellReveal ||
              lumine.workspace.getActivePaneItem() !== this ||
              this.view._mouseButtonDown ||
              this.view.element.contains(this._containerElement.ownerDocument.activeElement)
            ) {
              return;
            }
            if (this.view.getMode?.() === "edit") {
              this.focusActiveCellEditor();
              return;
            }
            this.view.element.focus();
          });
        }
      }),
    );
  }

  updateView(event = null) {
    if (this.view) {
      if (
        event &&
        !event.structural &&
        event.cellIds?.length > 0 &&
        event.reason !== "notebook-metadata"
      ) {
        if (event.category === "runtime" || event.category === "transient") {
          this.scheduleCellViewUpdates(event.cellIds);
          return;
        }
        this.view.updateCells(event.cellIds);
        return;
      }
      this.view.update({
        editor: this,
        cells: this.document.cells,
        activeCellIndex: this.activeCellIndex,
      });
      this._emitActiveTextEditorsChange();
    }
  }

  scheduleCellViewUpdates(cellIds) {
    this._pendingCellViewUpdates = this._pendingCellViewUpdates || new Set();
    for (const cellId of cellIds) this._pendingCellViewUpdates.add(cellId);
    if (this._cellViewUpdateFrame) return;
    this._cellViewUpdateFrame = this.requestFrame(() => {
      this._cellViewUpdateFrame = null;
      const pending = Array.from(this._pendingCellViewUpdates);
      this._pendingCellViewUpdates.clear();
      if (!this._destroyed) this.view?.updateCells?.(pending);
    });
  }

  async setupSourceEditor() {
    if (!this.document) return;
    if (this._sourceEditorSetupPromise) return this._sourceEditorSetupPromise;

    this._sourceEditorSetupPromise = this._setupSourceEditor();
    return this._sourceEditorSetupPromise;
  }

  async _setupSourceEditor() {
    this.sourceController = this.document.getSourceController(this._serializedSourceEditorState);
    await this.sourceController.attach(this, this._serializedSourceEditorState);
    if (this._destroyed || this.document.isDestroyed()) return;
    this.sourceEditor = this.sourceController.sourceEditor;
    this._serializedSourceEditorState = null;
    if (this.sourceEditor.onDidChangeMetadata) {
      this.disposables.add(
        this.sourceEditor.onDidChangeMetadata(() => this.emitter.emit("did-change-metadata")),
      );
    }
    this.emitter.emit("did-change-metadata");
    // The file editor exists now; whoever resolves editors through the item
    // protocol saw null while the setup was still pending.
    this._emitActiveTextEditorsChange();
  }

  updateSourceEditorFromNotebook(reason = "document-change") {
    this.sourceController?.scheduleSnapshot(reason, this);
  }

  commitSourceEditorSnapshot(reason = "sync", options = {}) {
    return this.sourceController?.commitSnapshot(reason, this, options);
  }

  parseSourceEditorSnapshot(text) {
    try {
      const notebook = JSON.parse(text);
      const uiState = notebook.metadata?.[HISTORY_METADATA_KEY]?.[HISTORY_STATE_KEY] || null;
      notebook.metadata = this.stripHistoryMetadata(notebook.metadata || {});
      return { notebook, uiState };
    } catch (error) {
      console.warn("[jupyter-view] Could not apply source editor snapshot:", error.message);
      return null;
    }
  }

  classifyHistoryChange(notebook) {
    const beforeCells = this.getHistoryCellsFromDocument();
    const afterCells = this.getHistoryCellsFromNotebook(notebook);
    const metadataChanged = !metadataEqual(this.document?.metadata || {}, notebook?.metadata || {});
    let structural = beforeCells.length !== afterCells.length;
    const changedCellIds = [];
    const changedCellMetadataIds = [];

    const length = Math.min(beforeCells.length, afterCells.length);
    for (let i = 0; i < length; i++) {
      const before = beforeCells[i];
      const after = afterCells[i];
      if (before.id !== after.id || before.type !== after.type) {
        structural = true;
        continue;
      }
      if (!require("./cell-source").equal(before.source, after.source)) {
        changedCellIds.push(after.id);
      }
      if (
        !metadataEqual(before.metadata, after.metadata) ||
        !metadataEqual(before.attachments, after.attachments)
      ) {
        changedCellMetadataIds.push(after.id);
      }
    }

    return {
      beforeCells,
      afterCells,
      structural,
      changedCellIds,
      changedCellMetadataIds,
      metadataChanged,
      sourceOnly:
        !structural &&
        !metadataChanged &&
        changedCellMetadataIds.length === 0 &&
        changedCellIds.length > 0,
    };
  }

  getHistoryCellsFromDocument() {
    return (this.document?.cells || []).map((cell) => ({
      id: cell.id,
      type: cell.type,
      source: cell.getSourceSnapshot(),
      metadata: cell.metadata || {},
      attachments: cell.attachments,
    }));
  }

  getHistoryCellsFromNotebook(notebook) {
    return (notebook?.cells || []).map((cell) => ({
      id: cell.id,
      type: cell.cell_type,
      source: this.getNotebookCellSource(cell),
      metadata: cell.metadata || {},
      attachments: cell.attachments,
    }));
  }

  getNotebookCellSource(cell) {
    return require("./cell-source").fromNotebook(cell ?? {});
  }

  captureSourceHistoryCursorPlan(historyChange) {
    const cursors = [];

    for (let i = 0; i < historyChange.afterCells.length; i++) {
      const before = historyChange.beforeCells[i];
      const after = historyChange.afterCells[i];
      if (!historyChange.changedCellIds.includes(after.id)) continue;

      const cellView = this.view?.getCellView(after.id);
      const editor = cellView?.editor;
      if (!editor) continue;

      const ranges = editor.getSelectedBufferRanges?.() || [];
      cursors.push({
        cellId: after.id,
        beforeSource: before.source,
        afterSource: after.source,
        ranges: ranges.map((range) => [
          [range.start.row, range.start.column],
          [range.end.row, range.end.column],
        ]),
      });
    }

    return cursors.length > 0 ? cursors : null;
  }

  restoreSourceHistoryCursors(cursorPlan, mode = this.view?.getMode?.()) {
    this.requestFrame(() => {
      for (const entry of cursorPlan) {
        const cellView = this.view?.getCellView(entry.cellId);
        const editor = cellView?.editor;
        if (!editor) continue;

        const ranges = entry.ranges.map((range) => [
          this.transformHistoryPoint(entry.beforeSource, entry.afterSource, range[0]),
          this.transformHistoryPoint(entry.beforeSource, entry.afterSource, range[1]),
        ]);

        try {
          if (ranges.length > 0) {
            editor.setSelectedBufferRanges(ranges, { autoscroll: false });
          }
        } catch (error) {
          console.warn("[jupyter-view] Could not restore source history cursor:", error.message);
        }
      }

      this.focusHistoryMode(mode);
    });
  }

  restoreHistoryMode(uiState) {
    const mode = uiState?.mode === "edit" ? "edit" : "command";
    this.view?.setMode?.(mode);
    return mode;
  }

  focusHistoryMode(mode) {
    this.requestFrame(() => {
      if (mode === "edit") {
        this.focusActiveCellEditor();
      } else {
        this.view?.element?.focus?.();
      }
    });
  }

  transformHistoryPoint(beforeSource, afterSource, point) {
    const offset = this.pointToOffset(beforeSource, point);
    const transformed = this.transformHistoryOffset(beforeSource, afterSource, offset);
    return this.offsetToPoint(afterSource, transformed);
  }

  transformHistoryOffset(beforeSource, afterSource, offset) {
    beforeSource = require("./cell-source").snapshot(beforeSource);
    afterSource = require("./cell-source").snapshot(afterSource);
    const start = beforeSource.commonPrefixLength(afterSource);
    const beforeLength = beforeSource.length;
    const afterLength = afterSource.length;

    const suffix = beforeSource.commonSuffixLength(
      afterSource,
      Math.min(beforeLength, afterLength) - start,
    );
    const beforeEnd = beforeLength - suffix;
    const afterEnd = afterLength - suffix;

    if (offset < start) return offset;
    if (offset <= beforeEnd) return afterEnd;
    return Math.max(0, Math.min(afterLength, offset + afterEnd - beforeEnd));
  }

  pointToOffset(text, point) {
    text = require("./cell-source").snapshot(text);
    const row = Array.isArray(point) ? point[0] : point?.row || 0;
    const column = Array.isArray(point) ? point[1] : point?.column || 0;
    return Math.min(
      text.length,
      text.lineStart(Math.max(0, Math.min(row, text.lineCount - 1))) + column,
    );
  }

  offsetToPoint(text, offset) {
    text = require("./cell-source").snapshot(text);
    const safeOffset = Math.max(0, Math.min(text.length, offset));
    const point = text.positionAt(safeOffset);
    return [point.row, point.column];
  }

  stripHistoryMetadata(metadata) {
    const clean = { ...(metadata || {}) };
    const pluginMetadata = clean[HISTORY_METADATA_KEY];
    if (!pluginMetadata || typeof pluginMetadata !== "object") {
      return clean;
    }

    const cleanPluginMetadata = { ...pluginMetadata };
    delete cleanPluginMetadata[HISTORY_STATE_KEY];

    if (Object.keys(cleanPluginMetadata).length === 0) {
      delete clean[HISTORY_METADATA_KEY];
    } else {
      clean[HISTORY_METADATA_KEY] = cleanPluginMetadata;
    }

    return clean;
  }

  getSourceEditorJSON(options = {}) {
    const metadata = this.stripHistoryMetadata(this.document.metadata || {});
    if (options.includeHistoryState) {
      metadata[HISTORY_METADATA_KEY] = {
        ...(metadata[HISTORY_METADATA_KEY] || {}),
        [HISTORY_STATE_KEY]: this.captureHistoryUIState(),
      };
    }

    return {
      nbformat: this.document.nbformat,
      nbformat_minor: this.document.nbformat_minor,
      metadata,
      cells: this.document.cells.map((cell) => {
        const source = cell.getSourceSnapshot();
        const data = {
          id: cell.id,
          cell_type: cell.type,
          metadata: cell.metadata || {},
          source: options.sourceObjects
            ? source.length
              ? [source]
              : []
            : require("./cell-source").notebookSource(source),
        };

        if (cell.type === "code") {
          // Outputs and execution_count are runtime state and deliberately
          // excluded from the source-editor snapshot.  Keeping them out of the
          // TextBuffer avoids stringifying megabytes of base64 image data on
          // every notebook mutation, keeps the undo stack small, and prevents
          // undo/redo from "restoring" stale outputs.  Live outputs live only
          // on cell models and are preserved across source-editor syncs by
          // _applyNotebookData when called with preserveRuntimeOutputs.
          data.execution_count = null;
          data.outputs = [];
        } else if (cell.attachments !== undefined) {
          data.attachments = cell.attachments;
        }

        return data;
      }),
    };
  }

  updateRuntimeCellData(callback) {
    if (!this.document || typeof callback !== "function") return;

    this._applyingRuntimeCellData = true;
    try {
      return callback();
    } finally {
      this._applyingRuntimeCellData = false;
    }
  }

  captureHistoryUIState(options = {}) {
    const cells = this.document?.cells || [];
    const activeCell = cells[this.activeCellIndex] || null;
    const selectedCellIndexes = this.view?.getSelectedCells?.() || [];
    const cursorByCellId = {};

    const cursorCells = options.allCursors ? cells : activeCell ? [activeCell] : [];
    for (const cell of cursorCells) {
      const cellView = this.view?.getCellView(cell.id);
      const editor = cellView?.editor;
      if (!editor) {
        const savedCursor = this.deferredCellCursors?.get(cell.id);
        if (savedCursor) cursorByCellId[cell.id] = savedCursor;
        continue;
      }

      const position = editor.getCursorBufferPosition?.();
      const selections = editor.getSelectedBufferRanges?.() || [];
      cursorByCellId[cell.id] = {
        position: position ? [position.row, position.column] : [0, 0],
        selections: selections.map((range) => [
          [range.start.row, range.start.column],
          [range.end.row, range.end.column],
        ]),
      };
    }

    return {
      activeCellIndex: this.activeCellIndex,
      activeCellId: activeCell?.id || null,
      selectedCellIndexes,
      selectedCellIds: selectedCellIndexes.map((index) => cells[index]?.id).filter(Boolean),
      mode: this.view?.getMode?.() || "command",
      cursorByCellId,
      lineEndings: Array.from(this.document?.getLineEndings?.() || ["\n"]),
      firstLineEnding: this.document?.firstLineEnding || "\n",
    };
  }

  capturePaneViewState() {
    return {
      ...this.captureHistoryUIState({ allCursors: true }),
      scrollTop: this.view?.cellsContainer?.scrollTop || 0,
    };
  }

  restorePaneViewState(viewState, { focus = false } = {}) {
    if (!viewState || !this.view) return;
    this.activeCellIndex = this.resolveHistoryActiveCellIndex(viewState);
    this.updateView();
    this.restoreHistoryUIState(viewState, { restoreSelection: true, focus });
    this.requestFrame(() => {
      if (this.view?.cellsContainer) this.view.cellsContainer.scrollTop = viewState.scrollTop || 0;
    });
  }

  resolveHistoryActiveCellIndex(uiState) {
    const cells = this.document?.cells || [];
    if (uiState?.activeCellId) {
      const index = cells.findIndex((cell) => cell.id === uiState.activeCellId);
      if (index !== -1) return index;
    }

    const fallback = uiState?.activeCellIndex ?? this.activeCellIndex;
    return Math.max(0, Math.min(fallback, Math.max(0, cells.length - 1)));
  }

  restoreHistoryUIState(uiState, options = {}) {
    if (!uiState || !this.view) return;

    this.requestFrame(() => {
      if (!this.view || !this.document) return;

      if (options.restoreSelection) {
        const cells = this.document.cells || [];
        const selected = new Set();
        for (const cellId of uiState.selectedCellIds || []) {
          const index = cells.findIndex((cell) => cell.id === cellId);
          if (index !== -1) selected.add(index);
        }
        for (const index of uiState.selectedCellIndexes || []) {
          if (index >= 0 && index < cells.length) selected.add(index);
        }

        this.view.selectedCells = selected;
        this.view.updateCellSelectionClasses?.();
      } else {
        this.view.clearSelection?.();
      }

      const mode = uiState.mode === "edit" ? "edit" : "command";
      this.view.setMode?.(mode);

      this.requestFrame(() => {
        this.restoreHistoryCursors(uiState);
        if (options.focus !== false) {
          if (mode === "edit") {
            this.focusActiveCellEditor();
          } else {
            this.view?.element?.focus?.();
          }
        }
      });
    });
  }

  restoreHistoryCursors(uiState) {
    const cursorByCellId = uiState?.cursorByCellId || {};
    for (const [cellId, cursorState] of Object.entries(cursorByCellId)) {
      const cellView = this.view?.getCellView(cellId);
      if (cellView?.editor) {
        this.restoreCellCursor(cellView.editor, cursorState);
      } else if (cellView?.contentDeferred) {
        this.deferredCellCursors.set(cellId, cursorState);
      }
    }
  }

  restoreCellCursor(editor, cursorState) {
    try {
      if (Array.isArray(cursorState.selections) && cursorState.selections.length > 0) {
        editor.setSelectedBufferRanges(cursorState.selections, { autoscroll: false });
      } else if (Array.isArray(cursorState.position)) {
        editor.setCursorBufferPosition(cursorState.position, { autoscroll: false });
      }
    } catch (error) {
      console.warn("[jupyter-view] Could not restore source history cursor:", error.message);
    }
  }

  getCellEditor(cellNumber) {
    const index = cellNumber - 1;
    const cell = this.document?.cells?.[index];
    if (!cell || cell.type !== "code") {
      return null;
    }

    const cellView = this.view?.getCellView(cell.id);
    if (cellView?.contentDeferred) cellView.materialize();
    return cellView?.editor || null;
  }

  getCellEditorById(cellId) {
    return this.view?.getCellView(cellId)?.editor || null;
  }

  /**
   * Reports a cell's TextEditor being created or destroyed — cells change
   * type, markdown flips between rendered and editable, and etch builds
   * editors asynchronously after structural changes. `editor` is null when
   * the cell's editor went away.
   */
  onDidChangeCellEditors(callback) {
    return this.emitter.on("did-change-cell-editors", callback);
  }

  notifyCellEditorChange(cellId, editor) {
    if (this._destroyed) return;
    if (editor) this.cellIdsByBuffer.set(editor.getBuffer(), cellId);
    if (editor && this.deferredCellCursors.has(cellId)) {
      const cursor = this.deferredCellCursors.get(cellId);
      this.deferredCellCursors.delete(cellId);
      this.restoreCellCursor(editor, cursor);
    }
    this.emitter.emit("did-change-cell-editors", { cellId, editor });
    this._emitActiveTextEditorsChange();
  }

  getSourceEditor() {
    return this.sourceEditor || null;
  }

  /**
   * Text-editor resolution protocol, read by the workspace (see
   * Workspace#getActiveFileTextEditor and #getActiveEmbeddedTextEditor): the
   * backing source editor carries the notebook file's identity — encoding and
   * line endings describe the .ipynb — while the active cell's editor is what
   * is being edited, so the grammar tile names the cell's language.
   */
  getFileTextEditor() {
    return this.sourceEditor || null;
  }

  getActiveEmbeddedTextEditor() {
    if (this.view?.getMode?.() !== "edit") return null;
    const cell = this.document?.cells?.[this.activeCellIndex];
    if (!cell) return null;
    return this.view?.getCellView(cell.id)?.editor || null;
  }

  notifyNotebookModeChange() {
    this._emitActiveTextEditorsChange();
  }

  onDidChangeActiveTextEditors(callback) {
    return this.emitter.on("did-change-active-text-editors", callback);
  }

  // Fired liberally — on view refreshes, cell editor churn and source-editor
  // setup; the workspace dedupes on the resolved editors' identity.
  _emitActiveTextEditorsChange() {
    if (this._destroyed) return;
    this.emitter.emit("did-change-active-text-editors");
  }

  getLinterMessageCellIndexByBuffer(message) {
    const messageBuffer = message?.location?.buffer;
    if (!messageBuffer || !this.document || !this.view) return -1;
    const cellId = this.cellIdsByBuffer.get(messageBuffer);
    if (cellId == null || this.view.getCellView(cellId)?.editor?.getBuffer() !== messageBuffer)
      return -1;
    return this.document.getCellIndexById(cellId);
  }

  getLinterMessageCellIndex(message) {
    if (message?.location?.cell != null) {
      return message.location.cell - 1;
    }

    return this.getLinterMessageCellIndexByBuffer(message);
  }

  ownsLinterMessage(message) {
    const location = message?.location;
    if (!location) return false;

    const sourceBuffer = this.sourceEditor?.getBuffer?.();
    if (sourceBuffer && location.buffer === sourceBuffer) return true;

    if (this.getLinterMessageCellIndexByBuffer(message) >= 0) return true;

    const notebookPath = this.getPath();
    if (!notebookPath || typeof location.file !== "string") return false;
    // Providers spell the same path differently — separators, drive-letter
    // case — and the rest of the linter stack compares normalized paths too.
    if (process.platform === "win32") {
      const fold = (value) => value.replaceAll("/", "\\").toLowerCase();
      return fold(location.file) === fold(notebookPath);
    }
    return location.file === notebookPath;
  }

  getLinterMessageEditor(message) {
    const index = this.getLinterMessageCellIndex(message);
    if (index < 0) return null;
    return this.getCellEditorById(this.document?.cells?.[index]?.id);
  }

  getLinterMessageSortKey(message) {
    const position = message?.location?.position?.start || { row: 0, column: 0 };
    return {
      cellIndex: this.getLinterMessageCellIndex(message),
      row: position.row || 0,
      column: position.column || 0,
    };
  }

  compareLinterMessages(a, b) {
    const keyA = this.getLinterMessageSortKey(a);
    const keyB = this.getLinterMessageSortKey(b);
    if (keyA.cellIndex !== keyB.cellIndex) return keyA.cellIndex - keyB.cellIndex;
    if (keyA.row !== keyB.row) return keyA.row - keyB.row;
    return keyA.column - keyB.column;
  }

  getCurrentLinterMessage(messages) {
    const editor = this.getCellEditorById(this.document?.cells?.[this.activeCellIndex]?.id);
    if (!editor) return;

    const cursor = editor.getCursorBufferPosition();
    return messages.find((message) => {
      if (this.getLinterMessageCellIndex(message) !== this.activeCellIndex) return false;
      return message.location.position.containsPoint(cursor);
    });
  }

  getNextLinterMessage(messages) {
    if (!messages.length) return;

    const editor = this.getCellEditorById(this.document?.cells?.[this.activeCellIndex]?.id);
    const cursor = editor?.getCursorBufferPosition?.() || { row: 0, column: 0 };
    const sorted = messages.slice().sort((a, b) => this.compareLinterMessages(a, b));

    for (const message of sorted) {
      const key = this.getLinterMessageSortKey(message);
      if (
        key.cellIndex > this.activeCellIndex ||
        (key.cellIndex === this.activeCellIndex &&
          (key.row > cursor.row || (key.row === cursor.row && key.column > cursor.column)))
      ) {
        return message;
      }
    }

    return sorted[0];
  }

  getPreviousLinterMessage(messages) {
    if (!messages.length) return;

    const editor = this.getCellEditorById(this.document?.cells?.[this.activeCellIndex]?.id);
    const cursor = editor?.getCursorBufferPosition?.() || { row: 0, column: 0 };
    const sorted = messages.slice().sort((a, b) => this.compareLinterMessages(a, b));

    for (let i = sorted.length - 1; i >= 0; i--) {
      const message = sorted[i];
      const key = this.getLinterMessageSortKey(message);
      if (
        key.cellIndex < this.activeCellIndex ||
        (key.cellIndex === this.activeCellIndex &&
          (key.row < cursor.row || (key.row === cursor.row && key.column < cursor.column)))
      ) {
        return message;
      }
    }

    return sorted[sorted.length - 1];
  }

  revealLinterMessage(message) {
    const index = this.getLinterMessageCellIndex(message);
    if (index < 0) return;
    return this.revealCell(index, message.location.position.start);
  }

  /**
   * Activate this notebook, scroll a cell into view, and place the cursor.
   * The generic reveal behind linter navigation and language-server locations;
   * `position` is cell-relative. A cell with no editor — a rendered markdown
   * cell — is still activated and scrolled to.
   */
  async revealCellById(cellId, range, isCurrent, options) {
    return this.revealCellTarget(cellId, {
      ...options,
      isCurrent,
      range: Range.fromObject(range, true),
    });
  }

  async revealCell(index, position = { row: 0, column: 0 }, options) {
    const cell = this.document?.getCell(index);
    if (!cell) return false;
    return this.revealCellTarget(cell.id, {
      ...options,
      position: Point.fromObject(position, true),
    });
  }

  async revealCellTarget(
    cellId,
    { pane, signal: callerSignal, isCurrent = () => true, range, position, heading },
  ) {
    const { document, view } = this;
    const workspace = lumine.workspace;
    const mountedPane = workspace.paneForItem(this);
    const requestedPane = pane ?? mountedPane;
    const requestedWindow = requestedPane?.getContainer()?.getWindow();
    if (
      !isCurrent() ||
      callerSignal?.aborted ||
      this._destroyed ||
      !view ||
      document?.isDestroyed() ||
      !(document?.getCellIndexById(cellId) >= 0) ||
      requestedPane?.isDestroyed() ||
      (pane && mountedPane && pane !== mountedPane)
    )
      return false;

    const previous = this.cellReveal;
    const reveal = (this.cellReveal = new AbortController());
    previous?.abort();
    const signal = callerSignal ? AbortSignal.any([reveal.signal, callerSignal]) : reveal.signal;
    const subscriptions = new CompositeDisposable();
    const cancelReveal = () => reveal.abort();
    try {
      if (requestedPane) subscriptions.add(requestedPane.onWillDestroy(cancelReveal));
      if (signal.aborted) return false;
      const options = { searchAllPanes: true, signal };
      if (requestedPane) options.pane = requestedPane;
      const opened = await waitForSignal(workspace.open(this, options), signal);
      const targetPane = workspace.paneForItem(this);
      if (opened !== this || !targetPane || (requestedPane && requestedPane !== targetPane))
        return false;
      const container = targetPane.getContainer();
      const targetWindow = container?.getWindow();
      if (!container || (requestedWindow && requestedWindow !== targetWindow)) return false;
      const ownerDocument = this._containerElement?.ownerDocument;
      if (!requestedPane) subscriptions.add(targetPane.onWillDestroy(cancelReveal));
      if (targetWindow) subscriptions.add(targetWindow.onWillDestroy(cancelReveal));
      subscriptions.add(
        targetPane.onDidChangeActiveItem((item) => {
          if (item !== this) cancelReveal();
        }),
        container.onDidChangeActivePane((active) => {
          if (active !== targetPane) cancelReveal();
        }),
      );

      const currentIndex = () => {
        if (
          !isCurrent() ||
          signal.aborted ||
          this._destroyed ||
          this.document !== document ||
          document.isDestroyed() ||
          this.view !== view ||
          this._containerElement?.ownerDocument !== ownerDocument ||
          targetWindow?.isDestroyed() ||
          targetPane.isDestroyed() ||
          targetPane.getContainer() !== container ||
          container.getWindow() !== targetWindow ||
          !targetPane.isActive() ||
          targetPane.getActiveItem() !== this
        )
          return -1;
        return document.getCellIndexById(cellId);
      };
      const selectCell = () => {
        const index = currentIndex();
        if (index >= 0) this.setActiveCell(index);
        return currentIndex();
      };
      const edit = !heading || heading.mode === "edit";
      if (!edit && currentIndex() >= 0) view.clearSelection();
      if (selectCell() < 0) return false;
      const firstFrame = this.waitForRevealFrame(signal);
      heading?.onScheduled();
      if (!(await firstFrame) || currentIndex() < 0) return false;
      if (heading) this.updateView();
      const scrollIndex = selectCell();
      if (scrollIndex < 0) return false;
      view.scrollToCell(scrollIndex);
      if (currentIndex() < 0) return false;
      if (!edit) return true;
      // Edit mode must not queue a separate focus of whichever cell is active later.
      view.setMode("edit");
      if (currentIndex() < 0 || (!heading && !(await this.waitForRevealFrame(signal))))
        return false;
      if (selectCell() < 0) return false;

      const editor = this.getCellEditorById(cellId);
      if (!editor) return true;
      const editorIsCurrent = () =>
        currentIndex() >= 0 && !editor.isDestroyed() && this.getCellEditorById(cellId) === editor;
      if (!editorIsCurrent()) return false;
      if (range) {
        editor.setSelectedBufferRange(range, { autoscroll: false });
        if (!editorIsCurrent()) return false;
        const selection = editor.getLastSelection();
        editor.scrollToScreenRange(selection.getScreenRange(), {
          mode: "zone",
          reversed: selection.isReversed(),
        });
      } else {
        editor.setCursorBufferPosition(position, { autoscroll: false });
        if (!editorIsCurrent()) return false;
        if (heading) editor.scrollToZone();
        else view.scrollToCursor(currentIndex(), editor);
      }
      if (!editorIsCurrent()) return false;
      const element = lumine.views.getView(editor);
      if (!element || element.ownerDocument !== ownerDocument || !editorIsCurrent()) return false;
      element.focus({ preventScroll: true });
      return true;
    } catch (error) {
      if (signal.aborted) return false;
      throw error;
    } finally {
      if (this.cellReveal === reveal) this.cellReveal = null;
      subscriptions.dispose();
    }
  }

  waitForRevealFrame(signal) {
    let frame;
    const cancel = () => this.cancelFrame(frame);
    return new Promise((resolve) => {
      if (signal.aborted) return resolve(false);
      frame = this.requestFrame(
        () => resolve(true),
        () => resolve(false),
      );
      if (!frame) return resolve(false);
      signal.addEventListener("abort", cancel, { once: true });
      if (signal.aborted) cancel();
    }).finally(() => signal.removeEventListener("abort", cancel));
  }

  getNavigationHeaders(visibleCellIndexes = this.getVisibleNavigationCellIndexes()) {
    if (!this.document) return [];
    return buildNavigationTree(
      this.getNavigationHeadingList(),
      this.activeCellIndex,
      visibleCellIndexes,
    );
  }

  getNavigationHeadingList() {
    if (!this.document) return EMPTY_NAVIGATION_HEADINGS;
    const { cells } = this.document;
    if (
      this.navigationHeadings?.document !== this.document ||
      this.navigationHeadings?.cells !== cells
    ) {
      this.navigationHeadings = {
        document: this.document,
        cells,
        headings: require("./notebook-headings").collectHeadings(cells),
      };
    }
    return this.navigationHeadings.headings;
  }

  async revealNavigationHeader(header) {
    if (!header) return;
    const cellId = header.cellId ?? this.document?.getCell(header.cellIndex)?.id;
    if (cellId == null) return;
    const scheduled = Promise.withResolvers();
    const reveal = this.revealCellTarget(cellId, {
      position: new Point(header.cellRow ?? 0, 0),
      heading: { mode: this.view?.getMode(), onScheduled: scheduled.resolve },
    });
    // The outline action finishes when its single frame has been queued.
    await Promise.race([reveal, scheduled.promise]);
  }

  onNavigationChange(callback) {
    return this.emitter.on("did-change-navigation", callback);
  }

  observeNavigationHeaders(callback) {
    let disposed = false;
    let frame = null;
    let scrollDispose = null;
    let navigation = new NotebookNavigation();
    let previousBoundary = null;
    let pendingInstant = false;
    let pendingSourceScroll = false;

    const emit = ({ instant = false, sourceScroll = false } = {}) => {
      if (disposed || this._destroyed) return;
      pendingInstant ||= instant;
      pendingSourceScroll ||= sourceScroll;
      if (frame !== null) return;
      frame = this.requestFrame(() => {
        frame = null;
        if (!disposed && !this._destroyed) {
          const visibleCellIndexes = this.getVisibleNavigationCellIndexes();
          const { headers, stateChanges, scrollBoundary } = navigation.update(
            this.getNavigationHeadingList(),
            this.activeCellIndex,
            visibleCellIndexes,
          );
          if (
            headers !== null ||
            pendingInstant ||
            stateChanges.length ||
            scrollBoundary !== previousBoundary ||
            (pendingSourceScroll && scrollBoundary)
          ) {
            previousBoundary = scrollBoundary;
            const options = { instant: pendingInstant, scrollBoundary };
            if (headers === null) options.stateChanges = stateChanges;
            callback(headers, options);
          }
        }
        pendingInstant = false;
        pendingSourceScroll = false;
      });
    };

    const attachScrollListener = () => {
      if (scrollDispose || !this.view?.onDidScroll) return;
      scrollDispose = this.view.onDidScroll(() => emit({ sourceScroll: true }));
    };

    attachScrollListener();
    emit({ instant: true });

    const changeDispose = this.onNavigationChange((event) => {
      if (event?.headersChanged !== false) this.navigationHeadings = null;
      attachScrollListener();
      emit({ instant: true });
    });

    const dispose = () => {
      if (disposed) return;
      disposed = true;
      if (frame !== null) {
        this.cancelFrame(frame);
        frame = null;
      }
      scrollDispose?.dispose();
      changeDispose.dispose();
      destroyDispose.dispose();
      navigation = null;
    };
    const destroyDispose = this.onDidDestroy(dispose);
    return new Disposable(dispose);
  }

  getVisibleNavigationCellIndexes() {
    const container = this.view?.cellsContainer;
    if (!container || !this.document) return [];

    const { top, bottom } = container.getBoundingClientRect();
    if (bottom <= top) return [];
    const children = container.children;
    let first = 0;
    let end = children.length;
    // Cell elements are in scroll order. Search for the first one ending
    // inside or below the viewport, then visit only the visible run.
    while (first < end) {
      const mid = Math.floor((first + end) / 2);
      if (children[mid].getBoundingClientRect().bottom < top) first = mid + 1;
      else end = mid;
    }
    const visible = [];
    for (let position = first; position < children.length; position++) {
      const element = children[position];
      if (element.getBoundingClientRect().top > bottom) break;
      const index = this.document.getCellIndexById(element.getAttribute("data-cell-id"));
      if (index >= 0) visible.push(index);
    }
    return visible.sort((a, b) => a - b);
  }

  // Create a copy of this editor (for split panes)
  // Used by Lumine's pane:split-* and pane:copy-* commands
  copy({ signal } = {}) {
    signal?.throwIfAborted();
    if (this._destroyed) throw new Error("Cannot copy a destroyed notebook editor");
    if (!this.document) {
      if (!this._loadingPromise) throw new Error("Cannot copy a notebook without a document");
      return waitForSignal(this._loadingPromise, signal).then(() => this.copy({ signal }));
    }
    this.sourceController?.flushPendingChanges(this);
    this.flushPendingCellSourceChanges();
    const state = this.capturePaneViewState();
    const copy = new JupyterNotebookEditor(this.document);
    copy.restorePaneViewState(state, { focus: false });
    return copy;
  }

  // Lumine pane item interface
  getTitle() {
    if (this.document && this.document.filePath) {
      return path.basename(this.document.filePath);
    }
    return "Untitled.ipynb";
  }

  getLongTitle() {
    return (this.document && this.document.filePath) || "Untitled.ipynb";
  }

  getPath() {
    if (this.document) {
      return this.document.filePath;
    }
    // For loading editors, return path from deserialize state
    if (this._deserializeState) {
      return this._deserializeState.filePath;
    }
    return null;
  }

  getURI() {
    return this.getPath();
  }

  getElement() {
    // Always return the stable container element.
    // ViewRegistry caches this on first call and never asks again.
    // We manage the container's contents internally (placeholder -> view).
    return this._containerElement;
  }

  getFileState() {
    return this.document?.getFileState() || "unmodified";
  }

  getPaneItemDocument() {
    return this.document;
  }

  async getMetadata({ signal } = {}) {
    signal?.throwIfAborted();
    const document = this.document;
    if (this._destroyed || !document || document.isDestroyed()) return [];
    const metadata = document.metadata || {};
    const counts = { code: 0, markdown: 0, raw: 0 };
    for (const cell of document.cells) {
      if (Object.hasOwn(counts, cell.type)) counts[cell.type]++;
    }
    const rows = [
      {
        id: "format",
        label: "Notebook format",
        value: `${document.nbformat}.${document.nbformat_minor}`,
      },
      { id: "cells", label: "Cells", value: document.getCellCount() },
      { id: "code-cells", label: "Code cells", value: counts.code },
      { id: "markdown-cells", label: "Markdown cells", value: counts.markdown },
      { id: "raw-cells", label: "Raw cells", value: counts.raw },
    ];
    for (const [id, label, value] of [
      ["kernel", "Kernel", metadata.kernelspec?.display_name || metadata.kernelspec?.name],
      ["language", "Language", metadata.language_info?.name || metadata.kernelspec?.language],
      ["language-version", "Language version", metadata.language_info?.version],
    ]) {
      if (typeof value === "string" && value) rows.push({ id, label, value });
    }
    const source = this.sourceEditor;
    const sourceSections = (await source?.getMetadata?.({ signal })) || [];
    signal?.throwIfAborted();
    if (this._destroyed || this.document !== document || document.isDestroyed()) return [];
    return [
      { id: "notebook", title: "Notebook", rows },
      ...(this.sourceEditor === source
        ? sourceSections.map((section) => ({
            ...section,
            id: `notebook-source-${section.id}`,
            title: `Notebook source · ${section.title}`,
          }))
        : []),
    ];
  }

  onDidChangeMetadata(callback) {
    const invalidate = () => callback();
    return new CompositeDisposable(
      this.onDidChange(invalidate),
      this.onDidAttachDocument(invalidate),
      this.onDidSave(invalidate),
      this.emitter.on("did-change-metadata", invalidate),
    );
  }

  // Called by Lumine to determine if it should prompt to save before closing
  // Options may contain windowCloseRequested: true when closing the whole window
  shouldPromptToSave(options = {}) {
    if (options.lastView === false) return false;
    const fileState = this.getFileState();
    if (fileState === "unmodified") return false;
    if (!lumine.config.get("core.promptOnCloseDirtyBuffer")) return false;
    if (
      options.windowCloseRequested &&
      options.projectHasPaths &&
      lumine.stateStore.isConnected()
    ) {
      return fileState === "conflicted" || fileState === "removed";
    }
    // Don't prompt if other views of this notebook exist in the workspace
    // (the document will remain open in those views)
    if (options.lastView !== true && this.document && this.document.refCount > 1) {
      return false;
    }
    return true;
  }

  // Exit pending state when the notebook is modified
  terminatePendingState() {
    // This is called by Lumine's pane when we want to make the tab permanent
    // (e.g., when user makes changes to a pending/preview tab)
    this.emitter.emit("did-terminate-pending-state");
  }

  onDidTerminatePendingState(callback) {
    return this.emitter.on("did-terminate-pending-state", callback);
  }

  isPermanentDockItem() {
    return false;
  }

  getDefaultLocation() {
    return "center";
  }

  getAllowedLocations() {
    return ["center"];
  }

  serialize() {
    if (this._destroyed) return null;
    this.sourceController?.flushPendingChanges(this);
    if (this._loading && this._deserializeState?.documentId) {
      // The registry retains the recovery payload until the document is ready.
      // Keep the pane reference and its view state while that load is pending.
      return { ...this._deserializeState, deserializer: "JupyterNotebookEditor" };
    }
    if (!this.document) return null;
    return {
      deserializer: "JupyterNotebookEditor",
      documentId: this.document.id,
      viewState: this.capturePaneViewState(),
    };
  }

  // Delegate save to document
  async save() {
    if (!this.document) return false;
    this.flushPendingCellSourceChanges();
    this.commitSourceEditorSnapshot("before-save", { skipIfNotebookUnchanged: true });
    if (this.sourceController?.pendingParse) {
      const captured = this.sourceEditor.getBuffer().getTextSnapshot();
      await this.sourceController.pendingParse;
      if (!captured.equals(this.sourceEditor.getBuffer().getTextSnapshot())) {
        lumine.notifications.addError("Notebook source changed while preparing the save", {
          detail: "The newer source remains unsaved. Save again after it has been applied.",
          dismissable: true,
        });
        return false;
      }
    }
    if (!this.document.filePath) {
      // Use Lumine's pane to show save dialog properly
      const pane = lumine.workspace.paneForItem(this);
      if (pane) {
        return pane.saveItemAs(this);
      }
      return false;
    }
    return this.document.save();
  }

  // Called by Lumine's Pane with the selected path from save dialog
  async saveAs(newPath) {
    if (!this.document) return false;
    this.flushPendingCellSourceChanges();
    this.commitSourceEditorSnapshot("before-save-as", { skipIfNotebookUnchanged: true });
    if (this.sourceController?.pendingParse) {
      const captured = this.sourceEditor.getBuffer().getTextSnapshot();
      await this.sourceController.pendingParse;
      if (!captured.equals(this.sourceEditor.getBuffer().getTextSnapshot())) {
        lumine.notifications.addError("Notebook source changed while preparing the save", {
          detail: "The newer source remains unsaved. Save again after it has been applied.",
          dismissable: true,
        });
        return false;
      }
    }
    // Handle both string path and object { canceled, filePath } from Electron dialog
    const filePath = typeof newPath === "string" ? newPath : newPath?.filePath;
    if (filePath) {
      this.document.setPath(filePath);
      return this.document.save();
    }
    return false;
  }

  // Lumine pane item interface - provides options for save dialog
  getSaveDialogOptions() {
    let defaultPath = this.document?.filePath;
    if (!defaultPath) {
      const projectPath = lumine.project.getPaths()[0];
      defaultPath = projectPath ? path.join(projectPath, "Untitled.ipynb") : "Untitled.ipynb";
    }
    return {
      defaultPath,
      filters: [{ name: "Jupyter Notebook", extensions: ["ipynb"] }],
    };
  }

  // Cell operations
  getActiveCell() {
    if (!this.document) return null;
    return this.document.getCell(this.activeCellIndex);
  }

  setActiveCell(index) {
    if (!this.document) return;
    if (index >= 0 && index < this.document.getCellCount() && index !== this.activeCellIndex) {
      this.activeCellIndex = index;
      this.view?.setActiveCellIndex(index);
      this._emitActiveTextEditorsChange();
      this.emitter.emit("did-change-navigation", { headersChanged: false });
    }
  }

  focusActiveCell() {
    if (this.view) {
      this.view.enterEditMode();
    }
  }

  focusActiveCellEditor() {
    if (this.view) {
      this.view.focusActiveCellEditor();
    }
  }

  prepareForNotebookOperation() {
    if (this.sourceController?.applying) return;
    this.flushPendingCellSourceChanges();
    this.commitSourceEditorSnapshot("before-notebook-operation");
  }

  deleteCellAt(index) {
    if (!this.document) return;
    this.prepareForNotebookOperation();
    const cell = this.document.getCell(index);
    if (!cell) return;

    this.document.deleteCell(index);
  }

  clearOutput() {
    if (!this.document) return;
    this.prepareForNotebookOperation();
    this.document.clearCellOutput(this.activeCellIndex);
  }

  clearOutputAt(index) {
    if (!this.document) return;
    this.prepareForNotebookOperation();
    this.document.clearCellOutput(index);
  }

  clearAllOutputs() {
    if (!this.document) return;
    this.prepareForNotebookOperation();
    this.document.clearAllOutputs();
  }

  /**
   * Insert a new cell at the specified position
   * @param {string} position - 'above' or 'below'
   * @param {boolean} extendSelection - Whether to extend selection to include the new cell
   */
  _insertCell(position = "below", extendSelection = false) {
    if (!this.document) return;
    this.prepareForNotebookOperation();

    const isAbove = position === "above";
    const previousIndex = this.activeCellIndex;
    const insertIndex = isAbove ? this.activeCellIndex : this.activeCellIndex + 1;

    // Clear selection unless extending
    if (this.view && !extendSelection) {
      this.view.clearSelection();
    }

    this.document.insertCell(insertIndex, "code");

    // Update active cell index
    if (isAbove) {
      // Stay on the newly inserted cell
      this.activeCellIndex = insertIndex;
    } else {
      // Move to the newly inserted cell below
      this.activeCellIndex++;
    }

    this.updateView();

    // Extend selection if requested
    if (extendSelection && this.view) {
      if (isAbove) {
        this.view.extendSelection(insertIndex);
        this.view.extendSelection(previousIndex + 1);
      } else {
        this.view.extendSelection(previousIndex);
        this.view.extendSelection(insertIndex);
      }
    }
  }

  insertCellAbove() {
    this._insertCell("above", false);
  }
  insertCellBelow() {
    this._insertCell("below", false);
  }
  insertCellBelowAndEdit() {
    this._insertCell("below", false);
    if (this.view) {
      this.view.enterEditMode();
      this.focusActiveCellEditor();
    }
  }
  insertCellAboveAndExtendSelection() {
    this._insertCell("above", true);
  }
  insertCellBelowAndExtendSelection() {
    this._insertCell("below", true);
  }

  deleteCell() {
    if (!this.document) return;
    this.prepareForNotebookOperation();

    // Check if there are selected cells in the view
    const selectedIndices = this.view ? this.view.getSelectedCells() : [];

    // Clear selection before any delete operation
    if (this.view) {
      this.view.clearSelection();
    }

    if (selectedIndices.length > 1) {
      this.document.deleteCells(selectedIndices);
      // Adjust active cell index
      const minDeleted = Math.min(...selectedIndices);
      this.activeCellIndex = Math.min(minDeleted, this.document.getCellCount() - 1);
      this.activeCellIndex = Math.max(0, this.activeCellIndex);
      this.updateView();
    } else {
      this.document.deleteCell(this.activeCellIndex);
    }
  }

  moveCellUp() {
    if (!this.document) return;
    this.prepareForNotebookOperation();

    const selectedIndices = this.view ? this.view.getSelectedCells() : [];

    if (selectedIndices.length > 1) {
      // Move multiple selected cells up
      const sortedIndices = [...selectedIndices].sort((a, b) => a - b);
      const minIndex = sortedIndices[0];

      // Can't move up if first selected cell is already at top
      if (minIndex === 0) return;

      const targetIndex = minIndex - 1;

      this.document.moveCells(sortedIndices, targetIndex);

      // The document's move event already remapped the selected indexes.
      this.view.replaceSelection(this.view.getSelectedCells());
      this.updateView();
    } else {
      // Move single active cell up
      if (this.activeCellIndex > 0) {
        this.document.moveCell(this.activeCellIndex, this.activeCellIndex - 1);
      }
    }
  }

  moveCellDown() {
    if (!this.document) return;
    this.prepareForNotebookOperation();

    const selectedIndices = this.view ? this.view.getSelectedCells() : [];

    if (selectedIndices.length > 1) {
      // Move multiple selected cells down
      const sortedIndices = [...selectedIndices].sort((a, b) => a - b);
      const maxIndex = sortedIndices[sortedIndices.length - 1];

      // Can't move down if last selected cell is already at bottom
      if (maxIndex >= this.document.getCellCount() - 1) return;

      // Target is after the last selected cell + 1 (the cell below)
      const targetIndex = maxIndex + 2;

      this.document.moveCells(sortedIndices, targetIndex);

      // The document's move event already remapped the selected indexes.
      this.view.replaceSelection(this.view.getSelectedCells());
      this.updateView();
    } else {
      // Move single active cell down
      if (this.activeCellIndex < this.document.getCellCount() - 1) {
        this.document.moveCell(this.activeCellIndex, this.activeCellIndex + 1);
      }
    }
  }

  moveCell(fromIndex, toIndex) {
    if (!this.document) return;
    this.prepareForNotebookOperation();
    this.document.moveCell(fromIndex, toIndex);
  }

  /**
   * Move multiple cells to a target position
   * @param {number[]} indices - Array of cell indices to move (must be sorted)
   * @param {number} targetIndex - Target position to move cells to
   */
  moveCells(indices, targetIndex) {
    if (!this.document) return;
    this.prepareForNotebookOperation();
    this.document.moveCells(indices, targetIndex);
  }

  /**
   * Delete multiple cells at specified indices
   * @param {number[]} indices - Array of cell indices to delete
   */
  deleteCells(indices) {
    if (!this.document) return;
    this.prepareForNotebookOperation();
    this.document.deleteCells(indices);
  }

  changeCellType(type) {
    if (!this.document) return;
    this.prepareForNotebookOperation();
    const cell = this.document.getCell(this.activeCellIndex);
    if (!cell) return;

    const previousType = cell.type;
    if (previousType === type) return;

    this.document.changeCellType(this.activeCellIndex, type);
  }

  /**
   * Record a cell's own language, picked through the grammar selector.
   * null returns the cell to the notebook's language.
   */
  setCellLanguage(index, languageId) {
    if (!this.document) return;
    const cell = this.document.getCell(index);
    if (!cell || cell.getLanguage?.() === (languageId || null)) return;
    this.prepareForNotebookOperation();
    this.document.setCellLanguage(index, languageId);
  }

  // Cut/Copy/Paste cell operations
  cutCell() {
    if (!this.document) return;
    this.prepareForNotebookOperation();

    const selectedIndices = this.view ? this.view.getSelectedCells() : [];
    const indicesToCut = selectedIndices.length > 0 ? selectedIndices : [this.activeCellIndex];

    // Copy cells to clipboard
    this.cellClipboard = indicesToCut.map((i) =>
      require("./notebook-json").captureValue(
        this.document.getCell(i).toJSON({ textSnapshots: true }),
      ),
    );
    lumine.commands.invalidateAvailability();

    // Clear selection before delete
    if (this.view) {
      this.view.clearSelection();
    }

    // Delete the cells
    if (indicesToCut.length > 1) {
      this.document.deleteCells(indicesToCut);
      const minDeleted = Math.min(...indicesToCut);
      this.activeCellIndex = Math.min(minDeleted, this.document.getCellCount() - 1);
      this.activeCellIndex = Math.max(0, this.activeCellIndex);
      this.updateView();
    } else {
      this.document.deleteCell(this.activeCellIndex);
    }
  }

  copyCell() {
    if (!this.document) return;
    this.flushPendingCellSourceChanges();

    const selectedIndices = this.view ? this.view.getSelectedCells() : [];
    const indicesToCopy = selectedIndices.length > 0 ? selectedIndices : [this.activeCellIndex];

    // Copy cells to clipboard
    this.cellClipboard = indicesToCopy.map((i) =>
      require("./notebook-json").captureValue(
        this.document.getCell(i).toJSON({ textSnapshots: true }),
      ),
    );
    lumine.commands.invalidateAvailability();
  }

  pasteCellBelow() {
    if (!this.document || !this.cellClipboard || this.cellClipboard.length === 0) return;
    this.prepareForNotebookOperation();

    // Clear selection before pasting
    if (this.view) {
      this.view.clearSelection();
    }

    const insertIndex = this.activeCellIndex + 1;

    // Insert cells from clipboard and activate the first pasted cell
    this._insertCellsFromData(insertIndex, this.cellClipboard);
    this.activeCellIndex = insertIndex;
    this.updateView();
  }

  pasteCellAbove() {
    if (!this.document || !this.cellClipboard || this.cellClipboard.length === 0) return;
    this.prepareForNotebookOperation();

    // Clear selection before pasting
    if (this.view) {
      this.view.clearSelection();
    }

    const insertIndex = this.activeCellIndex;

    // Insert cells from clipboard and activate the first pasted cell
    this._insertCellsFromData(insertIndex, this.cellClipboard);
    this.activeCellIndex = insertIndex;
    this.updateView();
  }

  /**
   * Duplicate the active cell (or selected cells) below
   */
  duplicateCell() {
    if (!this.document) return;
    this.prepareForNotebookOperation();

    // Get selected indices BEFORE clearing selection
    const selectedIndices = this.view ? this.view.getSelectedCells() : [];
    const indicesToDuplicate =
      selectedIndices.length > 0 ? selectedIndices : [this.activeCellIndex];

    // Now clear selection
    if (this.view) {
      this.view.clearSelection();
    }

    // Get cell data to duplicate
    const cellsData = indicesToDuplicate.map((i) =>
      this.document.getCell(i).toJSON({ textSnapshots: true }),
    );

    // Insert after the last selected cell
    const insertIndex = Math.max(...indicesToDuplicate) + 1;

    // Insert duplicated cells and activate the first duplicated cell
    this._insertCellsFromData(insertIndex, cellsData);
    this.activeCellIndex = insertIndex;
    this.updateView();
  }

  /**
   * Insert cells from JSON data at specified index
   * @private
   */
  _insertCellsFromData(startIndex, cellsData) {
    this.document.insertCellsFromData(startIndex, cellsData, this);
    this.activeCellIndex = startIndex;
    this.updateView();
  }

  // Undo/Redo operations
  undoCellOperation() {
    return this.performSourceEditorHistory("undo");
  }

  redoCellOperation() {
    return this.performSourceEditorHistory("redo");
  }

  performSourceEditorHistory(direction) {
    if (!this.document || !this.sourceEditor) return;
    return this.sourceController?.performHistory(direction, this);
  }

  _findCellIndex(cellId, fallbackIndex = -1) {
    if (!this.document) return -1;

    if (cellId) {
      const idIndex = this.document.cells.findIndex((cell) => cell.id === cellId);
      if (idIndex !== -1) return idIndex;
    }

    if (fallbackIndex >= 0 && fallbackIndex < this.document.getCellCount()) {
      return fallbackIndex;
    }

    return -1;
  }

  /**
   * Merge the active cell with the cell below
   */
  mergeCellBelow() {
    if (!this.document) return;
    if (this.activeCellIndex >= this.document.getCellCount() - 1) return;
    this.prepareForNotebookOperation();

    const firstCell = this.document.getCell(this.activeCellIndex);
    const secondCell = this.document.getCell(this.activeCellIndex + 1);

    if (!firstCell || !secondCell) return;

    // Merge sources with newline
    let mergedSource = firstCell.getSourceSnapshot();
    mergedSource = mergedSource.replace(mergedSource.length, mergedSource.length, "\n");
    mergedSource = mergedSource.replace(
      mergedSource.length,
      mergedSource.length,
      secondCell.getSourceSnapshot(),
    );

    // Update first cell
    this.document.updateCellSource(this.activeCellIndex, mergedSource, this);

    // Delete second cell
    this.document.deleteCell(this.activeCellIndex + 1);
  }

  toggleCellOutput() {
    if (!this.document) return;
    this.prepareForNotebookOperation();
    this.document.toggleCellOutput(this.activeCellIndex);
  }

  toggleCellInput() {
    if (!this.document) return;
    this.prepareForNotebookOperation();

    // Get the cell and toggle its visibility
    const cell = this.document.getCell(this.activeCellIndex);
    if (!cell) return;

    this.document.toggleCellInput(this.activeCellIndex);

    // Immediately update the DOM for instant feedback
    if (this.view) {
      const cellView = this.view.getCellView(cell.id);
      if (cellView && cellView.element) {
        const inputArea = cellView.element.querySelector(".cell-input");
        if (inputArea) {
          inputArea.style.display = cell.inputVisible ? "" : "none";
        }
      }
    }
  }

  updateCellSource(index, source) {
    if (!this.document) return;
    const cell = this.document.getCell(index);
    if (!cell) return;

    const previousSource = cell.getSourceSnapshot();
    if (previousSource === source) {
      return;
    }

    this.document.updateCellSource(index, source, this);
  }

  flushPendingCellSourceChanges() {
    if (this.sourceController?.applying) return;

    if (!this.document || !this.view) {
      return;
    }

    for (const [cellId, cellView] of this.view.cellViews) {
      if (!cellView || !cellView.editor || !cellView._editorIsDirty) continue;

      const index = this._findCellIndex(cellId);
      if (index === -1) continue;

      const cell = this.document.getCell(index);
      if (!cell) continue;

      const source = cellView.editor.getBuffer().getTextSnapshot();
      if (!cell.getSourceSnapshot().equals(source)) {
        this.updateCellSource(index, source);
        // Keep the cell view's dirty tracking aligned with the flushed model text.
        cellView._lastKnownSource = source;
      }
      cellView.setPendingSourceChange?.(false);
    }
  }

  // Export functions

  // Prompt for an export destination; resolves undefined when cancelled.
  async promptExportPath(options) {
    const { filePath } = await lumine.window.showSaveDialog(options);
    return filePath;
  }

  async exportToPython() {
    if (!this.document) return;
    this.flushPendingCellSourceChanges();
    const lines = [];

    lines.push("#!/usr/bin/env python");
    lines.push("# -*- coding: utf-8 -*-");
    lines.push("");
    lines.push(`# Exported from: ${this.getTitle()}`);
    lines.push("");

    for (let i = 0; i < this.document.getCellCount(); i++) {
      const cell = this.document.getCell(i);
      if (cell.type === "code") {
        lines.push(`# In[${cell.executionCount || i + 1}]:`);
        lines.push(cell.getSourceSnapshot());
        lines.push("");
      } else if (cell.type === "markdown") {
        lines.push(
          require("./cell-source")
            .snapshot("# ")
            .replace(2, 2, await cell.getSourceSnapshot().mapChunks(commentMarkdown)),
        );
        lines.push("");
      }
    }

    const content = require("./cell-source").snapshot(
      lines.flatMap((line, index) => (index ? ["\n", line] : [line])),
    );
    const defaultPath = this.document.filePath
      ? this.document.filePath.replace(/\.ipynb$/i, ".py")
      : "Untitled.py";

    const newPath = await this.promptExportPath({
      defaultPath,
      filters: [{ name: "Python", extensions: ["py"] }],
    });

    if (newPath) {
      await require("./source-output").writeSource(newPath, content);
      lumine.notifications.addSuccess("Notebook exported", { detail: `Path: ${newPath}` });
    }
  }

  async exportToHtml() {
    if (!this.document) return;
    this.flushPendingCellSourceChanges();
    const lines = [];

    lines.push("<!DOCTYPE html>");
    lines.push("<html><head>");
    lines.push('<meta charset="utf-8">');
    lines.push(`<title>${this.escapeHtml(this.getTitle())}</title>`);
    lines.push("<style>");
    lines.push(
      "body { font-family: sans-serif; max-width: 900px; margin: 0 auto; padding: 20px; }",
    );
    lines.push(".cell { margin: 10px 0; border: 1px solid #ddd; border-radius: 4px; }");
    lines.push(
      ".cell-code { background: #f5f5f5; padding: 10px; font-family: monospace; white-space: pre-wrap; }",
    );
    lines.push(".cell-markdown { padding: 10px; }");
    lines.push(".cell-output { padding: 10px; border-top: 1px solid #ddd; background: #fff; }");
    lines.push(".execution-count { color: #888; font-size: 12px; padding: 5px 10px; }");
    lines.push("</style>");
    lines.push("</head><body>");
    lines.push(`<h1>${this.escapeHtml(this.getTitle())}</h1>`);

    for (let i = 0; i < this.document.getCellCount(); i++) {
      const cell = this.document.getCell(i);
      lines.push('<div class="cell">');

      if (cell.type === "code") {
        if (cell.executionCount) {
          lines.push(`<div class="execution-count">In [${cell.executionCount}]:</div>`);
        }
        lines.push(
          require("./cell-source").snapshot([
            '<div class="cell-code">',
            await cell.getSourceSnapshot().mapChunks(escapeHtmlChunk),
            "</div>",
          ]),
        );

        if (cell.outputs && cell.outputs.length > 0) {
          lines.push('<div class="cell-output">');
          for (const output of cell.outputs) {
            if (output.text) {
              lines.push(
                require("./cell-source").snapshot([
                  "<pre>",
                  await require("./cell-source").snapshot(output.text).mapChunks(escapeHtmlChunk),
                  "</pre>",
                ]),
              );
            } else if (output.data) {
              if (output.data["text/html"]) {
                lines.push(require("./cell-source").snapshot(output.data["text/html"]));
              } else if (output.data["text/plain"]) {
                lines.push(
                  require("./cell-source").snapshot([
                    "<pre>",
                    await require("./cell-source")
                      .snapshot(output.data["text/plain"])
                      .mapChunks(escapeHtmlChunk),
                    "</pre>",
                  ]),
                );
              }
            }
          }
          lines.push("</div>");
        }
      } else if (cell.type === "markdown") {
        const source = cell.getSourceSnapshot();
        if (source.length <= 1024 * 1024)
          lines.push(`<div class="cell-markdown">${renderMarkdown(source.toString())}</div>`);
        else
          lines.push(
            require("./cell-source").snapshot([
              '<pre class="cell-markdown-source">',
              await source.mapChunks(escapeHtmlChunk),
              "</pre>",
            ]),
          );
      }

      lines.push("</div>");
    }

    lines.push("</body></html>");

    const content = require("./cell-source").snapshot(
      lines.flatMap((line, index) => (index ? ["\n", line] : [line])),
    );
    const defaultPath = this.document.filePath
      ? this.document.filePath.replace(/\.ipynb$/i, ".html")
      : "Untitled.html";

    const newPath = await this.promptExportPath({
      defaultPath,
      filters: [{ name: "HTML", extensions: ["html"] }],
    });

    if (newPath) {
      await require("./source-output").writeSource(newPath, content);
      lumine.notifications.addSuccess("Notebook exported", { detail: `Path: ${newPath}` });
    }
  }

  escapeHtml(text) {
    const map = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#039;",
    };
    return text.replace(/[&<>"']/g, (m) => map[m]);
  }

  // Selection adjustment helpers
  // These adjust the view's selectedCells Set when cells are inserted/deleted/moved

  /**
   * Adjust selection indices when a cell is inserted
   * @private
   */
  _adjustSelectionForInsert(insertIndex) {
    if (!this.view || this.view.selectedCells.size === 0) return;

    const newSelection = new Set();
    for (const selectedIndex of this.view.selectedCells) {
      if (insertIndex <= selectedIndex) {
        newSelection.add(selectedIndex + 1);
      } else {
        newSelection.add(selectedIndex);
      }
    }
    this.view.selectedCells = newSelection;
  }

  /**
   * Adjust selection indices when a cell is deleted
   * @private
   */
  _adjustSelectionForDelete(deletedIndex) {
    if (!this.view || this.view.selectedCells.size === 0) return;

    const newSelection = new Set();
    for (const selectedIndex of this.view.selectedCells) {
      if (selectedIndex < deletedIndex) {
        newSelection.add(selectedIndex);
      } else if (selectedIndex > deletedIndex) {
        newSelection.add(selectedIndex - 1);
      }
      // Deleted index is simply not added to newSelection
    }
    this.view.selectedCells = newSelection;
  }

  /**
   * Adjust selection indices when a cell is moved
   * @private
   */
  _adjustSelectionForMove(fromIndex, toIndex) {
    if (!this.view || this.view.selectedCells.size === 0) return;

    const newSelection = new Set();
    for (const selectedIndex of this.view.selectedCells) {
      if (selectedIndex === fromIndex) {
        // The moved cell
        newSelection.add(toIndex);
      } else if (fromIndex < toIndex) {
        // Moving down: indices between fromIndex and toIndex shift up by 1
        if (selectedIndex > fromIndex && selectedIndex <= toIndex) {
          newSelection.add(selectedIndex - 1);
        } else {
          newSelection.add(selectedIndex);
        }
      } else {
        // Moving up: indices between toIndex and fromIndex shift down by 1
        if (selectedIndex >= toIndex && selectedIndex < fromIndex) {
          newSelection.add(selectedIndex + 1);
        } else {
          newSelection.add(selectedIndex);
        }
      }
    }
    this.view.selectedCells = newSelection;
  }

  _mapIndexForMultiMove(index, movedIndices, targetIndex) {
    const sorted = [...movedIndices].sort((a, b) => a - b);
    const movedPosition = sorted.indexOf(index);
    if (movedPosition !== -1) return targetIndex + movedPosition;

    const compactIndex = index - sorted.filter((movedIndex) => movedIndex < index).length;
    return compactIndex >= targetIndex ? compactIndex + sorted.length : compactIndex;
  }

  // Event handlers
  onDidChange(callback) {
    return this.emitter.on("did-change", callback);
  }

  onDidSave(callback) {
    return this.emitter.on("did-save", callback);
  }

  onDidDestroy(callback) {
    return this.emitter.on("did-destroy", callback);
  }

  onDidChangeTitle(callback) {
    return this.emitter.on("did-change-title", callback);
  }

  onDidChangePath(callback) {
    return this.emitter.on("did-change-path", callback);
  }

  onDidChangeFileState(callback) {
    return this.emitter.on("did-change-file-state", callback);
  }

  destroy() {
    if (this._destroyed) return;
    if (!this.document?.isDestroyed()) this.sourceController?.flushPendingChanges(this);
    this._destroyed = true;
    this.cellReveal?.abort();

    this.sourceController?.detach(this);
    if (this._cellViewUpdateFrame) {
      this.cancelFrame(this._cellViewUpdateFrame);
      this._cellViewUpdateFrame = null;
    }

    if (this._searchAdapter) {
      this._searchAdapter.destroy();
      this._searchAdapter = null;
    }

    if (this.disposables) {
      this.disposables.dispose();
    }

    if (this.emitter) {
      this.emitter.emit("did-destroy");
      this.emitter.dispose();
    }

    if (this.view) {
      this.view.destroy();
    }

    if (this._chrome) {
      this._chrome.destroy();
      this._chrome = null;
    }

    // Clean up container element
    if (this._containerElement) {
      this._containerElement.innerHTML = "";
      if (this._containerElement.parentNode) {
        this._containerElement.parentNode.removeChild(this._containerElement);
      }
    }
    this._containerElement = null;

    // Release reference to document
    if (this.document) {
      this.document.release();
    }
  }
}

function metadataEqual(left, right) {
  return require("node:util").isDeepStrictEqual(left, right);
}

function waitForSignal(promise, signal) {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const aborted = () => reject(signal.reason);
    signal.addEventListener("abort", aborted, { once: true });
    Promise.resolve(promise)
      .then(resolve, reject)
      .finally(() => {
        signal.removeEventListener("abort", aborted);
      });
  });
}

module.exports = JupyterNotebookEditor;

function commentMarkdown(text) {
  return text.replace(/\n/g, "\n# ");
}
function escapeHtmlChunk(text) {
  const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;" };
  return text.replace(/[&<>"']/g, (character) => entities[character]);
}
