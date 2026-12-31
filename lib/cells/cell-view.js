/**
 * CellView - one notebook cell: its gutter, its input and its outputs.
 */

const etch = require("@lumine-code/etch");
const { dom } = etch;
const { CompositeDisposable } = require("lumine");
const OutputView = require("../output/output-view");
const Anser = require("anser");
const notebookIcon = require("../presentation/notebook-icon");
const { MAX_RICH_SOURCE_UNITS } = require("../presentation/markdown");
const NotebookText = require("../presentation/notebook-text");
const {
  getGrammarScopesForLanguage,
  languageIdForGrammar,
  normalizeLanguage,
} = require("../document/notebook-language");
const { CellMagicPrefix, languageForMagic } = require("./cell-magic");
const { writeCellDrag } = require("./cell-drag");
const cellSource = require("./cell-source");

// The cell's own language id, when a grammar was picked for it explicitly.
// Read straight off the metadata so plain cell snapshots work too.
function cellLanguageOf(cell) {
  return cell?.metadata?.vscode?.languageId || null;
}

function resolveGrammar(targetScopes) {
  for (const scope of targetScopes || []) {
    const grammar = lumine.grammars.grammarForScopeName(scope);
    if (grammar) return grammar;
  }
  return null;
}

// Output types worth showing; the rest (status, execute_input) are protocol
// bookkeeping.
const DISPLAYABLE_OUTPUTS = new Set(["stream", "execute_result", "display_data", "error"]);

/**
 * Hosts the cell's TextEditor element.
 *
 * A TextEditor element is not ours to rebuild — it carries the buffer, the
 * cursor and the selection — so it is attached once here and this component
 * never renders anything into itself again. Etch then moves the whole host when
 * cells are reordered, rather than recreating the editor inside it.
 */
class EditorHost {
  constructor(props) {
    this.props = props;
    etch.initialize(this);
    this.attach();
  }

  attach() {
    const element = this.props.editorElement;
    if (element && element.parentNode !== this.element) {
      this.element.appendChild(element);
    }
  }

  render() {
    const max = lumine.config.get("jupyter-view.input.maxHeight");
    const bounded = this.props.editorElement?.getModel?.().getAutoHeight() === false;
    const style = bounded
      ? { height: `${max > 0 ? max : 400}px`, overflow: "hidden" }
      : max > 0
        ? { maxHeight: `${max}px`, overflowY: "auto" }
        : {};
    return dom("div", {
      className: "cell-editor-container",
      style: style,
      attributes: { "data-scroll-wheel": !bounded && max > 0 ? "" : undefined },
    });
  }

  update(props) {
    this.props = props;
    // Attach now rather than after the update: the host's own markup does not
    // depend on the editor, and a caller that renders synchronously must see
    // the editor in the tree without waiting for a frame.
    this.attach();
    return etch.update(this);
  }

  destroy() {
    // The editor outlives this host: the cell owns it and decides when it goes.
    const element = this.props.editorElement;
    if (element && element.parentNode === this.element) {
      element.remove();
    }
    return etch.destroy(this);
  }
}

class CellView {
  // The initial render already reads both limits. Observe changes once per
  // notebook so unrelated config changes do not visit every offscreen cell.
  static observeHeightChanges(refresh) {
    return new CompositeDisposable(
      lumine.config.onDidChange("jupyter-view.input.maxHeight", refresh),
      lumine.config.onDidChange("jupyter-view.output.maxHeight", refresh),
    );
  }

  constructor(props) {
    this.props = props;
    this.contentDeferred = Boolean(props.deferContent);
    this.previewVisible = false;
    this.editorElement = null;
    this.editor = null;
    this._lastKnownSource = cellSource.forCell(props.cell);
    this._lastKnownType = props.cell ? props.cell.type : "code"; // Track cell type for change detection
    this._lastKnownRendered = !this.showsEditor;
    this._lastKnownLanguage = this.grammarLanguage();
    this._editorIsDirty = false; // Track if editor has unsaved changes
    this._updatingFromExternal = false; // Guard against feedback loops when syncing from other editors
    this._localChangeSourceRevision = null;

    etch.initialize(this);
    if (this.contentDeferred) {
      props.notebookView.cellViewport.watch(this);
    } else {
      this.setupEditor();
      // The editor is built after the first render, so the host has to be told
      // about it once it exists.
      etch.updateSync(this);
    }

    if (!props.notebookView)
      this._heightSubscription = CellView.observeHeightChanges(() => etch.update(this));
  }

  isMarkdownRendered(cell, active, mode) {
    if (!cell || cell.type !== "markdown") return false;
    if (cellSource.forCell(cell).length > MAX_RICH_SOURCE_UNITS) return false;
    return !active || mode !== "edit";
  }

  get showsEditor() {
    return !this.isMarkdownRendered(this.props.cell, this.props.active, this.props.mode);
  }

