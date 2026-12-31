/** @jsx etch.dom */
/**
 * NotebookView - the notebook's toolbar and its list of cells.
 */

const etch = require("@lumine-code/etch");
etch.setScheduler(lumine.views);
const { AnimationFrame, CompositeDisposable, Disposable } = require("lumine");
const CellView = require("./cells/cell-view");
const CellViewport = require("./cells/cell-viewport");
const notebookIcon = require("./presentation/notebook-icon");
const notebookKernel = require("./execution/notebook-kernel");
const PresentationFrames = require("./presentation/presentation-frames");
const { inspectCellDrag, readCellDrag } = require("./cells/cell-drag");
const { getGrammarForLanguage, getNotebookLanguage } = require("./document/notebook-language");

const CELL_TYPES = [
  { value: "code", label: "Code" },
  { value: "markdown", label: "Markdown" },
  { value: "raw", label: "Raw" },
];
const DEFERRED_CELL_THRESHOLD = 80;
const DEFERRED_PREVIEW_THRESHOLD = 512;
const CELL_GROUP_SIZE = 64;
const KERNEL_BUTTONS = [
  ["interrupt", "Interrupt Kernel"],
  ["restart", "Restart Kernel"],
  ["shutdown", "Shutdown Kernel"],
];
const INTERRUPT_UNAVAILABLE = new Set([
  "loading",
  "recovering",
  "unresponsive",
  "restarting",
  "shutting-down",
]);

// Both the notebook and a height-limited cell can clip the same range.
// Apply the editor's scroll zone independently to each visible rectangle.
function revealDelta(top, bottom, height, lineHeight, marginLines, { mode, reversed }) {
  const maxMargin = Math.floor((height / lineHeight - 1) / 2);
  const margin = Math.max(0, Math.min(marginLines, maxMargin)) * lineHeight;
  const travel = height - 2 * margin - (bottom - top);
  const upper = margin + travel * (mode[0] / 100);
  const lower = margin + travel * (mode[1] / 100);
  if (travel < 0) return top - (reversed === false ? lower : upper);
  if (top < Math.min(upper, lower)) return top - upper;
  if (top > Math.max(upper, lower)) return top - lower;
  return 0;
}

function kernelActions(state) {
  const lifecycle = state?.connectionState ?? state?.executionState;
  const available = Boolean(state && lifecycle !== "dead");
  return {
    interrupt: available && !INTERRUPT_UNAVAILABLE.has(lifecycle),
    restart: available && state.capabilities.restart === true,
    shutdown: available,
  };
}

class CellTypeSelectBox {
  constructor(props) {
    this.props = props;
    this.controller = lumine.menu.createSelectBox({
      items: CELL_TYPES,
      value: props.value,
      ariaLabel: "Cell type",
      className: "cell-type-select",
    });
    this.element = this.controller.element;
    this.changeDisposable = this.controller.onDidChange(({ value }) => this.props.onChange(value));
    this.wheelHandler = (event) => this.props.onWheel(event);
    this.element.addEventListener("wheel", this.wheelHandler, { passive: false });
  }

  update(props) {
    this.props = props;
    this.controller.setValue(props.value);
  }

  destroy() {
    this.element.removeEventListener("wheel", this.wheelHandler);
    this.changeDisposable.dispose();
    this.controller.destroy();
  }
}

class NotebookView {
  constructor(props) {
    this.props = props;
    this.mode = "command"; // 'command' or 'edit'
    this.selectedCells = new Set(); // Set of selected cell indices
    this.styledSelection = new Set(); // Cell ids currently styled as selected.
    this.showSelection = true;
    this._selectionAnchor = null; // Anchor index for range-extension (shift+arrow / shift+click)
    this.draggingCellId = null;
    this.draggingCellIds = new Set();
    this._dropIndicatorCellId = null;
    this._dropIndicatorPosition = null;
    this._dropIndicatorElement = null;
    this._dropIndicatorClass = null;
    this._dragLeaveFrame = null;
    this._autoScrollFrame = new AnimationFrame();
    this._dropPointerY = null;
    this._mouseButtonDown = false; // Track mouse button state for selection
    this._observedContainer = null;
    this._scrollEndInset = 0;
    this._dragContainer = null;
    this._gesture = null;
    this.scrollCallbacks = new Set();
    this.selectionCallbacks = new Set();
    this._tooltips = new CompositeDisposable();
    this._tooltipTargets = new WeakSet();
    this.cellViewport = new CellViewport(this);
    this.availableKernelActions = this.readKernelActions();

    etch.initialize(this);
    this.updateCellGroups();
    this._kernelSubscription = notebookKernel.onDidChange(this.refreshKernelActions);
    this._heightSubscription = CellView.observeHeightChanges(() => {
      if (this.destroyed) return;
      for (const cell of this.props.cells || []) {
        const view = this.getCellView(cell.id);
        if (view) {
          view.deferredHeight = null;
          etch.update(view);
        }
      }
    });
    this._frames = new PresentationFrames(this.element);
    this._frameParticipant = lumine.views.addWindowParticipant(this.element, this);

    // Set up focus tracking for mode switching
    this.element.addEventListener("focusin", this.handleFocusIn.bind(this));
    this.element.addEventListener("focusout", this.handleFocusOut.bind(this));
    this.element.addEventListener("click", this.handleClick.bind(this));
    const cancelReveal = () => this.cancelEditorReveal();
    this.element.addEventListener("wheel", cancelReveal, { passive: true, capture: true });
    this.element.addEventListener("pointerdown", cancelReveal, { passive: true, capture: true });

    // Watch for scrollPastEnd setting changes
    this._scrollPastEndConfigOptions = this.scrollPastEndConfigOptions();
    this._scrollPastEndDisposable = lumine.config.onDidChange(
      "editor.scrollPastEnd",
      this._scrollPastEndConfigOptions,
      () => this.applyScrollPastEnd(),
    );

    // Track mouse button state to avoid mode switch during text selection
    // Also activate pane immediately on mousedown for responsive feel
    this.element.addEventListener("mousedown", (event) => {
      if (this.destroyed || (event.button !== 0 && event.button !== 2)) return;
      this._mouseButtonDown = true;
      this.watchGesture();
      this.activatePane();
      this.pressPreview(event);
    });
    this._inputDocument = this.element.ownerDocument;

    // The container only exists once the first render has run.
    this.readAfterUpdate();
  }

  requestFrame(callback) {
    return this._frames.request(callback);
  }

  cancelFrame(frame) {
    this._frames.cancel(frame);
  }

  prepareWindowChange() {
    this.cancelEditorReveal();
    this.cellViewport.detach();
    this.pageScroller?.interrupt();
    this.endGesture();
  }

  didAttachToWindow() {
    this._frames.didAttachToWindow();
    const document = this.element.ownerDocument;
    if (!this.cellViewport.observer || document !== this._inputDocument) this.cellViewport.attach();
    if (document === this._inputDocument) return;
    this.endGesture();
    this._inputDocument = document;
    this.setupCellDragAndDrop();
  }

