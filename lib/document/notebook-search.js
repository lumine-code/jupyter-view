/**
 * NotebookSearchAdapter - search-panel search adapter for the notebook.
 *
 * Consumed by search-panel through the search.adapter service. It
 * scans every cell's source for the query, highlights matches in the cells that
 * have editors, navigates across cells (scrolling / selecting / entering edit
 * mode for markdown), and replaces matches in place. The notebook is editable,
 * so canReplace is true.
 */

const { CompositeDisposable, Emitter, TextBuffer } = require("lumine");
const cellSource = require("../cells/cell-source");

const RESCAN_DELAY = 150;

// Minimal unescaping of a regex replacement string (mirrors find-and-replace's
// handling of \n, \t, \r, \\). $-style backreferences are handled by replace().
function unescapeReplacement(text) {
  return text.replace(/\\(.)/g, (_, ch) => {
    switch (ch) {
      case "n":
        return "\n";
      case "t":
        return "\t";
      case "r":
        return "\r";
      case "\\":
        return "\\";
      default:
        return ch;
    }
  });
}

// A mounted editor owns its buffer. For a rendered cell, search a private
// buffer backed by the model's immutable source and release it with the cell.
class CellSearch {
  constructor(cell, cellIndex, mounted, onChange) {
    this.cell = cell;
    this.cellIndex = cellIndex;
    this.owned = !mounted;
    this.source = mounted?.getTextSnapshot() ?? cellSource.forCell(cell);
    this.buffer = mounted ?? new TextBuffer();
    if (mounted) {
      this.subscription = mounted.onDidChangeText(onChange);
    } else {
      try {
        this.buffer.setTextInRange(this.buffer.getRange(), this.source, {
          normalizeLineEndings: false,
        });
        this.buffer.clearUndoStack();
      } catch (error) {
        this.buffer.destroy();
        throw error;
      }
    }
    this.bufferRevision = this.buffer.getTextRevision();
  }

  matches(cell, mounted) {
    return (
      this.cell === cell &&
      !this.buffer.isDestroyed() &&
      this.buffer.getTextRevision() === this.bufferRevision &&
      (mounted ? this.buffer === mounted : this.owned && cellSource.forCell(cell) === this.source)
    );
  }

  prepare(expression) {
    if (
      this.complete &&
      this.expression.source === expression.source &&
      this.expression.flags === expression.flags
    )
      return;
    this.controller?.abort();
    this.controller = new AbortController();
    this.expression = expression;
    this.count = 0;
    this.complete = false;
    this.session = this.buffer.createSearch(expression, { signal: this.controller.signal });
  }

  dispose() {
    this.controller?.abort();
    this.subscription?.dispose();
    if (this.owned) this.buffer.destroy();
  }
}

class NotebookSearchAdapter {
  canReplace = true;

  constructor(notebookEditor) {
    this.notebookEditor = notebookEditor;
    this.emitter = new Emitter();
    this.currentResult = null;
    this.currentIndex = -1;
    this.global = null; // global regex (scanning)
    this.useRegex = false;
    this.presentation = null;
    this.disposables = new CompositeDisposable();
    this.states = [];
    this.pending = false;
    this.resultCount = 0;

    const document = notebookEditor.document;
    if (document && document.onDidChange) {
      this.disposables.add(
        document.onDidChange((event) => {
          if (event?.category === "history" && event.affectsSource !== false)
            this._scheduleRescan();
        }),
      );
    }
    this.disposables.add(
      lumine.workspace.onDidChangeActivePaneItem((item) => {
        if (this.controller && item !== this.notebookEditor) {
          this.deactivate();
        }
      }),
    );
  }

  onDidUpdate(callback) {
    return this.emitter.on("did-update", callback);
  }

  onDidChangeCurrentResult(callback) {
    return this.emitter.on("did-change-current-result", callback);
  }

  onDidError(callback) {
    return this.emitter.on("did-error", callback);
  }

  // --- querying -------------------------------------------------------------