  getCellClasses() {
    const { cell, active, notebookView, index } = this.props;
    // Selection changes update the class directly. A later viewport or
    // status render must consult the live selection, including its visibility.
    const selected = notebookView?.selectedCells
      ? notebookView.showSelection && notebookView.selectedCells.has(index)
      : this.props.selected;
    const dragging = notebookView?.isCellDragging?.(cell.id) || false;
    const dropPosition = notebookView?.getCellDropPosition?.(cell.id) || null;
    return [
      "jupyter-cell",
      `jupyter-cell-${cell.type}`,
      active ? "active" : "",
      selected ? "selected" : "",
      cell.status === "running" ? "running" : "",
      dragging ? "dragging" : "",
      dropPosition === "above" ? "drop-above" : "",
      dropPosition === "below" ? "drop-below" : "",
    ]
      .filter(Boolean)
      .join(" ");
  }

  getExecutionCountText() {
    const { cell } = this.props;
    if (cell.status === "running") return "[*]";
    if (cell.executionCount) return `[${cell.executionCount}]`;
    return "";
  }

  displayableOutputs() {
    const { cell } = this.props;
    if (cell.type !== "code" || cell.outputVisible === false) return [];
    return (cell.outputs || []).filter((output) => DISPLAYABLE_OUTPUTS.has(output.output_type));
  }

  // A click anywhere in the rendered markdown puts the cell into edit mode,
  // unless it landed on something interactive.
  handleMarkdownClick = (event) => {
    if (event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.target.closest("a, button, input, select, textarea, label")) return;

    event.stopPropagation();
    if (this.props.onCellSelect) this.props.onCellSelect(event);
    if (this.props.onFocus) this.props.onFocus();
    if (this.props.onEnterEditMode) this.props.onEnterEditMode();
  };

  handleClick = (event) => {
    if (event.button === 1) return;
    // A click can arrive during a wheel gesture, before the next observer delivery.
    if (
      this.contentDeferred &&
      event.target.closest(".cell-source-preview") &&
      !event.shiftKey &&
      !event.ctrlKey &&
      !event.metaKey
    ) {
      event.stopPropagation();
      this.materialize();
      this.props.onFocus?.();
      this.props.onEnterEditMode?.();
      return;
    }
    // Clicks inside the editor mean editing, not selecting.
    if (event.target.closest("lumine-text-editor")) return;
    if (this.props.onCellSelect) this.props.onCellSelect(event);
  };

  runCell = (event) => {
    event.stopPropagation();
    const { editor, index } = this.props;
    if (!editor) return;
    editor.setActiveCell(index);
    lumine.commands.dispatch(editor.view?.element || this.element, "jupyter-view:run-cell");
  };

  clearOutput = (event) => {
    event.stopPropagation();
    if (this.props.editor) this.props.editor.clearOutputAt(this.props.index);
  };

  deleteCell = (event) => {
    event.stopPropagation();
    if (this.props.editor) this.props.editor.deleteCellAt(this.props.index);
  };

  renderGutter() {
    const { cell, index } = this.props;
    const isCode = cell.type === "code";
    const running = cell.status === "running";
    const count = isCode && this.getExecutionCountText();
    const duration = isCode && this.getRunTimeText(cell);
    const number = dom("div", { className: "cell-number" }, String(index + 1));
    const numberOnly = this.contentDeferred && isCode && !count && !duration;

    return dom(
      "div",
      {
        className: running ? "cell-gutter running" : "cell-gutter",
        attributes: running && this.contentDeferred ? { "data-deferred-execution": "" } : undefined,
        draggable: true,
        onDragStart: this.handleDragStart,
        onDragEnd: this.handleDragEnd,
      },
      numberOnly
        ? number
        : dom(
            "div",
            { className: "cell-prompt" },
            isCode ? dom("span", { className: "execution-count" }, count) : null,
            number,
          ),
      // The execution count already identifies code cells.
      isCode
        ? null
        : dom("div", { className: "cell-type-indicator" }, cell.type === "markdown" ? "md" : "raw"),
      // Only show the duration of the last completed run.
      isCode && !numberOnly ? dom("div", { className: "cell-timer" }, duration) : null,
    );
  }

  renderInput() {
    const { cell } = this.props;
    const style = cell.inputVisible === false ? { display: "none" } : {};

    return dom(
      "div",
      { className: "cell-input", style: style },
      this.showsEditor
        ? this.contentDeferred
          ? dom(
              "div",
              { className: "cell-source-preview", style: this.previewSize() },
              this.previewSource(),
            )
          : dom(EditorHost, { ref: "editorHost", editorElement: this.editorElement })
        : dom(NotebookText, {
            className: "markdown-rendered",
            format: "markdown",
            source: cellSource.forCell(cell),
            deferred: this.contentDeferred || cell.inputVisible === false,
            onClick: this.handleMarkdownClick,
          }),
    );
  }

  // A fast scan can cross an entire cell in one frame. Show a bounded
  // excerpt until the actual editor is ready without flattening large sources.
  previewSnapshot() {
    return this._editorIsDirty && this.editor
      ? this.editor.getBuffer().getTextSnapshot()
      : cellSource.forCell(this.props.cell);
  }

  previewSource() {
    const source = this.previewSnapshot();
    return source.length <= 2048
      ? source.toString()
      : source.subtext(0, 2048).toString().toWellFormed();
  }