  // Buttons that only dispatch a command, so the toolbar can list them.
  commandButtons() {
    return [
      ["jupyter-view:run-cell", "run", "Run Cell"],
      ["jupyter-view:run-cell-and-move-down", "run-next", "Run Cell and Move Down"],
      ["jupyter-view:run-all", "run-all", "Run All Cells"],
    ];
  }

  // Buttons that call the editor directly, with the command they are bound to
  // shown in the tooltip.
  editorButtons() {
    return [
      // Insert points an arrow at the edge it puts the cell against; move is a
      // plain direction. Both are the weight of the run and delete glyphs
      // beside them — a plain arrow reads as "move" and the chevrons were the
      // lightest marks in the row.
      ["insert-above", "Insert Cell Above", "jupyter-view:insert-cell-above", "insertCellAbove"],
      ["insert-below", "Insert Cell Below", "jupyter-view:insert-cell-below", "insertCellBelow"],
      ["move-up", "Move Cell Up", "jupyter-view:move-cell-up", "moveCellUp"],
      ["move-down", "Move Cell Down", "jupyter-view:move-cell-down", "moveCellDown"],
      ["delete", "Delete Cell", "jupyter-view:delete-cell", "deleteCell"],
      null,
      ["clear", "Clear Cell Output", "jupyter-view:clear-output", "clearOutput"],
      ["clear-all", "Clear All Outputs", "jupyter-view:clear-all-outputs", "clearAllOutputs"],
    ];
  }

  dispatchCommand = (command) => (event) => {
    event.preventDefault();
    event.stopPropagation();
    this.activatePane();
    lumine.commands.dispatch(this.element, command);
  };

  readKernelActions() {
    const item = this.props.editor;
    const edge = notebookKernel.getEdge();
    if (!item || !edge) {
      this.kernelActionContext = null;
      return kernelActions(null);
    }

    const { provider } = edge;
    let state = provider.peekKernelState({ item });
    const observed = this.kernelActionContext;
    if (observed?.item !== item || observed?.edge !== edge) {
      this.kernelActionContext = { item, edge };
      // A new split of an unsaved notebook can share a kernel before the
      // provider has cached the split's item identity.
      if (!state && provider.getKernelForItem(item)) state = provider.peekKernelState({ item });
    }
    return kernelActions(state);
  }

  refreshKernelActions = () => {
    if (this.destroyed) return;
    const next = this.readKernelActions();
    if (KERNEL_BUTTONS.every(([signal]) => this.availableKernelActions[signal] === next[signal]))
      return;
    this.availableKernelActions = next;
    return etch.update(this);
  };

  signalKernel = (signal) => async (event) => {
    event.preventDefault();
    event.stopPropagation();
    const item = this.props.editor;
    const edge = notebookKernel.getEdge();
    if (this.destroyed || !item || !edge) return;

    try {
      const { provider } = edge;
      if (!kernelActions(provider.peekKernelState({ item }))[signal]) return;
      const session = provider.getKernelForItem(item);
      if (!session || session.isDestroyed()) return;
      const { generation } = session;
      this.activatePane();
      if (this.destroyed || item !== this.props.editor || edge !== notebookKernel.getEdge()) return;
      await provider.signalKernelForItem(item, { session, generation, signal });
    } catch (error) {
      if (this.destroyed || edge !== notebookKernel.getEdge()) return;
      lumine.notifications.addError(`Could not ${signal} the notebook kernel`, {
        detail: error.message || String(error),
        persistent: true,
      });
    }
  };

  callEditor = (method) => () => {
    const { editor } = this.props;
    if (editor) editor[method]();
  };

  handleCellTypeChange = (value) => {
    const { editor } = this.props;
    if (editor) editor.changeCellType(value);
  };