  search(findOptions) {
    if (this.destroyed) return;
    if (!findOptions.findPattern) {
      this.global = null;
      this._scan();
      return;
    }
    try {
      const regex = findOptions.getFindPatternRegex();
      this.global = new RegExp(regex.source, regex.global ? regex.flags : regex.flags + "g");
    } catch (error) {
      this.global = null;
      this._scan({ error });
      return;
    }
    this.useRegex = Boolean(findOptions.useRegex);
    return this._scan();
  }

  _scheduleRescan = () => {
    if (this.destroyed || !this.global || this.publishing) return;
    this.controller?.abort();
    if (this._rescanTimer) clearTimeout(this._rescanTimer);
    this._rescanTimer = setTimeout(() => {
      this._rescanTimer = null;
      if (this.global) this._scan();
    }, RESCAN_DELAY);
  };

  _cells() {
    return this.notebookEditor.document?.cells ?? [];
  }

  _cancelScan() {
    if (this._rescanTimer) {
      clearTimeout(this._rescanTimer);
      this._rescanTimer = null;
    }
    this.controller?.abort();
    this.navigationController?.abort();
    this.replacementController?.abort();
    this.replacementController = null;
  }

  _disposeScan() {
    this._cancelScan();
    for (const state of this.states) state.dispose();
    this.states = [];
  }

  _prepareCells(expression) {
    const cells = expression ? this._cells().slice() : [];
    const previous = this.states;
    this.states = [];
    try {
      for (const [index, cell] of cells.entries()) {
        const mounted = this._cellEditor(cell)?.getBuffer?.();
        let state = previous[index];
        if (!state?.matches(cell, mounted)) {
          state = new CellSearch(cell, index, mounted, this._scheduleRescan);
        }
        this.states.push(state);
        state.revision = cell.sourceRevision;
        state.preceding = null;
        state.prepare(expression);
        this.resultCount += state.count;
      }
    } finally {
      for (const state of previous) {
        if (this.states[state.cellIndex] !== state) state.dispose();
      }
    }
  }

  _scan({ error = null, prepareOnly = false } = {}) {
    // The replacement owner refreshes once the publication lock has been released.
    if (this.destroyed || this.publishing) return Promise.resolve(false);
    this._cancelScan();
    const controller = new AbortController();
    this.controller = controller;
    this.scanPromise = null;
    const current = () => this.controller === controller && !controller.signal.aborted;
    this.resultCount = 0;
    this.queryError = error;
    this.pending = Boolean(this.global);
    this._clearResult();
    if (!current()) return Promise.resolve(false);
    try {
      this._prepareCells(this.global);
    } catch (failure) {
      this._disposeScan();
      this.queryError = failure;
      this.pending = false;
      this.resultCount = 0;
    }
    // A listener can synchronously search again or switch away from this notebook.
    this.emitter.emit("did-update");
    if (this.controller !== controller) return Promise.resolve(false);
    if (this.queryError) {
      this.emitter.emit("did-error", this.queryError);
      return Promise.resolve(false);
    }
    if (!this.global || prepareOnly || !current()) return Promise.resolve();
    const scan = this._collect(this.states, controller, current);
    if (current()) this.scanPromise = scan;
    return scan;
  }

  async _collect(states, controller, current) {
    // A refresh retires the active counter. Completed cells keep their search
    // sessions and sparse checkpoints for subsequent navigation.
    let counting;
    const stop = () => counting?.abort();
    controller.signal.addEventListener("abort", stop, { once: true });
    try {
      let preceding = 0;
      for (const state of states) {
        state.preceding = preceding;
        if (state.complete) {
          preceding += state.count;
          continue;
        }
        counting = state.controller;
        await state.session.collect({
          limit: 0,
          onProgress: ({ count, complete }) => {
            if (!current()) return;
            this.resultCount += count - state.count;
            state.count = count;
            state.complete = complete;
            if (complete) counting = null;
            this.emitter.emit("did-update");
          },
        });
        if (!current()) return false;
        preceding += state.count;
      }
      this.pending = false;
      if (this.currentResult?.index < 0) {
        const result = this.currentResult;
        const session = states[result.cellIndex].session.withSignal(controller.signal);
        const found = await session.findNear(result.start, {
          inclusive: true,
          allowLocal: false,
        });
        if (current() && this.currentResult === result && found?.start === result.start)
          result.index = found.index;
      }
      if (current()) {
        this.currentIndex = this._globalOrdinal(this.currentResult);
        this.emitter.emit("did-update");
      }
    } catch (error) {
      if (current()) {
        this.queryError = error;
        this.pending = false;
        this.resultCount = 0;
        controller.abort();
        this.emitter.emit("did-update");
        if (this.controller === controller) this.emitter.emit("did-error", error);
      }
    } finally {
      controller.signal.removeEventListener("abort", stop);
    }
  }