  previewOutput() {
    const output = this.props.cell.outputs[0];
    const text = output?.output_type === "stream" ? output.text : output?.data?.["text/plain"];
    let preview = "";
    for (const part of Array.isArray(text) ? text.slice(0, 64) : [text]) {
      if (typeof part !== "string") continue;
      preview += part.slice(0, 1024 - preview.length);
      if (preview.length === 1024) break;
    }
    return Anser.ansiToText(preview.toWellFormed());
  }

  renderOutputPreview(count, maxHeight) {
    // Let short streams use the same line boxes and wrapping as the real
    // output. Rich or multiple outputs still need a bounded estimate.
    const preview = this.previewOutput();
    if (count === 1 && this.props.cell.outputs[0]?.output_type === "stream" && preview) {
      return dom(
        "div",
        { className: "cell-output-container" },
        dom(
          "div",
          { className: "cell-output-preview", style: { maxHeight: (maxHeight || 1000) + "px" } },
          dom("pre", { className: "output-stream" }, preview),
        ),
      );
    }
    return dom(
      "div",
      {
        className: "cell-output-container cell-output-preview",
        style: { height: Math.min(maxHeight || 1000, count * 64) + "px" },
      },
      preview,
    );
  }

  previewSize() {
    const source = this.previewSnapshot();
    const max = lumine.config.get("jupyter-view.input.maxHeight");
    if (source.length >= 32 * 1024 * 1024 || source.lineCount >= 300000)
      return { height: (max || 400) + "px" };

    // Keep the length expression stable. An incremental inline height
    // change in Chromium can resolve lh against the parent's gutter font.
    const natural = "max(1.5em, var(--jupyter-preview-lines) * 1lh)";
    return {
      "--jupyter-preview-lines": source.lineCount,
      height: max > 0 ? max + "px" : natural,
      maxHeight: max > 0 ? natural : "",
    };
  }

  renderActions() {
    const isCode = this.props.cell.type === "code";
    return dom(
      "div",
      { className: "cell-actions" },
      isCode
        ? dom(
            "button",
            {
              type: "button",
              className: "btn btn-xs jupyter-action-button native-key-bindings",
              attributes: { "aria-label": "Run Cell" },
              ref: "runButton",
              onClick: this.runCell,
            },
            notebookIcon("run"),
          )
        : null,
      isCode
        ? dom(
            "button",
            {
              type: "button",
              className: "btn btn-xs jupyter-action-button native-key-bindings",
              attributes: { "aria-label": "Clear Output" },
              ref: "clearButton",
              onClick: this.clearOutput,
            },
            notebookIcon("clear"),
          )
        : null,
      dom(
        "button",
        {
          type: "button",
          className: "btn btn-xs jupyter-action-button native-key-bindings",
          attributes: { "aria-label": "Delete Cell" },
          ref: "deleteButton",
          onClick: this.deleteCell,
        },
        notebookIcon("delete"),
      ),
    );
  }

  get plainInput() {
    const { cell } = this.props;
    return (
      this.contentDeferred &&
      cell.type === "code" &&
      cell.inputVisible !== false &&
      !cell.outputIncomplete &&
      (cell.outputVisible === false || !cell.outputs?.length)
    );
  }

  get canDeferPreview() {
    return (
      this.props.deferPreview &&
      !this.editor &&
      this.plainInput &&
      !this.getExecutionCountText() &&
      !this.getRunTimeText(this.props.cell)
    );
  }

  render() {
    const cell = this.props.cell;
    const attributes = { "data-cell-id": cell.id };
    if (this.props.layoutSlot) attributes.slot = this.props.layoutSlot;
    // Only height placeholders can skip scrollbar discovery. Rendered
    // Markdown can already scroll. Omitting the attribute on materialization
    // makes the manager scan the new editor and output subtree.
    if (this.contentDeferred && this.showsEditor && !cell.outputIncomplete)
      attributes["data-scrollbar"] = "none";
    const outputs = this.contentDeferred ? [] : this.displayableOutputs();
    const outputMaxHeight = lumine.config.get("jupyter-view.output.maxHeight");
    const deferredOutputCount =
      this.contentDeferred && cell.type === "code" && cell.outputVisible !== false
        ? cell.outputs?.length || 0
        : 0;

    // An unmaterialized input with no visible output needs only one box.
    // Keep the content height independent of the cell's themed padding.
    const compact = !this.previewVisible && this.canDeferPreview;
    if (compact) attributes["data-deferred-preview"] = "";

    return dom(
      "div",
      {
        className: this.getCellClasses(),
        attributes: attributes,
        onClick: this.handleClick,
        style:
          this.contentDeferred && this.deferredHeight
            ? { height: this.deferredHeight + "px", boxSizing: "border-box", overflow: "clip" }
            : {},
      },
      compact ? null : this.renderGutter(),
      this.plainInput
        ? dom(
            "div",
            {
              key: "estimate",
              className: "cell-content cell-input cell-source-preview",
              style: { ...this.previewSize(), boxSizing: "content-box" },
            },
            compact ? null : this.previewSource(),
          )
        : dom(
            "div",
            { className: "cell-content" },
            this.renderInput(),
            this.props.cell.outputIncomplete
              ? dom(
                  "div",
                  { className: "text-warning padded" },
                  "Output is incomplete. ",
                  this.props.cell.outputIncomplete,
                )
              : null,
            outputs.length > 0
              ? dom(
                  "div",
                  { className: "cell-output-container" },
                  dom(OutputView, {
                    ref: "outputView",
                    outputs: outputs,
                    editor: this.props.editor,
                    maxHeight: outputMaxHeight,
                  }),
                )
              : null,
            deferredOutputCount
              ? this.renderOutputPreview(deferredOutputCount, outputMaxHeight)
              : null,
          ),
      this.contentDeferred ? null : this.renderActions(),
    );
  }