  // Scrolling the dropdown cycles the type, which is quicker than opening it.
  handleCellTypeWheel = (event) => {
    if (event.defaultPrevented || !Number.isFinite(event.deltaY) || event.deltaY === 0) return;
    const { editor } = this.props;
    const select = this.refs.cellTypeSelect?.controller;
    if (!editor || !select || select.element.disabled) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.deltaY > 0) select.selectNext();
    else select.selectPrevious();
  };

  activeCellType() {
    const { cells, activeCellIndex } = this.props;
    return cells && cells[activeCellIndex] ? cells[activeCellIndex].type : "code";
  }

  renderToolbar() {
    return (
      <div className="jupyter-notebook-toolbar">
        <div className="toolbar-left">
          {this.commandButtons().map(([command, icon, label]) => (
            <button
              key={command}
              type="button"
              className="btn btn-sm jupyter-action-button native-key-bindings"
              attributes={{ "aria-label": label }}
              ref={`command-${command}`}
              onClick={this.dispatchCommand(command)}
            >
              {notebookIcon(icon)}
            </button>
          ))}
          <div className="toolbar-separator" />
          {KERNEL_BUTTONS.map(([signal, label]) => (
            <button
              key={signal}
              type="button"
              className="btn btn-sm jupyter-action-button native-key-bindings"
              attributes={{ "aria-label": label }}
              disabled={!this.availableKernelActions[signal]}
              ref={`kernel-${signal}`}
              onClick={this.signalKernel(signal)}
            >
              {notebookIcon(signal)}
            </button>
          ))}
          <div className="toolbar-separator" />
          {this.editorButtons().map((entry, index) =>
            entry ? (
              <button
                key={entry[3]}
                type="button"
                className="btn btn-sm jupyter-action-button native-key-bindings"
                attributes={{ "aria-label": entry[1] }}
                ref={`editor-${entry[3]}`}
                onClick={this.callEditor(entry[3])}
              >
                {notebookIcon(entry[0])}
              </button>
            ) : (
              <div key={`sep-editor-${index}`} className="toolbar-separator" />
            ),
          )}
          <div className="toolbar-separator" />
          <CellTypeSelectBox
            ref="cellTypeSelect"
            value={this.activeCellType()}
            onChange={this.handleCellTypeChange}
            onWheel={this.handleCellTypeWheel}
          />
          <div className="toolbar-separator" />
          <span className="mode-indicator" ref="modeIndicator">
            {this.mode === "edit" ? "Edit" : "Command"}
          </span>
        </div>
      </div>
    );
  }

  // Props for one cell. The navigation callbacks close over the index, so they
  // are rebuilt per render rather than cached.
  cellProps(cell, index, cellsArray, notebookLanguage) {
    const { activeCellIndex, editor } = this.props;

    const focusSibling = (target, toEnd) => {
      const destination = cellsArray[target];
      if (!editor || !destination) return;
      editor.setActiveCell(target);
      if (this.destroyed || this.props.cells[this.props.activeCellIndex] !== destination) return;
      const view = this.getCellView(destination.id);
      if (!view) return;
      view.focus();
      if (view.editor && this.props.cells[this.props.activeCellIndex] === destination) {
        const row = toEnd ? view.editor.getLastBufferRow() : 0;
        view.editor.setCursorBufferPosition([row, toEnd ? Infinity : 0], { mode: "zone" });
      }
    };

    return {
      cell,
      index,
      layoutSlot: this.deferPreviews ? "rows-" + Math.floor(index / CELL_GROUP_SIZE) : undefined,
      active: index === activeCellIndex,
      selected: this.showSelection && this.selectedCells.has(index),
      mode: this.mode,
      editor,
      notebookView: this,
      notebookLanguage,
      cellSourceRevision: cell.sourceRevision || 0,
      deferContent: cellsArray.length >= DEFERRED_CELL_THRESHOLD && index !== activeCellIndex,
      // Fill the top of a newly attached notebook before the first observer delivery.
      deferPreview: this.deferPreviews && index >= DEFERRED_CELL_THRESHOLD,
      onCellSelect: (event) => this.handleCellSelect(index, event),
      onFocus: () => editor && editor.setActiveCell(index),
      onSourceChange: (source) => editor && editor.updateCellSource(index, source),
      onLanguageChange: (languageId) => editor && editor.setCellLanguage(index, languageId),
      onEnterEditMode: (options) => this.enterEditMode(options),
      onEnterCommandMode: () => this.setMode("command"),
      onNavigateToPreviousCell: () => index > 0 && focusSibling(index - 1, true),
      onNavigateToNextCell: () => index < cellsArray.length - 1 && focusSibling(index + 1, false),
    };
  }

  render() {
    const { cells, editor } = this.props;
    const cellsArray = cells || [];
    const notebookLanguage = getNotebookLanguage(editor?.document?.metadata || {});
    const mode = this.mode === "edit" ? "edit-mode" : "command-mode";

    return (
      <div className={`jupyter-notebook ${mode}`} tabIndex={-1}>
        {this.renderToolbar()}
        <div
          className="jupyter-notebook-cells"
          ref="cellsContainer"
          attributes={{ "data-scroll-hover-scope": "local" }}
          onScroll={this.handleScroll}
          onMouseOver={this.handleCellHover}
        >
          {/* Keyed by cell id, so reordering moves each cell's element — and
              with it the TextEditor inside — instead of rebuilding them. */}
          {cellsArray.map((cell, index) => (
            <CellView
              key={cell.id}
              ref={`cell-${cell.id}`}
              {...this.cellProps(cell, index, cellsArray, notebookLanguage)}
            />
          ))}
          {/* Percentages follow the live viewport during layout, before a
              resize or a returning tab can clamp the previous scroll offset.
              Account for the top padding and the last visible overlay rail.
              The bottom padding already lies outside the percentage box. */}
          <div
            ref="scrollTail"
            attributes={{ "aria-hidden": "true" }}
            style={{
              pointerEvents: "none",
              height:
                "max(0px, 100% - 50px + var(--jupyter-cell-inset, 0px) + var(--jupyter-horizontal-rail, 0px))",
            }}
          />
        </div>
      </div>
    );
  }

  /** The cell views, keyed by cell id, as etch created them. */
  get cellViews() {
    const views = new Map();
    for (const [name, value] of Object.entries(this.refs)) {
      if (name.startsWith("cell-")) views.set(name.slice(5), value);
    }
    return views;
  }

  getCellView(cellId) {
    return this.refs[`cell-${cellId}`];
  }

  getCellIndex(cellId) {
    const { cells, editor } = this.props;
    return (
      editor?.document?.getCellIndexById?.(cellId) ??
      cells?.findIndex((cell) => cell.id === cellId) ??
      -1
    );
  }

  get cellsContainer() {
    return this.refs.cellsContainer || null;
  }

  get deferPreviews() {
    return this.props.cells?.length >= DEFERRED_PREVIEW_THRESHOLD;
  }

  // Isolate layout and hit testing in long notebooks. Slots keep the cell
  // elements in one keyed list: moving across a boundary preserves the live
  // editor, focus, selection and undo history. The unnamed slot leaves the
  // scroll reserve outside the groups and takes all cells after a shrink.
  updateCellGroups() {
    const port = this.cellsContainer;
    const count = this.deferPreviews ? Math.ceil(this.props.cells.length / CELL_GROUP_SIZE) : 0;
    if (!port || (!count && !port.shadowRoot)) return;
    const root = port.shadowRoot ?? port.attachShadow({ mode: "open" });
    const doc = port.ownerDocument;
    if (!root.lastElementChild) root.appendChild(doc.createElement("slot"));
    while (root.childElementCount <= count) {
      const slot = doc.createElement("slot");
      slot.name = "rows-" + (root.childElementCount - 1);
      slot.style.display = "block";
      slot.style.contain = "layout";
      root.insertBefore(slot, root.lastElementChild);
    }
    while (root.childElementCount > count + 1)
      root.lastElementChild.previousElementSibling.remove();
  }

  // A scrollbar jump can put the pointer over a new cell before the viewport
  // observer runs. Make the hover actions available during that same event.
  handleCellHover = (event) => {
    if (!this.cellViewport.cells.size || (event.isTrusted && this.cellViewport.scrolling)) return;
    this.cellViewport.cells.get(event.target.closest?.(".jupyter-cell"))?.materialize();
  };

  // The press can arrive while a wheel burst still shows a plain preview.
  // Chromium keeps that target for mousedown even if pointerdown replaced
  // it. Hand the original coordinates and drag to the newly mounted editor.
  pressPreview(event) {
    if (
      this.destroyed ||
      event.button !== 0 ||
      event.defaultPrevented ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      !event.target.closest?.(".cell-source-preview")
    )
      return;
    const cell = this.cellViewport.cells.get(event.target.closest(".jupyter-cell"));
    if (!cell?.contentDeferred || !cell.showsEditor) return;
    event.preventDefault();
    const { ownerDocument } = cell.element;
    const current = () =>
      !this.destroyed &&
      cell.element.isConnected &&
      cell.element.ownerDocument === ownerDocument &&
      this.getCellView(cell.props.cell.id) === cell &&
      !this.cellViewport.inactive();
    this.pageScroller?.interrupt();
    if (!current()) return;
    cell.materialize();
    const element = cell.editorElement;
    if (!current() || !element?.isConnected) return;
    element.getComponent().didMouseDownOnContent(event);
    if (!current() || cell.editorElement !== element) return;
    cell.props.onFocus?.();
    if (!current() || cell.editorElement !== element) return;
    this.clearSelection();
    if (!current() || cell.editorElement !== element || !cell.props.active) return;
    this.enterEditMode({ reveal: false });
  }

  handleScroll = () => {
    this.cellViewport.didScroll();
    if (this._dropPointerY !== null && !this._autoScrollFrame.pending)
      this.updateCellDropIndicator({ clientY: this._dropPointerY });
    for (const callback of this.scrollCallbacks) {
      callback();
    }
  };

  // Tooltips and the container listeners attach to elements the diff keeps, so
  // each is registered once for the element it is on.
  writeAfterUpdate() {
    this.updateCellGroups();
    if (this.showSelection) this.updateSelectionStyles();
  }

  readAfterUpdate() {
    for (const [command, , label] of this.commandButtons()) {
      this.addTooltip(this.refs[`command-${command}`], {
        title: label,
        keyBindingCommand: command,
      });
    }
    for (const [signal, label] of KERNEL_BUTTONS) {
      this.addTooltip(this.refs[`kernel-${signal}`], { title: label });
    }
    for (const entry of this.editorButtons()) {
      if (!entry) continue;
      this.addTooltip(this.refs[`editor-${entry[3]}`], {
        title: entry[1],
        keyBindingCommand: entry[2],
      });
    }
    this.addTooltip(this.refs.cellTypeSelect?.element, { title: "Cell Type (scroll to cycle)" });

    const container = this.cellsContainer;
    if (container && this._observedContainer !== container) {
      this._scrollGeometrySubscription?.dispose();
      this._scrollEndInset = 0;
      this._observedContainer = container;
      this.pageScroller?.dispose();
      this.pageScroller = lumine.scrollbars.createPageScroller?.(this.element, {
        viewport: container,
        wheel: true,
        getHeight: () => this.scrollViewportHeight(),
      });
      this._scrollGeometrySubscription = lumine.scrollbars.observe(container, (geometry) => {
        this._scrollEndInset = geometry.scrollEndInset || 0;
        if (geometry.viewportHeight > 0) {
          const style = this.refs.scrollTail.style;
          const inset = this._scrollEndInset + "px";
          if (style.getPropertyValue("--jupyter-horizontal-rail") !== inset)
            style.setProperty("--jupyter-horizontal-rail", inset);
        }
      });
      this.applyScrollPastEnd();
      this.cellViewport.attach();
      this.setupCellDragAndDrop();
    }
    // A structural edit can move a distant cell into view without scrolling.
    this.cellViewport.revealPreviews();
    if (this.pendingCellFocus) {
      const { cell, document, previous } = this.pendingCellFocus;
      this.pendingCellFocus = null;
      const { cells, activeCellIndex, editor } = this.props;
      const pane = editor && lumine.workspace.paneForItem(editor);
      if (
        this.mode === "edit" &&
        cells[activeCellIndex] === cell &&
        this.element.ownerDocument === document &&
        (!pane || pane.getActiveItem() === editor) &&
        (document.activeElement === previous ||
          (!previous?.isConnected && document.activeElement === document.body))
      )
        this.enterEditMode();
    }
  }

  addTooltip(element, options) {
    if (!element || this._tooltipTargets.has(element)) return;
    this._tooltipTargets.add(element);
    this._tooltips.add(lumine.tooltips.add(element, options));
  }

  setupCellDragAndDrop() {
    const container = this.cellsContainer;
    if (!container) return;

    // Remove old listeners if they exist (prevents leaks on re-render)
    if (this._dragContainer && this._dragOverHandler) {
      this._dragContainer.removeEventListener("dragenter", this._dragEnterHandler, true);
      this._dragContainer.removeEventListener("dragover", this._dragOverHandler, true);
      this._dragContainer.removeEventListener("dragleave", this._dragLeaveHandler, true);
      this._dragContainer.removeEventListener("drop", this._dropHandler, true);
    }
    this._dragContainer = container;

    this._dragEnterHandler = (event) => {
      if (!this.claimCellDragEvent(event)) return;
      this.updateCellDropIndicator(event);
    };

    this._dragOverHandler = (event) => {
      if (!this.claimCellDragEvent(event)) return;
      const speed = this.dragScrollSpeed(event.clientY);
      this.updateCellDropIndicator(event);
      if (speed) this.startAutoScroll();
      else this.stopAutoScroll();
    };

    this._dragLeaveHandler = (event) => {
      if (!this.acceptsCellDrag(event.dataTransfer)) return;
      event.stopPropagation();
      event.dataTransfer.dropEffect = "move";
      this.cancelCellDragLeave();
      if (this.cellsContainer.contains(event.relatedTarget)) {
        return;
      }
      if (event.relatedTarget == null) {
        // Chromium commonly reports a null relatedTarget while crossing child
        // boundaries. Defer cleanup and hit-test the pointer; a matching
        // enter/over cancels it, while a slow next dragover still keeps the
        // cursor and insertion marker continuous inside the container.
        const { clientX, clientY } = event;
        this._dragLeaveFrame = this.requestFrame(() => {
          this._dragLeaveFrame = null;
          const pointerElement = this.element.ownerDocument.elementFromPoint?.(clientX, clientY);
          if (pointerElement && this.cellsContainer.contains(pointerElement)) return;
          this.stopAutoScroll();
          this.clearCellDropIndicator();
        });
      } else {
        this.stopAutoScroll();
        this.clearCellDropIndicator();
      }
    };

    this._dropHandler = (event) => {
      this.stopAutoScroll();
      if (!this.claimCellDragEvent(event)) return;
      const target = this.getCellDropTarget(event);
      const payload = readCellDrag(event.dataTransfer);
      this.clearCellDropIndicator();
      if (target && payload) this.performCellDrop(payload, target);
    };

    // The container owns this embedded interaction in capture phase. That
    // keeps the accepted cursor continuous over cell editors and gaps, and
    // prevents the document's unhandled-drop fallback from seeing it.
    container.addEventListener("dragenter", this._dragEnterHandler, true);
    container.addEventListener("dragover", this._dragOverHandler, true);
    container.addEventListener("dragleave", this._dragLeaveHandler, true);
    container.addEventListener("drop", this._dropHandler, true);
  }

  claimCellDragEvent(event) {
    if (!this.acceptsCellDrag(event.dataTransfer)) {
      this.cancelCellDragLeave();
      this.stopAutoScroll();
      this.clearCellDropIndicator();
      return false;
    }
    this.cancelCellDragLeave();
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = "move";
    return true;
  }

  acceptsCellDrag(dataTransfer) {
    const offer = inspectCellDrag(dataTransfer);
    return offer?.sourceDocumentId === this.props.editor?.document?.id;
  }

  getCellDropTarget(event) {
    const cells = this.props.editor?.document?.cells || [];
    if (cells.length === 0 || !this.cellsContainer) return null;

    const directElement = event.target?.closest?.(".jupyter-cell");
    if (directElement && this.cellsContainer.contains(directElement)) {
      const cellId = directElement.getAttribute("data-cell-id");
      const cellIndex = this.getCellIndex(cellId);
      if (cellIndex >= 0) {
        const rect = directElement.getBoundingClientRect();
        // The last dragover target can have scrolled away before release.
        if (event.clientY >= rect.top && event.clientY <= rect.bottom) {
          const after = event.clientY >= rect.top + rect.height / 2;
          return this.cellDropTargetForBoundary(cellIndex + (after ? 1 : 0));
        }
      }
    }

    // Shells are stacked in document order even when their content is
    // deferred. A gap hit needs only the two surrounding midpoints.
    let low = 0;
    let high = cells.length;
    while (low < high) {
      const mid = Math.floor((low + high - 1) / 2);
      const element = this.getCellView(cells[mid].id)?.element;
      if (!element || !this.cellsContainer.contains(element)) {
        // A structural render may still be attaching the new shells.
        return this.getAttachedCellDropTarget(cells, event.clientY);
      }
      const rect = element.getBoundingClientRect();
      if (event.clientY < rect.top + rect.height / 2) high = mid;
      else low = mid + 1;
    }
    return this.cellDropTargetForBoundary(low);
  }

  getAttachedCellDropTarget(cells, y) {
    let attached = false;
    for (let index = 0; index < cells.length; index++) {
      const element = this.getCellView(cells[index].id)?.element;
      if (!element || !this.cellsContainer.contains(element)) continue;
      attached = true;
      const rect = element.getBoundingClientRect();
      if (y < rect.top) return this.cellDropTargetForBoundary(index);
      if (y <= rect.bottom) {
        return this.cellDropTargetForBoundary(index + (y >= rect.top + rect.height / 2 ? 1 : 0));
      }
    }
    return attached ? this.cellDropTargetForBoundary(cells.length) : null;
  }

  cellDropTargetForBoundary(boundaryIndex) {
    const cells = this.props.editor?.document?.cells || [];
    if (boundaryIndex < 0 || boundaryIndex > cells.length || cells.length === 0) return null;

    const indicatorPosition = boundaryIndex < cells.length ? "above" : "below";
    const indicatorCellId =
      boundaryIndex < cells.length ? cells[boundaryIndex].id : cells[cells.length - 1].id;
    const element = this.getCellView(indicatorCellId)?.element || null;
    return {
      boundaryIndex,
      indicatorCellId,
      indicatorPosition,
      element,
    };
  }

  updateCellDropIndicator(event) {
    const target = this.getCellDropTarget(event);
    const nextElement = target?.element || null;
    const nextClass = target ? `drop-${target.indicatorPosition}` : null;
    if (
      nextElement === this._dropIndicatorElement &&
      nextClass === this._dropIndicatorClass &&
      nextElement?.classList.contains(nextClass)
    ) {
      this._dropPointerY = event.clientY;
      return;
    }
    this.clearCellDropIndicator();
    nextElement?.classList.add(nextClass);
    this._dropIndicatorCellId = target?.indicatorCellId || null;
    this._dropIndicatorPosition = target?.indicatorPosition || null;
    this._dropIndicatorElement = nextElement;
    this._dropIndicatorClass = nextClass;
    this._dropPointerY = nextElement ? event.clientY : null;
    if (nextElement) this.watchGesture();
  }

  // Only the notebook holding a press or participating in a cell drag needs
  // window events. Switching tabs can hide it without blurring the window.
  watchGesture() {
    if (this._gesture || this.destroyed) return;
    const owner = this.element.ownerDocument.defaultView;
    const controller = new owner.AbortController();
    const { signal } = controller;
    const release = (event) => {
      if (event.buttons & 3) return;
      this._mouseButtonDown = false;
      this.releaseIdleGesture();
    };
    const end = () => this.endGesture();
    // Capture reaches controls that consume mouseup. A move without buttons
    // also recovers a release outside the document, without ending native DnD.
    owner.addEventListener("mouseup", release, { capture: true, signal });
    owner.addEventListener("mousemove", release, { capture: true, passive: true, signal });
    owner.addEventListener("dragend", end, { capture: true, signal });
    owner.addEventListener(
      "blur",
      (event) => {
        if (event.target === owner) end();
      },
      { signal },
    );
    const { editor } = this.props;
    const pane = editor && lumine.workspace.paneForItem(editor);
    const subscription = pane?.onDidChangeActiveItem((item) => {
      if (item !== editor) end();
    });
    this._gesture = new Disposable(() => {
      controller.abort();
      subscription?.dispose();
    });
  }

  endGesture() {
    this._mouseButtonDown = false;
    this.finishCellDrag();
  }

  releaseIdleGesture() {
    if (this._mouseButtonDown || this.draggingCellIds.size || this._dropIndicatorElement) return;
    this._gesture?.dispose();
    this._gesture = null;
  }

  clearCellDropIndicator() {
    if (this._dropIndicatorCellId != null) {
      const current = this.getCellView(this._dropIndicatorCellId)?.element;
      if (current !== this._dropIndicatorElement)
        current?.classList.remove("drop-above", "drop-below");
    }
    this._dropIndicatorElement?.classList.remove("drop-above", "drop-below");
    this._dropIndicatorCellId = null;
    this._dropIndicatorPosition = null;
    this._dropIndicatorElement = null;
    this._dropIndicatorClass = null;
    this._dropPointerY = null;
    this.releaseIdleGesture();
  }

  cancelCellDragLeave() {
    if (this._dragLeaveFrame != null) this.cancelFrame(this._dragLeaveFrame);
    this._dragLeaveFrame = null;
  }

  performCellDrop(payload, target) {
    const editor = this.props.editor;
    const notebookDocument = editor?.document;
    if (!notebookDocument || payload.sourceDocumentId !== notebookDocument.id) return false;

    const cells = notebookDocument.cells;
    const boundary = target.boundaryIndex;
    if (!Number.isInteger(boundary) || boundary < 0 || boundary > cells.length) return false;
    // Structural edits are allowed during a drag. Resolve the entire payload
    // against the current order before preparing a history entry.
    const selectedIndices = [];
    let first = cells.length;
    let last = -1;
    for (const id of payload.cellIds) {
      const index = notebookDocument.getCellIndexById(id);
      if (index < 0) return false;
      first = Math.min(first, index);
      last = Math.max(last, index);
      selectedIndices.push(index);
    }
    // Only a contiguous block can be dropped back into its original place.
    if (last - first + 1 === selectedIndices.length && boundary >= first && boundary <= last + 1)
      return false;

    const previousActiveCellId = cells[editor.activeCellIndex]?.id || null;
    editor.moveCells(selectedIndices, boundary);

    const movedIndices = payload.cellIds
      .map((cellId) => notebookDocument.getCellIndexById(cellId))
      .filter((index) => index >= 0)
      .sort((a, b) => a - b);
    const activeCellId = payload.cellIds.includes(previousActiveCellId)
      ? previousActiveCellId
      : payload.primaryCellId;
    editor.setActiveCell(notebookDocument.getCellIndexById(activeCellId));

    this.replaceSelection(movedIndices);
    return true;
  }

  beginCellDrag(payload) {
    this.finishCellDrag();
    this.draggingCellId = payload.primaryCellId;
    this.draggingCellIds = new Set(payload.cellIds);
    this.watchGesture();
    for (const cellId of payload.cellIds) {
      this.getCellView(cellId)?.element?.classList.add("dragging");
    }
  }

  isCellDragging(cellId) {
    return this.draggingCellIds.has(cellId);
  }

  getCellDropPosition(cellId) {
    return cellId === this._dropIndicatorCellId ? this._dropIndicatorPosition : null;
  }

  finishCellDrag() {
    this.cancelCellDragLeave();
    this.stopAutoScroll();
    // Removing even absent classes would enqueue mutations for every cell.
    for (const cellId of this.draggingCellIds) {
      const view = this.getCellView(cellId);
      view?.element?.classList.remove("dragging");
      if (view) this.cellViewport.recheck(view);
    }
    if (this.draggingCellIds.size) this._mouseButtonDown = false;
    this.draggingCellId = null;
    this.draggingCellIds.clear();
    this.clearCellDropIndicator();
  }

  dragScrollSpeed(clientY) {
    const height = this.scrollViewportHeight();
    const zone = Math.min(60, height / 2);
    if (!zone) return 0;
    const y = clientY - this.cellsContainer.getBoundingClientRect().top;
    const distance = Math.min(y, height - y);
    // Keep the former maximum of 15 px per 16 ms at any refresh rate.
    const speed = (15 / 16) * Math.max(0, 1 - Math.max(0, distance) / zone);
    return y < height / 2 ? -speed : speed;
  }

  startAutoScroll() {
    if (this._autoScrollFrame.pending) return;
    this.pageScroller?.interrupt();
    const owner = this.element.ownerDocument.defaultView;
    this._autoScrollTime = owner.performance.now();
    this._autoScrollRemainder = 0;
    this._autoScrollFrame.schedule(owner, this.advanceAutoScroll);
  }

  advanceAutoScroll = (time) => {
    const port = this.cellsContainer;
    if (!port?.isConnected || this._dropPointerY === null) return;
    const speed = this.dragScrollSpeed(this._dropPointerY);
    if (!speed) return;
    const elapsed = Math.max(0, Math.min(50, time - this._autoScrollTime));
    this._autoScrollTime = Math.max(time, this._autoScrollTime);
    const before = port.scrollTop;
    const limit = port.scrollHeight - port.clientHeight;
    if (speed < 0 ? before <= 0 : before >= limit) return;
    // Chromium rounds native offsets. Keep subpixel movement near the
    // margin so a small drag cannot stall on a high-refresh display.
    const target = Math.max(
      0,
      Math.min(limit, before + elapsed * speed + this._autoScrollRemainder),
    );
    port.scrollTop = target;
    const after = port.scrollTop;
    this._autoScrollRemainder = target - after;
    if (after !== before) this.updateCellDropIndicator({ clientY: this._dropPointerY });
    else if (target === 0 || target === limit) return;
    this._autoScrollFrame.schedule(port.ownerDocument.defaultView, this.advanceAutoScroll);
  };

  stopAutoScroll() {
    this._autoScrollFrame.cancel();
  }

  applyScrollPastEnd() {
    if (!this.refs.scrollTail) return;
    this.refs.scrollTail.hidden = !lumine.config.get(
      "editor.scrollPastEnd",
      this._scrollPastEndConfigOptions,
    );
  }

  scrollPastEndConfigOptions() {
    const language = getNotebookLanguage(this.props.editor?.document?.metadata || {});
    const grammar = getGrammarForLanguage(language);
    return grammar?.scopeName ? { scope: [grammar.scopeName] } : {};
  }

  update(props) {
    this.props = { ...this.props, ...props };
    if ("editor" in props) {
      this.availableKernelActions = this.readKernelActions();
    }
    if (this.draggingCellIds.size || this._dropIndicatorCellId) {
      const nextCellIds = new Set(this.props.cells?.map((cell) => cell.id));
      if (Array.from(this.draggingCellIds).some((cellId) => !nextCellIds.has(cellId))) {
        this.finishCellDrag();
      } else if (this._dropIndicatorCellId && !nextCellIds.has(this._dropIndicatorCellId)) {
        this.clearCellDropIndicator();
      }
    }
    return etch.update(this);
  }

  setActiveCellIndex(index) {
    const cells = this.props.cells;
    const previous = this.props.activeCellIndex;
    if (!cells || previous === index) return;
    this.cancelEditorReveal();
    this.props.activeCellIndex = index;
    const ids = [cells[previous]?.id, cells[index]?.id];
    return this.updateCells(ids, { sync: true });
  }

  updateCells(cellIds, options) {
    const cells = this.props.cells || [];
    const notebookLanguage = getNotebookLanguage(this.props.editor?.document?.metadata || {});
    const updates = [];
    for (const cellId of new Set(cellIds || [])) {
      if (cellId == null) continue;
      const index = this.getCellIndex(cellId);
      const cellView = this.getCellView(cellId);
      if (!cells[index] || !cellView) continue;
      const cell = cells[index];
      if (index === this.props.activeCellIndex)
        this.refs.cellTypeSelect?.controller.setValue(cell.type);
      updates.push(cellView.update(this.cellProps(cell, index, cells, notebookLanguage), options));
    }
    return Promise.all(updates);
  }

  onDidScroll(callback) {
    this.scrollCallbacks.add(callback);
    return new Disposable(() => {
      this.scrollCallbacks.delete(callback);
    });
  }

  onDidChangeSelection(callback) {
    this.selectionCallbacks.add(callback);
    return new Disposable(() => {
      this.selectionCallbacks.delete(callback);
    });
  }

  setMode(mode) {
    if (this.mode !== mode) {
      this.props.editor?.flushPendingCellSourceChanges?.();
      this.mode = mode;

      // Keymap selectors and focus must see the new mode in this event.
      this.element.classList.toggle("edit-mode", mode === "edit");
      this.element.classList.toggle("command-mode", mode !== "edit");
      this.refs.modeIndicator.textContent = mode === "edit" ? "Edit" : "Command";
      this.updateCells([this.props.cells?.[this.props.activeCellIndex]?.id], { sync: true });
      this.props.editor?.notifyNotebookModeChange?.();
    }
  }

  enterEditMode({ reveal = true } = {}) {
    this.setMode("edit");
    this.focusActiveCellEditor();
    if (!reveal) return;
    const index = this.props.activeCellIndex;
    const cells = this.props.cells;
    if (cells && cells[index]) {
      const cellView = this.getCellView(cells[index].id);
      if (cellView && cellView.editor) {
        this.scrollToCursor(index, cellView.editor, { mode: "nearest" });
      }
    }
  }

  /**
   * Focus the active cell's editor without changing mode
   */
  focusActiveCellEditor() {
    this.pendingCellFocus = null;
    const cell = this.props.cells?.[this.props.activeCellIndex];
    if (!cell) return;
    const cellView = this.getCellView(cell.id);
    if (!cellView) {
      // An inserted cell gains its editor during the pending Etch patch.
      const document = this.element.ownerDocument;
      this.pendingCellFocus = { cell, document, previous: document.activeElement };
      return;
    }
    this._skipFocusModeChange = true;
    try {
      cellView.focus();
    } finally {
      this._skipFocusModeChange = false;
    }
  }

  enterCommandMode() {
    this.setMode("command");
    this.element.focus();
  }

  /**
   * Activate the pane containing this notebook
   */
  activatePane() {
    const { editor } = this.props;
    if (editor) {
      const pane = lumine.workspace.paneForItem(editor);
      if (pane && !pane.isActive()) {
        pane.activate();
      }
    }
  }

  handleFocusIn(event) {
    // Activate the pane containing this notebook when any element receives focus
    this.activatePane();

    // Restore selection styling when notebook gains focus
    this.updateCellSelectionClasses();

    // Skip mode change if programmatically focusing.
    if (this._skipFocusModeChange) return;

    // Check if focus went to an editor inside a cell
    const isEditor = event.target.closest("lumine-text-editor");
    const isInCell = event.target.closest(".jupyter-cell");

    if (isEditor && isInCell) {
      this.setMode("edit");
    }
  }

  handleFocusOut(event) {
    const cell = this.cellViewport.cells.get(event?.target?.closest?.(".jupyter-cell"));
    this.requestFrame(() => {
      // Guard against destroyed view
      if (this.destroyed || !this.element) return;
      if (cell) this.cellViewport.recheck(cell);

      // Don't switch mode if programmatically focusing or mouse button held
      if (this._skipFocusModeChange) return;
      if (this._mouseButtonDown) return;

      const document = this.element.ownerDocument;
      if (!this.element.contains(document.activeElement)) {
        // Focus left the notebook - hide selections
        this._hideSelectionClasses();
      } else if (!document.activeElement.closest("lumine-text-editor")) {
        // Focus is in notebook but not in an editor
        this.setMode("command");
      }
    });
  }

  handleClick(event) {
    if (event.button === 1) return;
    // Activate pane on any click
    this.activatePane();

    // Don't steal focus from interactive toolbar controls.
    if (event.target.closest("input, button")) {
      return;
    }

    // Clicking on a cell but not in the editor should enter command mode
    const isEditor = event.target.closest("lumine-text-editor");
    const isCell = event.target.closest(".jupyter-cell");

    if (isCell && !isEditor) {
      // Clicked on cell but not editor - command mode
      this.setMode("command");
      this.element.focus();
    } else if (isEditor) {
      // Clicked in editor - edit mode
      this.setMode("edit");
      this.clearSelection();
    } else if (!isCell) {
      // Clicked on background (not on any cell) - command mode and clear selection
      this.setMode("command");
      this.element.focus();
      this.clearSelection();
    }
  }

  /**
   * Handle cell selection with Ctrl/Shift modifiers
   * @param {number} index - Cell index that was clicked
   * @param {MouseEvent} event - The click event
   */
  handleCellSelect(index, event) {
    const { editor, activeCellIndex } = this.props;

    if (event.ctrlKey || event.metaKey) {
      // Ctrl+click: toggle selection of clicked cell
      if (this.selectedCells.has(index)) {
        this.selectedCells.delete(index);
      } else {
        this.selectedCells.add(index);
      }
      this._selectionAnchor = null;
      // Set active cell to clicked cell
      if (editor) editor.setActiveCell(index);
    } else if (event.shiftKey) {
      // Shift+click: select range from anchor (or active cell) to clicked cell
      if (this._selectionAnchor === null) {
        this._selectionAnchor = activeCellIndex;
      }
      const anchor = this._selectionAnchor;
      const start = Math.min(anchor, index);
      const end = Math.max(anchor, index);
      this.selectedCells.clear();
      for (let i = start; i <= end; i++) {
        this.selectedCells.add(i);
      }
      if (editor) editor.setActiveCell(index);
    } else {
      // Normal click: clear selection and select only clicked cell
      this.selectedCells.clear();
      this.selectedCells.add(index);
      this._selectionAnchor = null;
      if (editor) editor.setActiveCell(index);
    }

    // Update cell views to reflect selection state
    this.updateCellSelectionClasses();
  }

  /**
   * Extend selection by one cell in the given direction (-1 = up, +1 = down).
   * Uses the selection anchor so repeated shift+arrow presses grow/shrink
   * the block around the anchor, like a file explorer.
   */
  extendSelectionByStep(direction) {
    const { editor, cells, activeCellIndex } = this.props;
    if (!editor || !cells || cells.length === 0) return;
    this.revealScrollbars();

    const nextIndex = activeCellIndex + direction;
    if (nextIndex < 0 || nextIndex >= cells.length) return;

    if (this._selectionAnchor === null) {
      this._selectionAnchor = activeCellIndex;
    }

    const anchor = this._selectionAnchor;
    const start = Math.min(anchor, nextIndex);
    const end = Math.max(anchor, nextIndex);

    this.selectedCells.clear();
    for (let i = start; i <= end; i++) {
      this.selectedCells.add(i);
    }

    editor.setActiveCell(nextIndex);
    this.scrollToCell(nextIndex);
    this.updateCellSelectionClasses();
  }

  selectPreviousCell() {
    this.extendSelectionByStep(-1);
  }

  selectNextCell() {
    this.extendSelectionByStep(1);
  }

  /**
   * Update CSS classes on cells to reflect selection state
   * Also validates and cleans up any invalid indices in selectedCells
   */
  updateCellSelectionClasses() {
    const { cells } = this.props;
    if (!cells) return;

    // Validate selection indices - remove any that are out of bounds
    const validSelection = new Set();
    for (const index of this.selectedCells) {
      if (index >= 0 && index < cells.length) {
        validSelection.add(index);
      }
    }
    this.selectedCells = validSelection;

    this.showSelection = true;
    this.updateSelectionStyles();

    for (const callback of this.selectionCallbacks) {
      callback(this.getSelectedCells());
    }
  }

  updateSelectionStyles() {
    const cells = this.props.cells || [];
    const next = new Set(
      Array.from(this.selectedCells, (index) => cells[index]?.id).filter(Boolean),
    );
    for (const id of this.styledSelection) {
      if (!next.has(id)) this.getCellView(id)?.element?.classList.remove("selected");
    }
    for (const id of next)
      if (!this.styledSelection.has(id)) this.getCellView(id)?.element?.classList.add("selected");
    this.styledSelection = next;
  }

  /**
   * Hide selection classes without clearing the selection data
   * Used when notebook loses focus
   */
  _hideSelectionClasses() {
    this.showSelection = false;
    for (const id of this.styledSelection)
      this.getCellView(id)?.element?.classList.remove("selected");
    this.styledSelection.clear();
  }

  /**
   * Clear all cell selections
   */
  clearSelection() {
    this.replaceSelection([]);
  }

  /** Replace the complete selection and notify observers once. */
  replaceSelection(indices) {
    this.selectedCells = new Set(indices || []);
    this._selectionAnchor = null;
    this.updateCellSelectionClasses();
  }

  /**
   * Extend selection to include the specified cell index
   */
  extendSelection(index) {
    this.selectedCells.add(index);
    this.updateCellSelectionClasses();
  }

  /**
   * Get array of selected cell indices
   */
  getSelectedCells() {
    return Array.from(this.selectedCells).sort((a, b) => a - b);
  }

  focusPreviousCell() {
    const { editor, activeCellIndex } = this.props;
    if (editor && this.props.cells?.length) this.revealScrollbars();
    if (editor && activeCellIndex > 0) {
      this._selectionAnchor = null;
      this.clearSelection();
      editor.setActiveCell(activeCellIndex - 1);
      this.scrollToCell(activeCellIndex - 1);
    }
  }

  focusNextCell() {
    const { editor, activeCellIndex, cells } = this.props;
    if (editor && cells?.length) this.revealScrollbars();
    if (editor && cells && activeCellIndex < cells.length - 1) {
      this._selectionAnchor = null;
      this.clearSelection();
      editor.setActiveCell(activeCellIndex + 1);
      this.scrollToCell(activeCellIndex + 1);
    }
  }

  focusFirstCell() {
    const { editor, cells } = this.props;
    if (editor && cells && cells.length > 0) {
      this._selectionAnchor = null;
      this.clearSelection();
      editor.setActiveCell(0);
      this.scrollToCell(0);
    }
  }

  focusLastCell() {
    const { editor, cells } = this.props;
    if (editor && cells && cells.length > 0) {
      this._selectionAnchor = null;
      this.clearSelection();
      editor.setActiveCell(cells.length - 1);
      this.scrollToCell(cells.length - 1);
    }
  }

  scrollToCursor(index, editor, options = { mode: "zone" }) {
    if (!this.cellsContainer || !this.props.cells?.[index]) return;
    editor.scrollToCursorPosition(options);
  }

  cancelEditorReveal() {
    if (!this.revealRead) return;
    this.revealRead.dispose();
    this.revealRead = null;
    this.pendingReveal = null;
  }

  scrollToEditorRange(index, editor, request) {
    const cell = this.props.cells?.[index];
    const view = cell && this.getCellView(cell.id);
    if (view?.editor !== editor || !this.cellsContainer) return;
    const input = view.editorContainer;
    this.pageScroller?.interrupt();
    if (input) lumine.scrollbars.interrupt?.(input);
    if (this.destroyed || view.editor !== editor || !this.cellsContainer) return;
    // Wait for the new line boxes before measuring a growing input. Only
    // the latest cursor location in a burst has to reach the scrollports.
    this.pendingReveal = {
      cell,
      editor,
      request,
      pageOffset: this.cellsContainer.scrollTop,
      inputOffset: input?.scrollTop,
    };
    if (this.revealRead) return;
    this.revealRead = lumine.views.readDocument(() => {
      this.revealRead = null;
      const current = this.pendingReveal;
      this.pendingReveal = null;
      if (current) this.revealEditorRange(current);
    });
  }

  revealEditorRange({ cell, editor, pageOffset, inputOffset, request: { screenRange, options } }) {
    const view = this.getCellView(cell.id);
    const container = this.cellsContainer;
    if (!container || view?.editor !== editor || !view.editorElement?.isConnected) return;
    const lineHeight = editor.getLineHeightInPixels();
    if (!lineHeight) return;
    const input = view.editorContainer;
    // A thumb drag or an explicit scrollTop write after the request wins.
    if (container.scrollTop !== pageOffset || input?.scrollTop !== inputOffset) return;
    this.revealScrollbars();
    if (input) lumine.scrollbars.interrupt?.(input);
    const element = view.editorElement;
    if (this.destroyed || view.editor !== editor || !element?.isConnected) return;
    const margin = editor.verticalScrollMargin;
    const pageTop = container.getBoundingClientRect().top;
    const pageHeight = this.scrollViewportHeight();
    if (!pageHeight) return;
    const origin = element.getBoundingClientRect().top - pageTop;
    // Resolving a nonzero column could synchronously render the editor.
    const rowTop = (row) =>
      origin + element.pixelPositionAfterBlocksForScreenRow(row, { viewport: true });
    let top = rowTop(screenRange.start.row);
    let bottom =
      (screenRange.end.row === screenRange.start.row ? top : rowTop(screenRange.end.row)) +
      lineHeight;
    if (input?.clientHeight && input.scrollHeight > input.clientHeight) {
      const start = input.getBoundingClientRect().top - pageTop;
      const height = input.clientHeight - lumine.scrollbars.getGeometry(input).scrollEndInset;
      const delta = revealDelta(top - start, bottom - start, height, lineHeight, margin, options);
      if (delta) {
        const previous = input.scrollTop;
        input.scrollTo({ top: previous + delta, behavior: "instant" });
        const moved = input.scrollTop - previous;
        top -= moved;
        bottom -= moved;
      }
      top = Math.max(start, top);
      bottom = Math.min(start + height, bottom);
    }
    const delta = revealDelta(top, bottom, pageHeight, lineHeight, margin, options);
    if (delta) container.scrollTo({ top: container.scrollTop + delta, behavior: "instant" });
  }

  scrollToCell(index) {
    const cells = this.props.cells;
    if (!cells || !cells[index] || !this.cellsContainer) return;
    const cellView = this.getCellView(cells[index].id);
    if (!cellView || !cellView.element) return;
    if (cellView.contentDeferred) cellView.materialize();
    this.revealScrollbars();

    const container = this.cellsContainer;
    const cellRect = cellView.element.getBoundingClientRect();
    const containerRect = container.getBoundingClientRect();

    let newScrollTop = null;
    if (cellRect.top < containerRect.top) {
      newScrollTop = container.scrollTop + (cellRect.top - containerRect.top);
    } else if (cellRect.bottom > containerRect.top + this.scrollViewportHeight()) {
      newScrollTop =
        container.scrollTop + (cellRect.bottom - containerRect.top - this.scrollViewportHeight());
    }

    if (newScrollTop !== null) {
      (this.pageScroller ?? container).scrollTo({ top: newScrollTop, behavior: "smooth" });
    }
  }

  getMode() {
    return this.mode;
  }

  getDraggingCell() {
    return this.draggingCellId;
  }

  scrollViewportHeight() {
    return Math.max(0, this.cellsContainer.clientHeight - (this._scrollEndInset || 0));
  }

  revealScrollbars() {
    this.cancelEditorReveal();
    this.pageScroller?.interrupt();
    if (this.cellsContainer) lumine.scrollbars.reveal(this.cellsContainer);
  }

  destroy() {
    this.destroyed = true;
    this.cancelEditorReveal();
    this._kernelSubscription.dispose();
    this._heightSubscription.dispose();
    this.kernelActionContext = null;
    this.cellViewport.destroy();
    this.pendingCellFocus = null;
    if (this._tooltips) {
      this._tooltips.dispose();
      this._tooltips = null;
    }

    // Stop any drag lifecycle work before destroying its DOM.
    this.endGesture();
    this._autoScrollFrame.dispose();

    this.pageScroller?.dispose();

    // Remove cell drag listeners
    if (this._dragContainer && this._dragOverHandler) {
      this._dragContainer.removeEventListener("dragenter", this._dragEnterHandler, true);
      this._dragContainer.removeEventListener("dragover", this._dragOverHandler, true);
      this._dragContainer.removeEventListener("dragleave", this._dragLeaveHandler, true);
      this._dragContainer.removeEventListener("drop", this._dropHandler, true);
    }
    this._dragContainer = null;
    this._dragEnterHandler = null;
    this._dragOverHandler = null;
    this._dragLeaveHandler = null;
    this._dropHandler = null;

    this.scrollCallbacks.clear();
    this.selectionCallbacks.clear();

    // Dispose scrollPastEnd config observer
    if (this._scrollPastEndDisposable) {
      this._scrollPastEndDisposable.dispose();
      this._scrollPastEndDisposable = null;
    }

    this._observedContainer = null;
    this._scrollGeometrySubscription?.dispose();
    this._scrollGeometrySubscription = null;
    this._frameParticipant.dispose();
    this._frames.destroy();
    // The cell views are children of this component, so they go with it — and
    // synchronously, because each one owns a TextEditor that has to be released
    // when the notebook closes rather than on some later frame.
    return etch.destroySync(this);
  }
}

module.exports = NotebookView;