  _globalOrdinal(match) {
    if (!match || match.index < 0) return -1;
    const preceding = this.states[match.cellIndex]?.preceding;
    return preceding == null ? -1 : preceding + match.index;
  }

  isPending() {
    return this.pending;
  }

  dataChanged() {
    if (this.global) return this._scan();
  }

  _clearResult() {
    const presentation = this.presentation;
    this.presentation = null;
    this.currentResult = null;
    this.currentIndex = -1;
    if (!presentation) return;
    // Both cursor movement and decoration cleanup can start another query.
    // Detach the old result first and release only the state it owned.
    try {
      if (this._ownsSelection(presentation))
        presentation.editor.setCursorBufferPosition(presentation.match.range.end, {
          autoscroll: false,
        });
    } finally {
      presentation.layer.destroy();
    }
  }

  _highlight(editor, match) {
    if (!editor || editor.isDestroyed()) return;
    // The adapter only owns the current match. Layer destruction releases
    // both its marker and its decoration, leaving other find providers alone.
    const layer = editor.addMarkerLayer();
    const buffer = editor.getBuffer();
    this.presentation = { editor, match, layer, buffer, revision: buffer.getTextRevision() };
    layer.markBufferRange(match.range, { invalidate: "inside" });
    editor.decorateMarkerLayer(layer, { type: "highlight", class: "find-result" });
  }

  // --- navigation -----------------------------------------------------------

  getResultCount() {
    return this.resultCount;
  }

  getCurrentResultIndex() {
    return this.currentIndex;
  }

  _anchor() {
    const cells = this._cells();
    const cellIndex = Math.min(
      Math.max(this.notebookEditor.activeCellIndex || 0, 0),
      Math.max(cells.length - 1, 0),
    );
    const editor = this._cellEditor(cells[cellIndex]);
    // Start before the first character when navigating an unmounted cell.
    const offset = editor
      ? editor.getBuffer().characterIndexForPosition(editor.getCursorBufferPosition())
      : -1;
    return { cellIndex, offset };
  }

  selectNext(options) {
    return this._navigate(false, false, options);
  }

  selectFirstFromCursor(options) {
    return this._navigate(false, true, options);
  }

  selectPrevious(options) {
    return this._navigate(true, false, options);
  }

  selectAll(options) {
    return this._navigate(false, true, options, { cellIndex: 0, offset: -1 });
  }

  async _navigate(backwards, inclusive, options, anchor = this._anchor()) {
    this.navigationController?.abort();
    const controller = new AbortController();
    this.navigationController = controller;
    const query = this.controller,
      states = this.states;
    if (!query || query.signal.aborted || !states.length) return { found: false, wrapped: null };
    const signal = AbortSignal.any([query.signal, controller.signal]);
    const current = () => this.controller === query && !signal.aborted;
    try {
      for (let step = 0; step <= states.length; step++) {
        const index =
          (anchor.cellIndex + (backwards ? -step : step) + states.length) % states.length;
        const state = states[index];
        if (state.complete && state.count === 0) continue;
        // Revealing a different cell can retire the previous Markdown editor
        // without changing its source. Rebind when navigation reaches it again.
        if (state.buffer.isDestroyed()) {
          const expression = this.global;
          this._scan();
          if (this.global !== expression) return { found: false, wrapped: null };
          return this._navigate(backwards, inclusive, options, anchor);
        }
        const offset = step === 0 ? anchor.offset : backwards ? state.source.length + 1 : -1;
        const session = state.session.withSignal(signal);
        const match = await session.findNear(offset, {
          backwards,
          inclusive: step === 0 ? inclusive : true,
        });
        if (!current()) return { found: false, wrapped: null };
        if (match) {
          this._clearResult();
          if (!current()) return { found: false, wrapped: null };
          const { start, end, range } = match;
          this.currentResult = {
            cellIndex: index,
            cellId: state.cell.id,
            index: match.index,
            start,
            end,
            range,
          };
          const wrapped = backwards
            ? index > anchor.cellIndex || step === states.length
              ? "down"
              : null
            : index < anchor.cellIndex || step === states.length
              ? "up"
              : null;
          return this._reveal(wrapped, options, signal);
        }
      }
      return { found: false, wrapped: null };
    } catch (error) {
      if (error.name !== "AbortError" && current()) this.emitter.emit("did-error", error);
      return { found: false, wrapped: null };
    }
  }