  // Tooltips attach to elements the diff keeps across updates, so each one is
  // registered once for the element it is on.
  readAfterUpdate() {
    if (this.contentDeferred) return;
    if (this.restoreOffsets) {
      const { input, output } = this.restoreOffsets;
      this.restoreOffsets = null;
      if (input) this.editorContainer?.scrollTo({ ...input, behavior: "instant" });
      if (output)
        this.element
          .querySelector(".jupyter-outputs")
          ?.scrollTo({ ...output, behavior: "instant" });
    }
    this._tooltips ??= new CompositeDisposable();
    this._tooltipTargets ??= new WeakSet();
    this.addTooltip(this.refs.runButton, {
      title: "Run Cell",
      keyBindingCommand: "jupyter-view:run-cell",
    });
    this.addTooltip(this.refs.clearButton, {
      title: "Clear Output",
      keyBindingCommand: "jupyter-view:clear-output",
    });
    this.addTooltip(this.refs.deleteButton, {
      title: "Delete Cell",
      keyBindingCommand: "jupyter-view:delete-cell",
    });
  }

  addTooltip(element, options) {
    if (!element || this._tooltipTargets.has(element)) return;
    this._tooltipTargets.add(element);
    this._tooltips.add(lumine.tooltips.add(element, options));
  }

  get outputView() {
    return this.refs.outputView || null;
  }

  get editorContainer() {
    return this.refs.editorHost ? this.refs.editorHost.element : null;
  }

  setPreviewVisible(visible) {
    if (this.previewVisible === visible) return;
    this.previewVisible = visible;
    if (this.canDeferPreview) etch.updateSync(this);
  }

  allowContent() {
    if (!this.contentDeferred) return false;
    this.restoreOffsets = this.scrollOffsets;
    this.contentDeferred = false;
    this.deferredHeight = null;
    return true;
  }

  defer(height) {
    const { cell, active, deferContent, notebookView } = this.props;
    if (
      active ||
      !deferContent ||
      this.contentDeferred ||
      notebookView.isCellDragging(cell.id) ||
      this.element.contains(this.element.ownerDocument.activeElement) ||
      this.element.querySelector("[data-context-menu-hover], iframe")
    )
      return;

    // Retain buffers with local history, cursor state or an explicit consumer.
    // Read-only visits can release the whole fragment, including its services.
    if (this.editor && !this.retainEditor && !this._editorIsDirty) {
      const cursor = this.editor.getCursorBufferPosition();
      if (
        cursor.isEqual(this.initialCursor) &&
        !this.editor.hasMultipleCursors() &&
        this.editor.getLastSelection().isEmpty()
      )
        this.destroyEditor();
    }
    this._tooltips?.dispose();
    this._tooltips = null;
    this._tooltipTargets = null;
    this.contentDeferred = true;
    this.deferredHeight = height;
    etch.updateSync(this);
  }

  materialize({ fromViewport = false } = {}) {
    if (!this.allowContent()) return;
    if (!fromViewport) this.props.notebookView.cellViewport.recheck(this);
    this.setupEditor();
    etch.updateSync(this);
  }

