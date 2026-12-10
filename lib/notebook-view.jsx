/** @jsx etch.dom */
/**
 * NotebookView - the notebook's toolbar and its list of cells.
 */

const etch = require("@lumine-code/etch");
etch.setScheduler(lumine.views);
const { CompositeDisposable, Disposable } = require("lumine");
const CellView = require("./cell-view");
const notebookIcon = require("./notebook-icon");
const notebookKernel = require("./notebook-kernel");
const PresentationFrames = require("./presentation-frames");
const { setTimeout: scheduleFocusReset, clearTimeout: cancelFocusReset } = require("node:timers");
const { hasCellDrag, inspectCellDrag, readCellDrag } = require("./cell-drag");
const { getGrammarForLanguage, getNotebookLanguage } = require("./notebook-language");

const CELL_TYPES = [
  { value: "code", label: "Code" },
  { value: "markdown", label: "Markdown" },
  { value: "raw", label: "Raw" },
];
const DEFERRED_CELL_THRESHOLD = 80;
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
    this._autoScrollInterval = null;
    this._autoScrollSpeed = 0;
    this._mouseButtonDown = false; // Track mouse button state for selection
    this._pendingScrollY = 0;
    this._scrollAnimId = null;
    this._observedContainer = null;
    this._scrollEndInset = 0;
    this._scrollClientHeight = null;
    this._dragContainer = null;
    this._dragWindow = null;
    this.scrollCallbacks = new Set();
    this.selectionCallbacks = new Set();
    this._tooltips = new CompositeDisposable();
    this._tooltipTargets = new WeakSet();
    this.deferredCells = new Map();
    this.availableKernelActions = this.readKernelActions();

    etch.initialize(this);
    this._kernelSubscription = notebookKernel.onDidChange(this.refreshKernelActions);
    this._frames = new PresentationFrames(this.element);
    this._frameParticipant = lumine.views.addWindowParticipant(this.element, this);

    // Set up focus tracking for mode switching
    this.element.addEventListener("focusin", this.handleFocusIn.bind(this));
    this.element.addEventListener("focusout", this.handleFocusOut.bind(this));
    this.element.addEventListener("click", this.handleClick.bind(this));

    // Watch for scrollPastEnd setting changes
    this._scrollPastEndConfigOptions = this.scrollPastEndConfigOptions();
    this._scrollPastEndDisposable = lumine.config.onDidChange(
      "editor.scrollPastEnd",
      this._scrollPastEndConfigOptions,
      () => this.applyScrollPastEnd(),
    );

    // Watch for container resize to update scroll past end padding
    this._resizeObserver = new ResizeObserver(() => {
      if (lumine.config.get("editor.scrollPastEnd", this._scrollPastEndConfigOptions)) {
        this.applyScrollPastEnd();
      }
    });

    // Track mouse button state to avoid mode switch during text selection
    // Also activate pane immediately on mousedown for responsive feel
    this.element.addEventListener("mousedown", () => {
      this._mouseButtonDown = true;
      this.activatePane();
    });
    this._inputDocument = this.element.ownerDocument;
    this._inputDocument.addEventListener(
      "mouseup",
      (this._handleGlobalMouseUp = () => {
        this._mouseButtonDown = false;
      }),
    );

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
    this.finishCellDrag();
    this._mouseButtonDown = false;
  }

  didAttachToWindow() {
    this._frames.didAttachToWindow();
    const document = this.element.ownerDocument;
    if (document === this._inputDocument) return;
    this._inputDocument.removeEventListener("mouseup", this._handleGlobalMouseUp);
    this._inputDocument = document;
    document.addEventListener("mouseup", this._handleGlobalMouseUp);
    this.setupCellDragAndDrop();
    this._resizeObserver.disconnect();
    this._resizeObserver = new document.defaultView.ResizeObserver(() => this.applyScrollPastEnd());
    if (this.cellsContainer)
      this._resizeObserver.observe(this.cellsContainer, { box: "border-box" });
    this.observeCellViewport();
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
        dismissable: true,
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
    const { editor } = this.props;
    const select = this.refs.cellTypeSelect?.controller;
    if (!editor || !select) return;
    event.preventDefault();
    if (event.deltaY > 0) select.selectNext();
    else if (event.deltaY < 0) select.selectPrevious();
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
      if (!editor) return;
      editor.setActiveCell(target);
      this.requestFrame(() => {
        const view = this.getCellView(cellsArray[target]?.id);
        if (!view) return;
        view.focus();
        if (view.editor) {
          const row = toEnd ? view.editor.getLastBufferRow() : 0;
          view.editor.setCursorBufferPosition([row, toEnd ? Infinity : 0], { mode: "zone" });
        }
      });
    };

    return {
      cell,
      requestFrame: (callback) => this.requestFrame(callback),
      index,
      active: index === activeCellIndex,
      selected: this.showSelection && this.selectedCells.has(index),
      mode: this.mode,
      editor,
      notebookView: this,
      notebookLanguage,
      cellSourceRevision: cell.sourceRevision || 0,
      deferContent: cellsArray.length >= DEFERRED_CELL_THRESHOLD && index !== activeCellIndex,
      onCellSelect: (event) => this.handleCellSelect(index, event),
      onFocus: () => editor && editor.setActiveCell(index),
      onSourceChange: (source) => editor && editor.updateCellSource(index, source),
      onLanguageChange: (languageId) => editor && editor.setCellLanguage(index, languageId),
      onEnterEditMode: () => this.enterEditMode(),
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
        <div className="jupyter-notebook-cells" ref="cellsContainer" onScroll={this.handleScroll}>
          {/* Keyed by cell id, so reordering moves each cell's element — and
              with it the TextEditor inside — instead of rebuilding them. */}
          {cellsArray.map((cell, index) => (
            <CellView
              key={cell.id}
              ref={`cell-${cell.id}`}
              {...this.cellProps(cell, index, cellsArray, notebookLanguage)}
            />
          ))}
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

  observeCellViewport() {
    this.cellViewport?.disconnect();
    const container = this.cellsContainer;
    if (!container) return;
    const window = container.ownerDocument.defaultView;
    const observer = new window.IntersectionObserver(
      (entries) => {
        if (this.destroyed || this.cellViewport !== observer) return;
        for (const entry of entries) {
          if (entry.isIntersecting) this.deferredCells.get(entry.target)?.materialize();
        }
      },
      { root: container, rootMargin: "400px 0px" },
    );
    this.cellViewport = observer;
    for (const element of this.deferredCells.keys()) observer.observe(element);
  }

  deferCell(cellView) {
    this.deferredCells.set(cellView.element, cellView);
    this.cellViewport?.observe(cellView.element);
  }

  stopDeferringCell(cellView) {
    if (this.deferredCells.delete(cellView.element)) this.cellViewport?.unobserve(cellView.element);
  }

  handleScroll = () => {
    for (const callback of this.scrollCallbacks) {
      callback();
    }
  };

  // Tooltips and the container listeners attach to elements the diff keeps, so
  // each is registered once for the element it is on.
  writeAfterUpdate() {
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
      if (this._observedContainer) this._resizeObserver?.unobserve?.(this._observedContainer);
      this._scrollGeometrySubscription?.dispose();
      this._scrollEndInset = 0;
      this._scrollClientHeight = null;
      this._observedContainer = container;
      this._scrollGeometrySubscription = lumine.scrollbars.observe(container, (geometry) => {
        const heightChanged =
          this._scrollClientHeight != null && this._scrollClientHeight !== geometry.viewportHeight;
        this._scrollClientHeight = geometry.viewportHeight;
        this._scrollEndInset = geometry.scrollEndInset || 0;
        // Native gutters can change clientHeight without changing the border
        // box. A managed overlay padding probe leaves this height unchanged.
        if (heightChanged) this.applyScrollPastEnd();
      });
      this.applyScrollPastEnd();
      if (this._resizeObserver) this._resizeObserver.observe(container, { box: "border-box" });
      this.observeCellViewport();
      this.setupCellDragAndDrop();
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
    this._dragWindow?.removeEventListener("dragend", this._dragEndHandler, true);
    this._dragWindow?.removeEventListener("blur", this._dragWindowBlurHandler, true);
    this._dragContainer = container;
    this._dragWindow = container.ownerDocument.defaultView;

    const SCROLL_ZONE = 60; // pixels from edge to trigger scroll
    const MAX_SCROLL_SPEED = 15; // max pixels per frame

    this._dragEnterHandler = (event) => {
      if (!this.claimCellDragEvent(event)) return;
      this.updateCellDropIndicator(event);
    };

    this._dragOverHandler = (event) => {
      if (!this.claimCellDragEvent(event)) return;

      this.updateCellDropIndicator(event);

      const rect = this.cellsContainer.getBoundingClientRect();
      const mouseY = event.clientY;

      // Calculate distance from edges
      const distFromTop = mouseY - rect.top;
      const distFromBottom = rect.top + this.scrollViewportHeight() - mouseY;

      if (distFromTop < SCROLL_ZONE) {
        // Near top - scroll up (negative speed)
        const intensity = 1 - distFromTop / SCROLL_ZONE;
        this._autoScrollSpeed = -MAX_SCROLL_SPEED * intensity;
        this.startAutoScroll();
      } else if (distFromBottom < SCROLL_ZONE) {
        // Near bottom - scroll down (positive speed)
        const intensity = 1 - distFromBottom / SCROLL_ZONE;
        this._autoScrollSpeed = MAX_SCROLL_SPEED * intensity;
        this.startAutoScroll();
      } else {
        // Not in scroll zone
        this.stopAutoScroll();
      }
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

    this._dragEndHandler = (event) => {
      if (
        hasCellDrag(event.dataTransfer) ||
        this.draggingCellIds.size > 0 ||
        this._dropIndicatorCellId
      ) {
        this.finishCellDrag();
      }
    };
    this._dragWindowBlurHandler = () => this.finishCellDrag();

    // The container owns this embedded interaction in capture phase. That
    // keeps the accepted cursor continuous over cell editors and gaps, and
    // prevents the document's unhandled-drop fallback from seeing it.
    container.addEventListener("dragenter", this._dragEnterHandler, true);
    container.addEventListener("dragover", this._dragOverHandler, true);
    container.addEventListener("dragleave", this._dragLeaveHandler, true);
    container.addEventListener("drop", this._dropHandler, true);
    this._dragWindow.addEventListener("dragend", this._dragEndHandler, true);
    this._dragWindow.addEventListener("blur", this._dragWindowBlurHandler, true);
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
        const after = event.clientY >= rect.top + rect.height / 2;
        return this.cellDropTargetForBoundary(cellIndex + (after ? 1 : 0));
      }
    }

    const entries = cells
      .map((cell, index) => ({
        index,
        cellId: cell.id,
        element: this.getCellView(cell.id)?.element,
      }))
      .filter((entry) => entry.element && this.cellsContainer.contains(entry.element));
    if (entries.length === 0) return null;

    for (const entry of entries) {
      const rect = entry.element.getBoundingClientRect();
      if (event.clientY < rect.top) {
        return this.cellDropTargetForBoundary(entry.index);
      }
      if (event.clientY <= rect.bottom) {
        const after = event.clientY >= rect.top + rect.height / 2;
        return this.cellDropTargetForBoundary(entry.index + (after ? 1 : 0));
      }
    }
    return this.cellDropTargetForBoundary(cells.length);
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
    )
      return;
    this.clearCellDropIndicator();
    nextElement?.classList.add(nextClass);
    this._dropIndicatorCellId = target?.indicatorCellId || null;
    this._dropIndicatorPosition = target?.indicatorPosition || null;
    this._dropIndicatorElement = nextElement;
    this._dropIndicatorClass = nextClass;
  }

  clearCellDropIndicator() {
    this.getCellView(this._dropIndicatorCellId)?.element?.classList.remove(
      "drop-above",
      "drop-below",
    );
    this._dropIndicatorElement?.classList.remove("drop-above", "drop-below");
    this._dropIndicatorCellId = null;
    this._dropIndicatorPosition = null;
    this._dropIndicatorElement = null;
    this._dropIndicatorClass = null;
  }

  cancelCellDragLeave() {
    if (this._dragLeaveFrame != null) this.cancelFrame(this._dragLeaveFrame);
    this._dragLeaveFrame = null;
  }

  performCellDrop(payload, target) {
    const editor = this.props.editor;
    const notebookDocument = editor?.document;
    if (!notebookDocument || payload.sourceDocumentId !== notebookDocument.id) return false;

    const cells = notebookDocument.cells || [];
    const selectedIndices = payload.cellIds.map((cellId) =>
      cells.findIndex((candidate) => candidate.id === cellId),
    );

    // Structural edits during a drag are allowed, but a missing source or
    // target invalidates the entire operation rather than moving a subset.
    if (selectedIndices.some((index) => index < 0)) return false;
    if (target.boundaryIndex < 0 || target.boundaryIndex > cells.length) return false;
    const before = cells.map((cell) => cell.id);
    const selected = new Set(payload.cellIds);
    const draggedIds = before.filter((cellId) => selected.has(cellId));
    const remaining = before.filter((cellId) => !selected.has(cellId));
    const adjustedInsertionIndex =
      target.boundaryIndex - selectedIndices.filter((index) => index < target.boundaryIndex).length;
    const expected = [
      ...remaining.slice(0, adjustedInsertionIndex),
      ...draggedIds,
      ...remaining.slice(adjustedInsertionIndex),
    ];

    // An adjacent/self-equivalent drop is accepted without creating history.
    if (expected.every((cellId, index) => cellId === before[index])) return false;

    const previousActiveCellId = cells[editor.activeCellIndex]?.id || null;
    editor.moveCells(selectedIndices, target.boundaryIndex);

    const movedIndices = payload.cellIds
      .map((cellId) => notebookDocument.cells.findIndex((cell) => cell.id === cellId))
      .filter((index) => index >= 0)
      .sort((a, b) => a - b);
    const activeCellId = payload.cellIds.includes(previousActiveCellId)
      ? previousActiveCellId
      : payload.primaryCellId;
    editor.setActiveCell(notebookDocument.cells.findIndex((cell) => cell.id === activeCellId));

    this.replaceSelection(movedIndices);
    return true;
  }

  beginCellDrag(payload) {
    this.finishCellDrag();
    this.draggingCellId = payload.primaryCellId;
    this.draggingCellIds = new Set(payload.cellIds);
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
    this.clearCellDropIndicator();
    for (const cell of this.element.querySelectorAll(".jupyter-cell")) {
      cell.classList.remove("dragging", "drop-above", "drop-below");
    }
    this.draggingCellId = null;
    this.draggingCellIds.clear();
  }

  startAutoScroll() {
    if (this._autoScrollInterval) return;

    const window = this.element.ownerDocument.defaultView;
    this._autoScrollCancel = window.clearInterval.bind(window);
    this._autoScrollInterval = window.setInterval(() => {
      if (this.cellsContainer && this._autoScrollSpeed !== 0) {
        this.cellsContainer.scrollTop += this._autoScrollSpeed;
      }
    }, 16); // ~60fps
  }

  stopAutoScroll() {
    if (this._autoScrollInterval) {
      this._autoScrollCancel(this._autoScrollInterval);
      this._autoScrollInterval = null;
    }
    this._autoScrollSpeed = 0;
  }

  /**
   * Apply scroll past end padding based on Lumine's editor.scrollPastEnd setting
   */
  applyScrollPastEnd() {
    if (!this.cellsContainer) return;

    const scrollPastEnd = lumine.config.get(
      "editor.scrollPastEnd",
      this._scrollPastEndConfigOptions,
    );
    if (scrollPastEnd) {
      // Add padding-bottom equal to the container's height minus some minimal space
      // This allows scrolling the last cell to near the top of the viewport
      this.requestFrame(() => {
        if (this.cellsContainer) {
          const containerHeight = this.cellsContainer.clientHeight;
          // Leave at least 50px visible at the bottom
          const padding = Math.max(0, containerHeight - 50);
          this.cellsContainer.style.paddingBottom = `${padding}px`;
        }
      });
    } else {
      this.cellsContainer.style.paddingBottom = "";
    }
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

  enterEditMode() {
    this.setMode("edit");
    this.focusActiveCellEditor();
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
    const activeCellIndex = this.props.activeCellIndex;
    const cells = this.props.cells;
    if (cells && cells[activeCellIndex]) {
      const cellView = this.getCellView(cells[activeCellIndex].id);
      if (cellView) {
        // Temporarily disable mode switching from focus events
        this._skipFocusModeChange = true;
        cellView.focus();
        // Re-enable after focus events have been processed
        // Keep the focus guard through the deferred focus-out check.
        cancelFocusReset(this._focusResetTimer);
        this._focusResetTimer = scheduleFocusReset(() => {
          this._focusResetTimer = null;
          this._skipFocusModeChange = false;
        }, 50);
      }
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

  handleFocusOut() {
    // Check if focus is leaving the notebook entirely
    this.requestFrame(() => {
      // Guard against destroyed view
      if (this.destroyed || !this.element) return;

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
    for (const id of next) this.getCellView(id)?.element?.classList.add("selected");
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
    this.revealScrollbars();
    editor.scrollToCursorPosition(options);
  }

  scrollToEditorRange(index, editor, { screenRange, options }) {
    if (!this.cellsContainer) return;
    const cells = this.props.cells;
    if (!cells || !cells[index]) return;
    const cellView = this.getCellView(cells[index].id);
    if (!cellView || !cellView.editorElement) return;

    const lineHeight = editor.getLineHeightInPixels();
    if (!lineHeight) return;
    this.revealScrollbars();

    const editorRect = cellView.editorElement.getBoundingClientRect();
    const containerRect = this.cellsContainer.getBoundingClientRect();

    // Mirror Lumine's getVerticalAutoscrollMargin() logic
    const containerHeight = this.scrollViewportHeight();
    const maxMarginLines = Math.floor((containerHeight / lineHeight - 1) / 2);
    const margin = Math.max(0, Math.min(editor.verticalScrollMargin, maxMarginLines)) * lineHeight;

    const rangeTop =
      editorRect.top +
      cellView.editorElement.pixelPositionForScreenPosition(screenRange.start).top -
      containerRect.top;
    const rangeBottom =
      editorRect.top +
      cellView.editorElement.pixelPositionForScreenPosition(screenRange.end).top +
      lineHeight -
      containerRect.top;
    const [afterLeavingTop, afterLeavingBottom] = options.mode;
    const travel = containerHeight - 2 * margin - (rangeBottom - rangeTop);
    const topOffset = margin + travel * (afterLeavingTop / 100);
    const bottomOffset = margin + travel * (afterLeavingBottom / 100);

    let offset = null;
    if (travel < 0) {
      offset = options.reversed !== false ? topOffset : bottomOffset;
    } else if (rangeTop < Math.min(topOffset, bottomOffset)) {
      offset = topOffset;
    } else if (rangeTop > Math.max(topOffset, bottomOffset)) {
      offset = bottomOffset;
    }

    if (offset !== null) {
      this.cellsContainer.scrollTo({
        top: this.cellsContainer.scrollTop + rangeTop - offset,
        behavior: "instant",
      });
    }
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
      container.scrollTo({ top: newScrollTop, behavior: "smooth" });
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
    if (this.cellsContainer) lumine.scrollbars.reveal(this.cellsContainer);
  }

  scrollUp() {
    if (!this.cellsContainer) return;
    this.revealScrollbars();
    const scrollPos = lumine.config.get("jupyter-view.notebook.scrollPos") ?? 1;
    this._smoothScrollBy(-this.scrollViewportHeight() * scrollPos);
  }

  scrollDown() {
    if (!this.cellsContainer) return;
    this.revealScrollbars();
    const scrollPos = lumine.config.get("jupyter-view.notebook.scrollPos") ?? 1;
    this._smoothScrollBy(+this.scrollViewportHeight() * scrollPos);
  }

  _smoothScrollBy(deltaY) {
    const scrollDiv = lumine.config.get("jupyter-view.notebook.scrollDiv") ?? 20;
    this._pendingScrollY = deltaY + (scrollDiv - 1) * Math.sign(deltaY);
    if (this._scrollAnimId) return;
    const animate = () => {
      const container = this.cellsContainer;
      if (!container || this._pendingScrollY === 0) {
        this._scrollAnimId = null;
        return;
      }
      const div = lumine.config.get("jupyter-view.notebook.scrollDiv") ?? 20;
      const step = Math.trunc(this._pendingScrollY / div);
      if (step !== 0) {
        container.scrollTop += step;
        this._pendingScrollY -= step;
      } else {
        container.scrollTop += this._pendingScrollY;
        this._pendingScrollY = 0;
      }
      this._scrollAnimId = this._pendingScrollY !== 0 ? this.requestFrame(animate) : null;
    };
    this._scrollAnimId = this.requestFrame(animate);
  }

  destroy() {
    this.destroyed = true;
    this._kernelSubscription.dispose();
    this.kernelActionContext = null;
    this.cellViewport?.disconnect();
    this.cellViewport = null;
    this.deferredCells.clear();
    cancelFocusReset(this._focusResetTimer);
    if (this._tooltips) {
      this._tooltips.dispose();
      this._tooltips = null;
    }

    // Stop any drag lifecycle work before destroying its DOM.
    this.finishCellDrag();

    if (this._scrollAnimId) {
      this.cancelFrame(this._scrollAnimId);
      this._scrollAnimId = null;
    }

    // Remove global mouse up listener
    if (this._handleGlobalMouseUp) {
      this._inputDocument.removeEventListener("mouseup", this._handleGlobalMouseUp);
      this._handleGlobalMouseUp = null;
    }

    // Remove cell drag listeners
    if (this._dragContainer && this._dragOverHandler) {
      this._dragContainer.removeEventListener("dragenter", this._dragEnterHandler, true);
      this._dragContainer.removeEventListener("dragover", this._dragOverHandler, true);
      this._dragContainer.removeEventListener("dragleave", this._dragLeaveHandler, true);
      this._dragContainer.removeEventListener("drop", this._dropHandler, true);
    }
    this._dragWindow?.removeEventListener("dragend", this._dragEndHandler, true);
    this._dragWindow?.removeEventListener("blur", this._dragWindowBlurHandler, true);
    this._dragContainer = null;
    this._dragWindow = null;
    this._dragEnterHandler = null;
    this._dragOverHandler = null;
    this._dragLeaveHandler = null;
    this._dropHandler = null;
    this._dragEndHandler = null;
    this._dragWindowBlurHandler = null;

    this.scrollCallbacks.clear();
    this.selectionCallbacks.clear();

    // Dispose scrollPastEnd config observer
    if (this._scrollPastEndDisposable) {
      this._scrollPastEndDisposable.dispose();
      this._scrollPastEndDisposable = null;
    }

    // Disconnect resize observer
    if (this._resizeObserver) {
      this._resizeObserver.disconnect();
      this._resizeObserver = null;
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