  _reveal(wrapped, { mode = "zone" } = {}, signal) {
    const match = this.currentResult;
    this.currentIndex = this._globalOrdinal(match);
    const cells = this._cells();
    const cell = cells[match.cellIndex];
    const editor = this.notebookEditor;
    const view = editor.view;

    editor.setActiveCell(match.cellIndex);
    signal?.throwIfAborted();
    if (view) {
      view.setMode("edit");
      signal?.throwIfAborted();
      view.scrollToCell(match.cellIndex);
      signal?.throwIfAborted();
      const cellView = view.getCellView(cell.id);
      // Entering edit mode can mount a new editor for a Markdown cell.
      this._highlight(cellView?.editor, match);
      signal?.throwIfAborted();
      if (cellView?.editor) {
        cellView.editor.setSelectedBufferRange(match.range, { flash: true, autoscroll: false });
        signal?.throwIfAborted();
        cellView.editor.scrollToCursorPosition({ mode });
        signal?.throwIfAborted();
        cellView.focus();
      }
    }

    signal?.throwIfAborted();
    this.emitter.emit("did-change-current-result", this.currentIndex);
    signal?.throwIfAborted();
    return { found: true, wrapped };
  }

  // --- replace --------------------------------------------------------------

  _cellEditor(cell) {
    const view = this.notebookEditor.view;
    const cellView = cell && view?.getCellView(cell.id);
    const editor = cellView?.editor;
    return editor?.isDestroyed?.() ? null : editor;
  }

  async replaceCurrentMatch(replaceText, direction = "next") {
    if (!this.global) return 0;
    if (this.controller?.signal.aborted) this._scan();
    if (!this.currentResult) {
      const query = this.controller;
      const result = await this._navigate(direction === "previous", true);
      if (!result.found || this.controller !== query || query.signal.aborted || !this.currentResult)
        return 0;
    }
    return this._replacePrepared(replaceText, this.currentResult);
  }

  replaceAll(replaceText) {
    return this._replacePrepared(replaceText);
  }