  setupEditor() {
    const { cell, active, mode } = this.props;

    // Don't set up editor for rendered markdown
    if (this.contentDeferred || this.isMarkdownRendered(cell, active, mode)) {
      return;
    }

    // Already built; the host re-attaches it after each render.
    if (this.editor && this.editorElement) return;

    // Create a text editor
    const source = cellSource.forCell(cell);
    this.editor = lumine.workspace.buildTextEditor({
      mini: false,
      lineNumberGutterVisible: true,
      autoHeight: source.length < 32 * 1024 * 1024 && source.lineCount < 300000,
    });

    this.editor
      .getBuffer()
      .setTextInRange(this.editor.getBuffer().getRange(), source, { normalizeLineEndings: false });
    this.updateEditorSizing();

    this._magicPrefix = new CellMagicPrefix(this.editor.getBuffer());
    this.updateRootRangesPolicy();
    this._lastKnownLanguage = this.grammarLanguage();

    // Apply syntax highlighting grammar
    this.applyGrammar();
    this.refreshCellMagic();

    // Get the editor element
    this.initialCursor = this.editor.getCursorBufferPosition();
    this.editorElement = lumine.views.getView(this.editor);
    this.editorElement.classList.add("jupyter-cell-editor");
    this.updateEditorSizing();

    // Register with Lumine's global text editor registry so cross-surface
    // features and lumine.textEditors.observe() see this editor. The
    // "fragment" role marks it as a piece of the notebook, so autocomplete
    // shares words across cells and open documents.
    this.editorRegistryDisposable = lumine.textEditors.add(this.editor, { role: "fragment" });

    // Markdown prose is checked in its decoded editor buffer. Code and raw
    // cells only render diagnostics from the notebook's source and servers.
    this.linterRegistration = require("../integrations/linter-editors").addLinterEditor(
      this.editor,
      {
        lint: cell.type === "markdown",
      },
    );

    // Cell editors aren't workspace pane items, so autocomplete has to be
    // asked to watch them explicitly.
    this.autocompleteWatchDisposable =
      require("../integrations/autocomplete-watch").watchCellEditor(this.editor);

    // A grammar assigned from outside — the grammar selector — becomes the
    // cell's own language; applyGrammar's assignments are guarded off.
    this.editorGrammarSubscription = this.editor.onDidChangeGrammar(() => {
      if (this._applyingGrammar) return;
      this.handleGrammarAssignment();
    });

    // The notebook owns the scroll container. Follow explicit editor requests,
    // so selection restoration and setters with autoscroll:false stay still.
    this.editorCursorSubscription = this.editor.onDidRequestAutoscroll((request) => {
      const { notebookView, index } = this.props;
      if (notebookView) {
        notebookView.scrollToEditorRange(index, this.editor, request);
      }
    });

    // Listen for changes - track dirty state to avoid race conditions
    this.editorChangeSubscription = this.editor.getBuffer().onDidChangeText(() => {
      this.refreshCellMagic();
      this.updateEditorSizing();
      this._editorIsDirty = true;
      if (!this._updatingFromExternal && this._localChangeSourceRevision === null) {
        this._localChangeSourceRevision = this.props.cellSourceRevision || 0;
      }
      if (!this._updatingFromExternal) {
        this.retainEditor = true;
        this.setPendingSourceChange(
          !cellSource.equal(
            this.editor.getBuffer().getTextSnapshot(),
            cellSource.forCell(this.props.cell),
          ),
        );
      }
    });

    this.editorSubscription = this.editor.onDidStopChanging(() => {
      // Don't trigger source change if we're updating from external source
      if (this._updatingFromExternal) {
        this._updatingFromExternal = false;
        this._editorIsDirty = false;
        this._localChangeSourceRevision = null;
        this.setPendingSourceChange(false);
        return;
      }
      const source = this.editor.getBuffer().getTextSnapshot();
      const modelSource = cellSource.forCell(this.props.cell);
      const currentSourceRevision = this.props.cellSourceRevision || 0;
      const localChangeSourceRevision = this._localChangeSourceRevision;
      this._localChangeSourceRevision = null;

      if (
        localChangeSourceRevision !== null &&
        localChangeSourceRevision !== currentSourceRevision &&
        !cellSource.equal(source, modelSource)
      ) {
        this.applyExternalSource(modelSource);
        return;
      }
      // Only trigger source change if the source actually changed from last known
      const sourceChanged = !cellSource.equal(source, this._lastKnownSource);
      this._lastKnownSource = source;
      this._editorIsDirty = false;
      if (sourceChanged && this.props.onSourceChange) {
        this.props.onSourceChange(source);
      }
      this.setPendingSourceChange(false);
    });

    // Handle click on editor to enter edit mode and focus
    this.editorElement.addEventListener("mousedown", (event) => {
      if (event.button === 1) return;
      if (this.props.onFocus) this.props.onFocus();
      // The hit-tested position owns this press. Revealing the previous
      // cursor here could scroll the pressed text away during selection.
      this.props.onEnterEditMode?.({ reveal: false });
    });

    // Handle cursor movement for cell navigation
    this.setupCellNavigation();

    // Editors are created and destroyed as cells change type or markdown flips
    // between rendered and editable; consumers following the notebook's cell
    // editors — the language-server bridge — hear about it here.
    this.props.editor?.notifyCellEditorChange?.(cell.id, this.editor);
  }

  /**
   * Set up keyboard navigation between cells when cursor is at first/last row
   */
  setupCellNavigation() {
    if (!this.editorElement) return;

    this.editorElement.addEventListener("keydown", (e) => {
      // Only handle arrow keys
      if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;

      // Don't interfere with selection or modified keys
      if (e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return;

      const cursor = this.editor.getCursorBufferPosition();
      const lastRow = this.editor.getLastBufferRow();

      if (e.key === "ArrowUp" && cursor.row === 0) {
        // Cursor is on first row and trying to move up
        if (this.props.onNavigateToPreviousCell) {
          e.preventDefault();
          e.stopPropagation();
          this.props.onNavigateToPreviousCell();
        }
      } else if (e.key === "ArrowDown" && cursor.row === lastRow) {
        // Cursor is on last row and trying to move down
        if (this.props.onNavigateToNextCell) {
          e.preventDefault();
          e.stopPropagation();
          this.props.onNavigateToNextCell();
        }
      }
    });
  }

  handleDragStart(event) {
    const { cell, notebookView, editor } = this.props;
    const notebookDocument = editor?.document;
    const cells = notebookDocument?.cells || [];
    const cellIndex = notebookDocument?.getCellIndexById(cell.id) ?? -1;

    if (!notebookDocument?.id || cellIndex < 0) {
      event.preventDefault();
      return;
    }

    // Get selected cells from notebook view, or just use this cell's index
    let selectedIndices = [cellIndex];
    if (notebookView) {
      const selected = notebookView
        .getSelectedCells()
        .filter((selectedIndex) => selectedIndex >= 0 && selectedIndex < cells.length);
      if (selected.length > 0 && selected.includes(cellIndex)) {
        // Current cell is in selection, drag all selected cells
        selectedIndices = selected;
      } else {
        // Current cell is not in selection - replace selection with just this cell
        notebookView.replaceSelection([cellIndex]);
        editor.setActiveCell(cellIndex);
        selectedIndices = [cellIndex];
      }
    }
    const cellIds = selectedIndices.map((selectedIndex) => cells[selectedIndex].id);

    event.dataTransfer.effectAllowed = "move";
    const payload = writeCellDrag(event.dataTransfer, {
      sourceDocumentId: notebookDocument.id,
      primaryCellId: cell.id,
      cellIds,
    });

    if (notebookView) {
      notebookView.beginCellDrag(payload);
    } else {
      this.element.classList.add("dragging");
    }
  }

  handleDragEnd() {
    if (this.props.notebookView) {
      this.props.notebookView.finishCellDrag();
    } else {
      this.element.classList.remove("dragging", "drop-above", "drop-below");
    }
  }

  // The tracked value deciding when the grammar must be re-applied: the cell's
  // own language when one was picked, the notebook's otherwise.
  grammarLanguage() {
    const pickedLanguage = cellLanguageOf(this.props.cell);
    if (pickedLanguage) return pickedLanguage;
    if (this.isSyntaxDisabled()) return lumine.grammars.nullGrammar.scopeName;
    const magic = this.cellMagic();
    return (magic ? languageForMagic(magic.name) : this.props.notebookLanguage) || null;
  }

  isSyntaxDisabled() {
    const scope = lumine.grammars.nullGrammar.scopeName;
    const assigned = this.editor
      ? lumine.grammars.getAssignedLanguageId(this.editor.getBuffer())
      : undefined;
    return assigned === scope || (assigned == null && cellLanguageOf(this.props.cell) === scope);
  }

  cellMagic() {
    if (
      this.isSyntaxDisabled() ||
      this.props.cell?.type !== "code" ||
      normalizeLanguage(this.props.notebookLanguage || "python") !== "python"
    )
      return null;
    return this._magicPrefix?.get() || null;
  }

  refreshCellMagic({ updateGrammar = true } = {}) {
    if (!this.editor) return;
    this.updateRootRangesPolicy();
    const magic = this.cellMagic();
    const marker = magic ? this._magicPrefix.marker : null;
    if (marker !== this._magicDecorationMarker) {
      this._magicDecoration?.destroy();
      this._magicDecorationMarker = marker;
      this._magicDecoration = marker
        ? this.editor.decorateMarker(marker, {
            type: "line",
            class: "jupyter-cell-magic",
            onlyHead: true,
          })
        : null;
    }
    const language = this.grammarLanguage();
    if (updateGrammar && language !== this._lastKnownLanguage) {
      this._lastKnownLanguage = language;
      this.applyGrammar();
    }
  }

  // The scopes the cell's type and the notebook's language imply, ignoring any
  // grammar picked for the cell itself. Raw cells imply none.
  defaultGrammarTargets() {
    const { cell } = this.props;
    if (cell.type === "markdown") {
      return ["source.gfm", "text.md", "text.md.basic"];
    }
    if (cell.type === "code") {
      const magic = this.cellMagic();
      return getGrammarScopesForLanguage(
        magic ? languageForMagic(magic.name) : this.props.notebookLanguage || "python",
      );
    }
    return null;
  }

  updateRootRangesPolicy() {
    if (!this.editor) return;
    const enabled =
      !this.isSyntaxDisabled() &&
      this.props.cell?.type === "code" &&
      normalizeLanguage(this.props.notebookLanguage || "python") === "python";
    if (enabled === this._rootRangesEnabled && (!enabled || this.rootRangesDisposable)) return;
    const previous = this.rootRangesDisposable;
    this._rootRangesEnabled = enabled;
    this.rootRangesDisposable = enabled
      ? lumine.grammars.setRootLanguageRanges(this.editor.getBuffer(), {
          module: require.resolve("./cell-magic"),
          method: "rootRanges",
          params: { enabled },
        })
      : null;
    previous?.dispose();
  }

  applyGrammar() {
    if (!this.editor) return;
    this.updateRootRangesPolicy();

    // A grammar picked for this cell outranks what its type implies.
    const cellLanguage = cellLanguageOf(this.props.cell);
    const targetScopes = cellLanguage
      ? getGrammarScopesForLanguage(cellLanguage)
      : this.defaultGrammarTargets();
    const requestedGrammar = resolveGrammar(targetScopes);
    const grammar = requestedGrammar || resolveGrammar(["text.plain"]);

    if (grammar) {
      if (requestedGrammar || !targetScopes?.length) {
        this._grammarRetrySubscription?.dispose();
        this._grammarRetrySubscription = null;
        clearTimeout(this._grammarRetryTimer);
        this._grammarRetryScheduled = false;
      }
      // Register the scope as a language override instead of installing the
      // currently available grammar object directly, so the registry can
      // replace it when language packages finish loading during restoration.
      this._applyingGrammar = true;
      try {
        lumine.grammars.assignLanguageMode(this.editor.getBuffer(), grammar.scopeName);
      } finally {
        this._applyingGrammar = false;
      }
    } else {
      // An unavailable notebook language, and raw cells, are valid. Clear a
      // grammar left by the previous kernel or cell type while waiting for a
      // matching package; syntax never decides whether the kernel can run.
      this._applyingGrammar = true;
      try {
        lumine.grammars.assignLanguageMode(this.editor.getBuffer(), null);
      } finally {
        this._applyingGrammar = false;
      }
    }

    if (!requestedGrammar && targetScopes?.length && !this._grammarRetryScheduled) {
      // Grammar not found - might not be loaded yet during restore
      // Schedule a retry after grammars are loaded
      this._grammarRetryScheduled = true;
      this._grammarRetrySubscription = lumine.grammars.onDidAddGrammar(() => {
        this._grammarRetrySubscription?.dispose();
        this._grammarRetrySubscription = null;
        clearTimeout(this._grammarRetryTimer);
        this._grammarRetryScheduled = false;
        this.applyGrammar();
      });
      // Also try again after a short delay as a fallback
      this._grammarRetryTimer = setTimeout(() => {
        if (this._grammarRetryScheduled && this.editor) {
          this._grammarRetryScheduled = false;
          this._grammarRetrySubscription?.dispose();
          this._grammarRetrySubscription = null;
          this.applyGrammar();
        }
      }, 1000);
    }
  }

  /**
   * The grammar changed under us: the grammar selector (or a script) assigned
   * one straight to the cell's editor. Record it on the cell so it survives
   * editor rebuilds, reaches other views of the notebook, and is saved with
   * the file; picking the cell's own default, or Auto Detect, clears it.
   */
  handleGrammarAssignment() {
    if (!this.editor) return;

    const assignedScope = lumine.grammars.getAssignedLanguageId(this.editor.getBuffer());
    if (assignedScope === lumine.grammars.nullGrammar.scopeName) {
      this._lastKnownLanguage = assignedScope;
      this._grammarRetrySubscription?.dispose();
      this._grammarRetrySubscription = null;
      clearTimeout(this._grammarRetryTimer);
      this._grammarRetryScheduled = false;
      this.props.onLanguageChange?.(assignedScope);
      this.refreshCellMagic({ updateGrammar: false });
      return;
    }
    if (assignedScope == null) {
      // Auto Detect: back to what the cell's type and the notebook imply.
      this._lastKnownLanguage = this.props.notebookLanguage || null;
      if (this.props.onLanguageChange) this.props.onLanguageChange(null);
      this.applyGrammar();
      return;
    }

    const defaultGrammar = resolveGrammar(this.defaultGrammarTargets());
    const languageId =
      assignedScope === defaultGrammar?.scopeName
        ? null
        : languageIdForGrammar(this.editor.getGrammar());
    this._lastKnownLanguage = languageId || this.props.notebookLanguage || null;
    if (this.props.onLanguageChange) this.props.onLanguageChange(languageId);
    this.refreshCellMagic({ updateGrammar: false });
  }

  applyExternalSource(source) {
    if (!cellSource.equal(this.editor.getBuffer().getTextSnapshot(), source)) {
      const wasUpdatingFromExternal = this._updatingFromExternal;
      this._updatingFromExternal = true;
      const position = this.editor.getCursorBufferPosition();
      try {
        this.editor.getBuffer().setTextViaDiff(source);
        this.editor.setCursorBufferPosition(position, { autoscroll: false });
      } finally {
        this._updatingFromExternal = wasUpdatingFromExternal;
      }
    }
    this._lastKnownSource = source;
    this._editorIsDirty = false;
    this._localChangeSourceRevision = null;
    this.setPendingSourceChange(false);
    this.updateEditorSizing();
  }

  updateEditorSizing() {
    const buffer = this.editor?.getBuffer();
    if (!buffer) return;
    const autoHeight = buffer.getLength() < 32 * 1024 * 1024 && buffer.getLineCount() < 300000;
    if (this.editor.getAutoHeight() !== autoHeight) {
      this.editor.update({ autoHeight });
      this.refs.editorHost?.update({ editorElement: this.editorElement });
    }
    const height = autoHeight ? "" : "100%";
    if (this.editorElement && this.editorElement.style.height !== height)
      this.editorElement.style.height = height;
  }

  setPendingSourceChange(pending) {
    this.props.editor?.document?.setPendingCellSourceChange?.(this, pending);
  }

  update(props, { sync = false } = {}) {
    const oldProps = this.props;
    this.props = { ...this.props, ...props };
    if (this.props.deferContent !== oldProps.deferContent) {
      if (this.props.deferContent) this.props.notebookView.cellViewport.watch(this);
      else this.props.notebookView.cellViewport.forget(this);
    }
    const materializing = (!this.props.deferContent || this.props.active) && this.allowContent();
    if (this.contentDeferred) this.deferredHeight = null;

    // The editor is rebuilt only when the cell stops (or starts) being one:
    // its type changed, or markdown switched between rendered and editable.
    // Both type and source length can change in place. Reading oldProps.cell
    // here could miss a transition across the rich text rendering limit.
    const typeChanged = this._lastKnownType !== props.cell.type;
    const wasRendered = this._lastKnownRendered;
    this._lastKnownRendered = !this.showsEditor;

    if (typeChanged || wasRendered !== this._lastKnownRendered) {
      this.scrollOffsets = this.restoreOffsets = null;
      this.destroyEditor();
      this._lastKnownSource = cellSource.forCell(props.cell);
      this._lastKnownType = props.cell ? props.cell.type : "code";
      this._lastKnownLanguage = this.grammarLanguage();
      this._editorIsDirty = false;
      this._localChangeSourceRevision = null;
      this.setupEditor();
      return sync ? etch.updateSync(this) : etch.update(this);
    }

    if (materializing) this.setupEditor();

    // The source changed somewhere else — another editor on the same cell, or
    // the model itself. Compare against what this view last knew rather than
    // against the editor text, which may be mid-edit.
    if (
      this.editor &&
      props.cell &&
      !cellSource.equal(cellSource.forCell(props.cell), this._lastKnownSource)
    ) {
      this.applyExternalSource(cellSource.forCell(props.cell));
    } else if (!this.editor && props.cell) {
      this._lastKnownSource = cellSource.forCell(props.cell);
    }

    const grammarLanguage = this.grammarLanguage();
    if (this.editor && grammarLanguage !== this._lastKnownLanguage) {
      this._lastKnownLanguage = grammarLanguage;
      this.applyGrammar();
    }

    this.refreshCellMagic();

    return sync ? etch.updateSync(this) : etch.update(this);
  }

  _formatRunTime(ms) {
    if (ms < 60000) return (ms / 1000).toFixed(1) + "s";
    const m = Math.floor(ms / 60000);
    const s = Math.floor((ms % 60000) / 1000);
    return `${m}m ${s}s`;
  }

  getRunTimeText(cell) {
    if (!cell) return "";
    if (cell.lastRunTimeText) return cell.lastRunTimeText;
    return cell.lastRunTime > 0 ? this._formatRunTime(cell.lastRunTime) : "";
  }

  focus() {
    this.materialize();
    // The editor already redirects focus to its input. Refocusing the host
    // blurs that input and can finish an IME composition or a mouse drag.
    const element = this.editorElement;
    if (element?.isConnected && !element.contains(element.ownerDocument.activeElement))
      element.focus({ preventScroll: true });
  }

  // Both heights are rendered from config, so a change is just a re-render.
  applyOutputHeight() {
    return etch.update(this);
  }

  applyMaxInputHeight() {
    return etch.update(this);
  }

  destroyEditor() {
    this.retainEditor = false;
    this.initialCursor = null;
    const hadEditor = !!this.editor;
    this._magicDecoration?.destroy();
    this._magicDecoration = null;
    this._magicDecorationMarker = null;
    this._grammarRetrySubscription?.dispose();
    this._grammarRetrySubscription = null;
    clearTimeout(this._grammarRetryTimer);
    this._grammarRetryTimer = null;
    this._grammarRetryScheduled = false;
    if (this.editorGrammarSubscription) {
      this.editorGrammarSubscription.dispose();
      this.editorGrammarSubscription = null;
    }
    if (this.editorCursorSubscription) {
      this.editorCursorSubscription.dispose();
      this.editorCursorSubscription = null;
    }
    if (this.editorChangeSubscription) {
      this.editorChangeSubscription.dispose();
      this.editorChangeSubscription = null;
    }
    if (this.editorSubscription) {
      this.editorSubscription.dispose();
      this.editorSubscription = null;
    }
    if (this.editorRegistryDisposable) {
      this.editorRegistryDisposable.dispose();
      this.editorRegistryDisposable = null;
    }
    if (this.linterRegistration) {
      this.linterRegistration.dispose();
      this.linterRegistration = null;
    }
    if (this.autocompleteWatchDisposable) {
      this.autocompleteWatchDisposable.dispose();
      this.autocompleteWatchDisposable = null;
    }
    if (this.editor) {
      this.editor.destroy();
      this.editor = null;
    }
    this.rootRangesDisposable?.dispose();
    this.rootRangesDisposable = null;
    this._magicPrefix?.destroy();
    this._magicPrefix = null;
    this.editorElement = null;
    this.setPendingSourceChange(false);
    if (hadEditor) {
      this.props.editor?.notifyCellEditorChange?.(this.props.cell.id, null);
    }
  }

  destroy() {
    this.props.notebookView?.cellViewport?.forget(this);
    this._tooltips?.dispose();
    this._heightSubscription?.dispose();

    // Cancel any pending grammar retry
    this._grammarRetryScheduled = false;

    this.destroyEditor();
    return etch.destroy(this);
  }
}

module.exports = CellView;