  async _replacePrepared(replaceText, onlyMatch) {
    if (!this.global) return 0;
    const expression = this.global;
    const operationCells = this._cells().slice();
    const previousStates = operationCells.map((cell) => {
      const buffer = this._cellEditor(cell)?.getBuffer?.();
      return {
        cell,
        buffer,
        revision: cell.sourceRevision,
        bufferRevision: buffer?.getTextRevision(),
      };
    });
    await this.notebookEditor.sourceController?.flushPendingChanges(this.notebookEditor);
    if (
      this.global !== expression ||
      this._cells().length !== operationCells.length ||
      previousStates.some(
        (state, index) =>
          this._cells()[index] !== state.cell ||
          (state.buffer
            ? state.buffer.getTextRevision() !== state.bufferRevision
            : state.cell.sourceRevision !== state.revision),
      )
    )
      throw Object.assign(new Error("Notebook search changed"), { name: "AbortError" });
    this._scan({ prepareOnly: true });
    if (this.queryError) throw this.queryError;
    if (this.global !== expression || !this.controller || this.controller.signal.aborted)
      throw Object.assign(new Error("Notebook search changed"), { name: "AbortError" });
    const query = this.controller,
      states = this.states,
      cells = this._cells().slice();
    const controller = new AbortController();
    this.replacementController = controller;
    // Replacement performs its own complete scan. Do not count the same huge
    // source concurrently, and never derive replacements from a marker list.
    query.abort();
    this.pending = true;
    const plans = [],
      updates = [];
    const isCurrent = () =>
      this.controller === query &&
      !controller.signal.aborted &&
      this.global === expression &&
      !this.notebookEditor._destroyed &&
      this._cells().length === cells.length &&
      states.every(
        (state, index) =>
          this._cells()[index] === state.cell &&
          state.cell.sourceRevision === state.revision &&
          state.buffer.getTextRevision() === state.bufferRevision,
      );
    try {
      for (const state of states) {
        if (onlyMatch && onlyMatch.cellIndex !== state.cellIndex) continue;
        if (!isCurrent())
          throw Object.assign(new Error("Notebook source changed while preparing replacement"), {
            name: "AbortError",
          });
        const plan = await state.buffer.prepareReplaceAllMatches(
          expression,
          this.useRegex ? unescapeReplacement(replaceText) : replaceText,
          {
            signal: controller.signal,
            literalReplacement: !this.useRegex,
            ...(onlyMatch ? { onlyMatch: { start: onlyMatch.start, end: onlyMatch.end } } : {}),
          },
        );
        plans.push(plan);
        if (plan.count) updates.push({ index: state.cellIndex, source: plan.snapshot });
      }
      this.publishing = true;
      return this.notebookEditor.document.withSourcePublicationLock((publicationToken) =>
        TextBuffer.commitPreparedReplacements(plans, {
          signal: controller.signal,
          isCurrent,
          didCommit: () =>
            this.notebookEditor.document.updateCellSources(updates, this.notebookEditor, {
              publicationToken,
            }),
        }),
      );
    } finally {
      this.publishing = false;
      for (const plan of plans) plan.dispose();
      if (this.replacementController === controller) {
        this.replacementController = null;
        this._scan();
      }
    }
  }

  // --- selection helpers ----------------------------------------------------

  _activeEditor() {
    const cells = this._cells();
    const editor = this.notebookEditor;
    const cell = cells[editor.activeCellIndex || 0];
    const view = editor.view;
    const cellView = cell && view?.getCellView(cell.id);
    return cellView ? cellView.editor : null;
  }

  hasSelectionMatchingResult() {
    return (
      this.presentation != null &&
      this.presentation.match.cellIndex === (this.notebookEditor.activeCellIndex || 0) &&
      this._ownsSelection(this.presentation)
    );
  }

  _ownsSelection({ editor, buffer, revision, match }) {
    const cell = this._cells()[match.cellIndex];
    return (
      cell?.id === match.cellId &&
      this._cellEditor(cell) === editor &&
      editor.getBuffer() === buffer &&
      buffer.getTextRevision() === revision &&
      match.start !== match.end &&
      editor.getCursorCount() === 1 &&
      editor.getSelectedBufferRange().isEqual(match.range)
    );
  }

  isSelectionEmpty() {
    const active = this._activeEditor();
    return active ? active.getSelectedBufferRange().isEmpty() : true;
  }

  getBuffer() {
    return this._activeEditor()?.getBuffer();
  }

  getSelectedBufferRange() {
    return this._activeEditor()?.getSelectedBufferRange();
  }

  getCursorBufferPosition() {
    return this._activeEditor()?.getCursorBufferPosition();
  }

  getSelectedText() {
    const active = this._activeEditor();
    return active && active.getSelectedText ? active.getSelectedText() : "";
  }

  getWordUnderCursor() {
    const active = this._activeEditor();
    return active && active.getWordUnderCursor ? active.getWordUnderCursor() : "";
  }

  getWrapIconHost() {
    const view = this.notebookEditor.view;
    return view && view.element ? view.element : null;
  }

  // Clear matches/highlights when the notebook is no longer the active search
  // target (e.g. focus moved to another pane).
  deactivate() {
    this._disposeScan();
    this.controller = null;
    this.pending = false;
    this.resultCount = 0;
    this.global = null;
    this._clearResult();
  }

  destroy() {
    this.destroyed = true;
    this.disposables.dispose();
    this.deactivate();
    this.emitter.dispose();
  }
}

module.exports = NotebookSearchAdapter;
