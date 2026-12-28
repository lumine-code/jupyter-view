const { CompositeDisposable, Disposable, ServiceSelection } = require("lumine");
const path = require("path");

/**
 * jupyter-view
 * Provides notebook UI, navigation, and cell model editing within Lumine.
 */

// Lazy-loaded modules
let NotebookDocumentRegistry = null;
let NotebookScrollmap = null;
let NotebookSearchAdapter = null;

function abortLintRequests(edge) {
  if (!edge) return;
  const requests = [...edge.requests.values()];
  edge.requests.clear();
  for (const controller of requests) controller.abort();
}

function getNotebookDocumentRegistry() {
  if (!NotebookDocumentRegistry) {
    NotebookDocumentRegistry = require("./document/notebook-document-registry");
  }
  return NotebookDocumentRegistry;
}

function getNotebookScrollmap() {
  if (!NotebookScrollmap) {
    NotebookScrollmap = require("./integrations/scrollmap-integration");
  }
  return NotebookScrollmap;
}

function getNotebookSearchAdapter() {
  if (!NotebookSearchAdapter) {
    NotebookSearchAdapter = require("./document/notebook-search");
  }
  return NotebookSearchAdapter;
}

function notebookPathKey(filePath) {
  const normalized = path.normalize(filePath);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

async function isNotebookPathAlias(existingPath, requestedPath) {
  const fs = require("node:fs").promises;
  try {
    // Two actual case-distinct directory entries remain separate, even when
    // they are hard links. A native case alias has just one matching entry.
    const name = path.basename(requestedPath).toLowerCase();
    const entries = await fs.readdir(path.dirname(requestedPath));
    if (entries.filter((entry) => entry.toLowerCase() === name).length !== 1) return false;
    const [existing, requested] = await Promise.all([
      fs.stat(existingPath, { bigint: true }),
      fs.stat(requestedPath, { bigint: true }),
    ]);
    return existing.ino !== 0n && existing.dev === requested.dev && existing.ino === requested.ino;
  } catch {
    return false;
  }
}

/**
 * Resolve the notebook a command was dispatched at, falling back to the active
 * one. The notebook's commands are registered on `.jupyter-notebook-container`,
 * so the event always starts inside the notebook it means, while
 * getActiveNotebook only ever answers with the center pane's item — a different
 * notebook, or none, whenever this one sits in a dock or an inactive split.
 * @param {Object} context - The module context (this)
 * @param {Event} [event] - The dispatched command event
 */
function notebookForEvent(context, event) {
  const container = event?.target?.closest?.(".jupyter-notebook-container");
  if (container) {
    const notebook = container._jupyterNotebookEditor;
    return notebook && !notebook._destroyed ? notebook : null;
  }
  return context.getActiveNotebook();
}

function scrollNotebook(context, event, direction, precise = false) {
  const view = notebookForEvent(context, event)?.view;
  if (!view?.cellsContainer) return;
  if (view.pageScroller) return view.pageScroller.scroll(event, direction, { precise });

  view.revealScrollbars();
  const fraction = lumine.config.get("jupyter-view.notebook.scrollPos") ?? 1;
  view.cellsContainer.scrollBy({
    top: direction * view.scrollViewportHeight() * fraction * (precise ? 0.25 : 1),
    behavior: "smooth",
  });
}

function cellForEvent(context, event) {
  const notebook = notebookForEvent(context, event);
  if (!notebook?.document) return null;
  const element = event?.target?.closest?.(".jupyter-cell");
  const index = element
    ? notebook.document.getCellIndexById(element.dataset.cellId)
    : notebook.activeCellIndex;
  return notebook.document.getCell(index) ?? null;
}

/**
 * Helper to delegate a method call to the dispatched-at notebook or its view
 * @param {Object} context - The module context (this)
 * @param {string} methodName - Method name to call
 * @param {Event} [event] - The command event naming the notebook to act on
 * @param {boolean} useView - If true, delegate to notebook.view instead
 * @param {...any} args - Arguments to pass to the method
 */
function delegateToNotebook(context, methodName, event, useView = false, ...args) {
  const notebook = notebookForEvent(context, event);
  if (!notebook) return;

  // A cell context menu names the clicked cell even when another cell kept
  // keyboard focus. Preserve a selected group only when it contains that cell.
  const cell = event?.target?.closest?.(".jupyter-cell");
  if (cell) {
    const index = notebook.document?.getCellIndexById(cell.dataset.cellId) ?? -1;
    if (index < 0) return;
    const selected = notebook.view?.getSelectedCells() ?? [];
    if (!selected.includes(index)) notebook.view?.replaceSelection([index]);
    if (notebook.activeCellIndex !== index) notebook.setActiveCell(index);
  }

  const target = useView ? notebook.view : notebook;
  if (target && typeof target[methodName] === "function") {
    return target[methodName](...args);
  }
}

function getOutputContainerForNode(node) {
  if (!node) return null;

  const element = node.nodeType === 1 ? node : node.parentElement;
  return element?.closest?.(".jupyter-output-container") || null;
}

function getSelectedOutputText(event) {
  const document =
    event?.target?.ownerDocument ??
    lumine.workspace.getFocusedWindow()?.getDocument() ??
    lumine.workspace.getMainWindow()?.getDocument();
  const selection = document?.getSelection();
  const text = selection?.toString();
  if (!text) return "";

  if (event?.target?.closest?.(".jupyter-output-container")) return text;

  const anchorOutput = getOutputContainerForNode(selection.anchorNode);
  const focusOutput = getOutputContainerForNode(selection.focusNode);
  return anchorOutput || focusOutput ? text : "";
}

function copyOutputSelection(event) {
  const text = getSelectedOutputText(event);
  if (!text) return false;

  lumine.clipboard.write(text);
  event?.preventDefault?.();
  event?.stopPropagation?.();
  event?.stopImmediatePropagation?.();
  return true;
}

module.exports = {
  provideBackgroundTips() {
    return {
      packageName: "jupyter-view",
      tips: [
        "You can start a Jupyter notebook from scratch with {{ 'jupyter-view:new-notebook' | keystroke }}",
        "In a notebook you can turn the selected cell into Markdown with {{ 'jupyter-view:change-cell-to-markdown' | keystroke }}",
        "Language servers reach inside notebooks: completions, hover and diagnostics work in cells when an ide package serves the cell language.",
      ],
    };
  },

  /**
   * Create the document registry before workspace pane items are deserialized.
   * Lumine calls initialize() before hydrating recovery state, while
   * activate() may run only after the workspace has already requested them.
   */
  initialize() {
    this.disposeNotebookControl();
    const RegistryClass = getNotebookDocumentRegistry();
    this.documentRegistry = new RegistryClass();
    // Owned from here rather than from activate() for the same reason the
    // document registry is: a restored notebook registers its editors with the
    // linter while deserializing, which can be before activate() has run.
    this.linterEditors = RegistryClass.linterEditors.createLinterEditors();
    this.autocompleteWatch = RegistryClass.autocompleteWatch.createAutocompleteWatch();
  },

  restoreSessionState(state = {}) {
    this.documentRegistry.restoreSessionState(state.documents);
  },

  /**
   * Activates the package and registers notebook commands.
   * @param {Object} context - Package lifecycle context
   */
  activate(context) {
    this.executionProviders = new ServiceSelection();
    this.disposables = new CompositeDisposable(this.executionProviders);
    this.linterLintEdges = new Set();
    if (!this.documentRegistry) this.initialize(context);
    this.notebookEditors = this.notebookEditors || new Set();
    this.notebookScrollmaps = this.notebookScrollmaps || new Map();
    this.Simplemap = this.Simplemap || null;
    this.workspaceOpenerDisposable = null;

    // The global tier: the commands that need no notebook open, and so
    // are the only ones the application menu can name. Everything the notebook
    // itself does is registered on the notebook, further down.
    this.disposables.add(
      lumine.commands.add("lumine-workspace", {
        "jupyter-view:toggle": {
          description: "Hide or show the active notebook, or start a new one.",
          didDispatch: () => this.toggle(),
        },
        "jupyter-view:new-notebook": {
          description: "Create an empty notebook and open it.",
          didDispatch: () => this.newNotebook(),
        },
      }),
      // A `vscode-notebook-cell:` location — a definition or reference inside
      // a notebook — opens the notebook and reveals the cell. Independent of
      // the .ipynb opener setting: a cell URI is notebook-addressed by nature.
      lumine.workspace.addOpener((uri, options) => {
        const parsed = require("./cells/cell-uri").parseCellUri(uri);
        if (parsed) return this.openCell(parsed, options);
      }),
      // The setting is the off switch for language servers in notebooks; the
      // service may arrive before or after either flip.
      lumine.config.onDidChange("jupyter-view.lsp.enabled", ({ newValue }) => {
        if (newValue === false) this.teardownLspBridge();
        else this.setupLspBridge();
      }),
    );

    // The notebook's own commands, scoped to the notebook. At lumine-workspace
    // all forty were listed in the command palette from anywhere and acted on
    // whatever notebook was the active center pane item, however far focus had
    // moved from it. The container is the pane item's root element, so the walk
    // up from the dispatch target reaches these only from inside a notebook.
    this.disposables.add(
      lumine.commands.add(".jupyter-notebook-container", {
        "jupyter-view:run-cell": {
          description: "Run the selected cell in the notebook's kernel.",
          isAvailable: (event) => this.canExecuteNotebook("active", event),
          didDispatch: (event) => this.executeNotebook("active", false, event),
        },
        "jupyter-view:run-cell-and-move-down": {
          description: "Run the selected cell and move on to the next.",
          isAvailable: (event) => this.canExecuteNotebook("active", event),
          didDispatch: (event) => this.executeNotebook("active", true, event),
        },
        "jupyter-view:move-down-and-run-cell": {
          description: "Move to the next existing cell and run it.",
          isAvailable: (event) => this.canExecuteNotebook("next", event),
          didDispatch: (event) => this.executeNotebook("next", false, event),
        },
        "jupyter-view:run-all": {
          description: "Run every cell in the notebook, from the top.",
          isAvailable: (event) => this.canExecuteNotebook("all", event),
          didDispatch: (event) => this.executeNotebook("all", false, event),
        },
        "jupyter-view:clear-output": {
          description: "Remove the output of the selected cell.",
          didDispatch: (event) => this.clearOutput(event),
        },
        "jupyter-view:clear-all-outputs": {
          description: "Remove the output of every cell in the notebook.",
          didDispatch: (event) => this.clearAllOutputs(event),
        },
        "jupyter-view:insert-cell-above": {
          description: "Add an empty cell above the selected one.",
          didDispatch: (event) => this.insertCellAbove(event),
        },
        "jupyter-view:insert-cell-below": {
          description: "Add an empty cell below the selected one.",
          didDispatch: (event) => this.insertCellBelow(event),
        },
        "jupyter-view:insert-cell-below-and-edit": {
          description: "Add a cell below the selection and start typing in it.",
          didDispatch: (event) => this.insertCellBelowAndEdit(event),
        },
        "jupyter-view:insert-cell-below-and-extend-selection": {
          description: "Add a cell below and take it into the selection.",
          didDispatch: (event) => this.insertCellBelowAndExtendSelection(event),
        },
        "jupyter-view:insert-cell-above-and-extend-selection": {
          description: "Add a cell above and take it into the selection.",
          didDispatch: (event) => this.insertCellAboveAndExtendSelection(event),
        },
        "jupyter-view:delete-cell": {
          description: "Remove the selected cells from the notebook.",
          didDispatch: (event) => this.deleteCell(event),
        },
        "jupyter-view:move-cell-up": {
          description: "Swap the selected cell with the one above it.",
          didDispatch: (event) => this.moveCellUp(event),
        },
        "jupyter-view:move-cell-down": {
          description: "Swap the selected cell with the one below it.",
          didDispatch: (event) => this.moveCellDown(event),
        },
        "jupyter-view:change-cell-to-code": {
          description: "Turn the selected cell into a code cell.",
          type: "radio",
          checked: (event) => cellForEvent(this, event)?.type === "code",
          didDispatch: (event) => this.changeCellType("code", event),
        },
        "jupyter-view:change-cell-to-markdown": {
          description: "Turn the selected cell into a Markdown cell.",
          type: "radio",
          checked: (event) => cellForEvent(this, event)?.type === "markdown",
          didDispatch: (event) => this.changeCellType("markdown", event),
        },
        "jupyter-view:change-cell-to-raw": {
          description: "Turn the selected cell into a raw, unrendered cell.",
          type: "radio",
          checked: (event) => cellForEvent(this, event)?.type === "raw",
          didDispatch: (event) => this.changeCellType("raw", event),
        },
        "jupyter-view:toggle-cell-output": {
          description: "Show or hide the output of the selected cell.",
          didDispatch: (event) => this.toggleCellOutput(event),
        },
        "jupyter-view:toggle-cell-input": {
          description: "Show or hide the source of the selected cell.",
          didDispatch: (event) => this.toggleCellInput(event),
        },
        "jupyter-view:export-to-python": {
          description: "Write the notebook's code out as a Python file.",
          didDispatch: (event) => this.exportToPython(event),
        },
        "jupyter-view:export-to-html": {
          description: "Write the notebook out as a rendered HTML file.",
          didDispatch: (event) => this.exportToHtml(event),
        },
        // Mode switching
        "jupyter-view:enter-edit-mode": {
          description: "Start typing inside the selected cell.",
          didDispatch: (event) => this.enterEditMode(event),
        },
        "jupyter-view:enter-command-mode": {
          description: "Leave the cell, so the keys act on the notebook.",
          didDispatch: (event) => this.enterCommandMode(event),
        },
        // Navigation
        "jupyter-view:focus-previous-cell": {
          description: "Select the cell above without entering it.",
          didDispatch: (event) => this.focusPreviousCell(event),
        },
        "jupyter-view:focus-next-cell": {
          description: "Select the cell below without entering it.",
          didDispatch: (event) => this.focusNextCell(event),
        },
        "jupyter-view:focus-first-cell": {
          description: "Select the first cell of the notebook.",
          didDispatch: (event) => this.focusFirstCell(event),
        },
        "jupyter-view:focus-last-cell": {
          description: "Select the last cell of the notebook.",
          didDispatch: (event) => this.focusLastCell(event),
        },
        "jupyter-view:select-previous-cell": {
          description: "Extend the selection to the cell above.",
          didDispatch: (event) => this.selectPreviousCell(event),
        },
        "jupyter-view:select-next-cell": {
          description: "Extend the selection to the cell below.",
          didDispatch: (event) => this.selectNextCell(event),
        },
        // Save
        "jupyter-view:save": (event) => this.save(event),
        "jupyter-view:save-as": (event) => this.saveAs(event),
        // Undo/Redo notebook edits
        "jupyter-view:undo-cell-operation": {
          description: "Undo the last change to the notebook's cells.",
          didDispatch: (event) => this.undoCellOperation(event),
        },
        "jupyter-view:redo-cell-operation": {
          description: "Redo the last undone change to the cells.",
          didDispatch: (event) => this.redoCellOperation(event),
        },
        // Cut/Copy/Paste cells
        "jupyter-view:cut-cell": {
          description: "Cut the selected cells to the notebook clipboard.",
          didDispatch: (event) => this.cutCell(event),
        },
        "jupyter-view:copy-cell": {
          description: "Copy the selected cells to the notebook clipboard.",
          didDispatch: (event) => this.copyCell(event),
        },
        "jupyter-view:paste-cell-below": {
          description: "Paste the copied cells below the selection.",
          isAvailable: (event) => Boolean(notebookForEvent(this, event)?.cellClipboard?.length),
          didDispatch: (event) => this.pasteCellBelow(event),
        },
        "jupyter-view:paste-cell-above": {
          description: "Paste the copied cells above the selection.",
          isAvailable: (event) => Boolean(notebookForEvent(this, event)?.cellClipboard?.length),
          didDispatch: (event) => this.pasteCellAbove(event),
        },
        // Duplicate cell
        "jupyter-view:duplicate-cell": {
          description: "Add a copy of the selected cell below it.",
          didDispatch: (event) => this.duplicateCell(event),
        },
        // Merge cells
        "jupyter-view:merge-cell-below": {
          description: "Join the selected cell with the one below it.",
          didDispatch: (event) => this.mergeCellBelow(event),
        },
        // Viewport commands must not activate a clicked cell or replace a selection.
        "jupyter-view:scroll-up": {
          description: "Scroll up one step without changing the active cell.",
          isAvailable: (event) => Boolean(notebookForEvent(this, event)?.view?.cellsContainer),
          didDispatch: (event) => scrollNotebook(this, event, -1),
        },
        "jupyter-view:scroll-down": {
          description: "Scroll down one step without changing the active cell.",
          isAvailable: (event) => Boolean(notebookForEvent(this, event)?.view?.cellsContainer),
          didDispatch: (event) => scrollNotebook(this, event, 1),
        },
        "jupyter-view:scroll-up-precisely": {
          description: "Scroll up a quarter step without changing the active cell.",
          isAvailable: (event) => Boolean(notebookForEvent(this, event)?.view?.cellsContainer),
          didDispatch: (event) => scrollNotebook(this, event, -1, true),
        },
        "jupyter-view:scroll-down-precisely": {
          description: "Scroll down a quarter step without changing the active cell.",
          isAvailable: (event) => Boolean(notebookForEvent(this, event)?.view?.cellsContainer),
          didDispatch: (event) => scrollNotebook(this, event, 1, true),
        },
      }),
    );

    // Copy selected text from cell output
    this.disposables.add(
      lumine.commands.add(".jupyter-output-container", {
        "jupyter-view:copy-output-selection": {
          description: "Copy what is selected in a cell's output.",
          didDispatch: (event) => copyOutputSelection(event),
        },
        "core:copy": (event) => copyOutputSelection(event),
      }),
    );

    this.disposables.add(
      lumine.contextMenu.add({
        ".jupyter-output-container": [
          {
            label: "Copy",
            command: "jupyter-view:copy-output-selection",
            shouldDisplay: (event) => !!getSelectedOutputText(event),
          },
        ],
      }),
    );

    // Map core:save and core:save-as to notebook save when a notebook is active
    // Use .jupyter-notebook-container selector to only handle saves within notebooks
    this.disposables.add(
      lumine.commands.add(".jupyter-notebook-container", {
        "core:save": (event) => {
          event.stopPropagation();
          this.save(event);
        },
        "core:save-as": (event) => {
          event.stopPropagation();
          this.saveAs(event);
        },
        "core:undo": (event) => {
          event.stopPropagation();
          this.undoCellOperation(event);
        },
        "core:redo": (event) => {
          event.stopPropagation();
          this.redoCellOperation(event);
        },
        "core:copy": (event) => {
          if (event?.target?.closest?.("lumine-text-editor")) return;
          copyOutputSelection(event);
        },
      }),
    );

    this.disposables.add(
      lumine.commands.add("lumine-text-editor.jupyter-cell-editor", {
        "core:undo": (event) => {
          event.preventDefault?.();
          event.stopPropagation();
          event.stopImmediatePropagation?.();
          this.undoCellOperation(event);
        },
        "core:redo": (event) => {
          event.preventDefault?.();
          event.stopPropagation();
          event.stopImmediatePropagation?.();
          this.redoCellOperation(event);
        },
      }),
    );

    // Availability is independent of the automatic-opening preference.
    this.registerWorkspaceOpener();

    this.disposables.add(
      lumine.workspace.onDidAddPaneItem(({ item }) => {
        this.trackNotebookEditor(item);
      }),
    );

    // Note: Notebook restoration is handled by Lumine's workspace via the
    // JupyterNotebookEditor deserializer. We don't need to manually re-open
    // notebooks here as that would cause duplicate tabs.
    // Restored editors are already tracked by their deserializer. Sweep the
    // remaining pane items after the activation critical path; the next frame
    // repeats the check for pane items that finish attaching during restore.
    const activation = this.disposables;
    const discover = () => {
      if (this.disposables === activation && !activation.disposed) this.discoverNotebookEditors();
    };
    queueMicrotask(discover);
    lumine.views.updateDocument(discover);
  },

  deactivate() {
    try {
      this.disposeNotebookControl();
      // Close the notebooks on the language servers while the connections
      // still exist, before the editors and documents go away.
      this.teardownLspBridge();
      const lintEdges = this.linterLintEdges;
      this.linterLintEdges = null;
      for (const edge of lintEdges || []) abortLintRequests(edge);
      // First, destroy notebook editors (this will trigger document cleanup)
      this.destroyNotebookScrollmaps();
      this.notebookEditors?.forEach((editor) => {
        try {
          if (editor.destroy) {
            editor.destroy();
          }
        } catch (e) {
          console.error("[jupyter-view] Error destroying editor:", e);
        }
      });
      this.notebookEditors?.clear();

      // Then destroy document registry
      if (this.documentRegistry) {
        try {
          this.documentRegistry.destroy();
        } catch (e) {
          console.error("[jupyter-view] Error destroying document registry:", e);
        }
        this.documentRegistry = null;
      }

      this.linterEditors?.dispose();
      this.linterEditors = null;
      this.autocompleteWatch?.dispose();
      this.autocompleteWatch = null;

      this.disposables?.dispose();
      this.disposables = null;
      this.executionProviders = null;
      this.ide = null;
      this.ideLease = Symbol();
      this.Simplemap = null;
      this.scrollmapLease = Symbol();
      require("./output-renderer").clear();
      this.workspaceOpenerDisposable = null;
    } catch (e) {
      console.error("[jupyter-view] Error during deactivation:", e);
    }
  },

  async prepareToSerialize() {
    const controllers = new Set();
    for (const editor of this.notebookEditors || []) {
      if (editor.sourceController) controllers.add(editor.sourceController);
    }
    // Failed projections retain their model records and raw buffer history;
    // recovery must still capture both rather than aborting the whole session.
    await Promise.allSettled(Array.from(controllers, (controller) => controller.flush()));
  },

  serializeSessionState() {
    for (const editor of this.notebookEditors || []) {
      editor.sourceController?.flushPendingChanges?.(editor);
    }
    return { documents: this.documentRegistry?.serialize?.() || {} };
  },

  // Deserializer for notebook editors
  deserializeNotebookEditor(state) {
    // Ensure notebookEditors set exists
    if (!this.notebookEditors) {
      this.notebookEditors = new Set();
    }
    if (!this.notebookScrollmaps) {
      this.notebookScrollmaps = new Map();
    }

    if (!state?.documentId) {
      return null;
    }

    // Use JupyterNotebookEditor's static deserialize method
    // This checks for existing editors first (to prevent reload when moving panes)
    // and returns a placeholder that loads async if creating new
    const JupyterNotebookEditor = require("./jupyter-notebook-editor");
    const editor = JupyterNotebookEditor.deserialize(state, {
      documentRegistry: this.getDocumentRegistry(),
    });

    this.trackNotebookEditor(editor);

    return editor;
  },

  // Service providers
  provideLauncher() {
    const activation = this.disposables;
    return {
      id: "jupyter-view",
      label: "Jupyter Notebook",
      create: (context = {}) => this.createNotebook(context, activation),
    };
  },

  provideJupyterNotebook() {
    if (this.notebookService) return this.notebookService;
    const registry = this.getDocumentRegistry();
    const control = () => {
      if (this.notebookService !== service) throw new Error("The notebook provider was unloaded.");
      return this.getNotebookControl();
    };
    const service = {
      getActiveNotebook: () => this.getActiveNotebook(),
      getDocumentRegistry: () => this.getDocumentRegistry(),
      getNotebookEditors: (document) => this.getNotebookEditors(document),
      listNotebooks: (...args) => control().listNotebooks(...args),
      getNotebookSnapshot: async (...args) => control().getNotebookSnapshot(...args),
      getCellSnapshot: async (...args) => control().getCellSnapshot(...args),
      getNotebookRevision: (...args) => control().getNotebookRevision(...args),
      getExecutionAdapter: (...args) => control().getExecutionAdapter(...args),
      getExecutionSnapshot: async (...args) => control().getExecutionSnapshot(...args),
      editCell: (...args) => control().editCell(...args),
      saveNotebook: (...args) => control().saveNotebook(...args),
      openNotebook: (...args) => control().openNotebook(...args),
      createNotebook: (...args) => control().createNotebook(...args),
      onDidChangeNotebook: (...args) => control().onDidChangeNotebook(...args),
      waitForNotebookChange: (...args) => control().waitForNotebookChange(...args),
    };
    this.notebookService = service;
    // The control observes every live document when constructed. Start it
    // before the first document can publish edits, even without an API call.
    if (registry.getDocuments().length) control();
    else this.firstDocument = registry.onDidAddDocument(control);
    return service;
  },

  getNotebookControl() {
    if (!this.notebookControl || this.notebookControl.disposed) {
      const { NotebookControl } = require("./execution/notebook-control");
      this.notebookControl = new NotebookControl(this);
      this.firstDocument?.dispose();
      this.firstDocument = null;
    }
    return this.notebookControl;
  },

  disposeNotebookControl() {
    this.notebookService = null;
    this.firstDocument?.dispose();
    this.firstDocument = null;
    this.notebookControl?.dispose();
    this.notebookControl = null;
  },

  provideMcpTools() {
    return require("./integrations/notebook-tools").notebookTools(this.provideJupyterNotebook());
  },

  provideJupyterAdapter() {
    // Publishing the service doesn't require resolving the notebook editor.
    // Keep subclass detection and execution in the same adapter on first use.
    let adapter;
    const getAdapter = () => (adapter ??= new (require("./integrations/jupyter-adapter"))());
    const candidate = (item) =>
      this.isNotebookEditor(item) || typeof item?.getCellEditor === "function";
    const getAdapterForItem = (item) =>
      candidate(item) ? getAdapter().getAdapterForItem(item) : null;
    return {
      handlesItem: (item) => candidate(item) && getAdapter().handlesItem(item),
      getAdapterForItem,
      getActiveAdapter: () => getAdapterForItem(lumine.workspace.getCenter().getActivePaneItem()),
    };
  },

  provideSearchAdapter() {
    return {
      handlesItem: (item) => this.isNotebookEditor(item),
      canReplaceItem: (item) =>
        Boolean(
          this.isNotebookEditor(item) &&
          !item._destroyed &&
          item.document &&
          !item.document.isDestroyed?.(),
        ),
      getAdapterForItem: (item) => {
        if (!this.isNotebookEditor(item) || item._destroyed) return null;
        if (!item._searchAdapter) {
          const SearchAdapter = getNotebookSearchAdapter();
          item._searchAdapter = new SearchAdapter(item);
        }
        return item._searchAdapter;
      },
    };
  },

  provideLinterUI() {
    return {
      name: "jupyter-view",
      render: ({ messages }) => {
        this.linterMessages = messages || [];
        this.broadcastLinterMessages();
      },
    };
  },

  broadcastLinterMessages() {
    if (!this.notebookScrollmaps) return;
    for (const scrollmap of this.notebookScrollmaps.values()) {
      scrollmap.setLinterMessages?.(this.linterMessages || []);
    }
  },

  provideLinterAdapter() {
    return {
      handlesItem: (item) => item?.constructor?.name === "JupyterNotebookEditor",
      getMarkerLocationsForMessage: (message) => this.getLinterMarkerLocations(message),
      getMessagesForItem: (item, messages) => {
        return messages.filter((message) => item.ownsLinterMessage?.(message));
      },
      getTextEditorForItem: (item) => item.getSourceEditor(),
      getCurrentMessage: (item, messages) => item.getCurrentLinterMessage(messages),
      getNextMessage: (item, messages) => item.getNextLinterMessage(messages),
      getPreviousMessage: (item, messages) => item.getPreviousLinterMessage(messages),
      revealMessage: (item, message) => item.revealLinterMessage(message),
    };
  },

  getLinterMarkerLocations(message) {
    const locations = [];
    const buffers = new Set();
    let ownsMessage = false;
    let hasCellLocation = false;

    for (const editor of this.notebookEditors || []) {
      if (!editor || editor._destroyed || editor.isDestroyed?.()) continue;
      if (!editor.ownsLinterMessage?.(message)) continue;
      ownsMessage = true;

      const cellIndex = editor.getLinterMessageCellIndex?.(message) ?? -1;
      if (cellIndex < 0) continue;
      hasCellLocation = true;

      const cellEditor = editor.getLinterMessageEditor?.(message);
      const buffer = cellEditor?.getBuffer?.();
      if (!buffer || buffers.has(buffer)) continue;
      buffers.add(buffer);
      locations.push({ buffer, cell: cellIndex + 1 });
    }

    if (!ownsMessage || !hasCellLocation) return undefined;
    return locations;
  },

  provideNavigationAdapter() {
    return {
      handlesItem: (item) => item?.constructor?.name === "JupyterNotebookEditor",
      observeHeaders: (item, callback) => item.observeNavigationHeaders(callback),
      navigateTo: (item, header) => item.revealNavigationHeader(header),
    };
  },

  consumeAutocompleteWatchEditor(watchEditor) {
    return getNotebookDocumentRegistry().autocompleteWatch.consumeAutocompleteWatchEditor(
      watchEditor,
    );
  },

  consumeLinterEditors(register) {
    return getNotebookDocumentRegistry().linterEditors.consumeLinterEditors(register);
  },

  consumeLinterLint(service) {
    const edges = this.linterLintEdges;
    if (!edges) return new Disposable();
    const previous = [...edges].at(-1);
    const edge = { service, requests: new Map() };
    edges.add(edge);
    abortLintRequests(previous);
    this.lspBridgeManager?.refreshLint();
    return new Disposable(() => {
      const wasCurrent = [...edges].at(-1) === edge;
      if (!edges.delete(edge)) return;
      abortLintRequests(edge);
      if (wasCurrent && this.linterLintEdges === edges) this.lspBridgeManager?.refreshLint();
    });
  },

  async requestNotebookLint(document) {
    const edge = this.linterLintEdges && [...this.linterLintEdges].at(-1);
    if (!edge || document.isDestroyed()) return;
    const editor = this.getNotebookEditors(document)
      .map((item) => item.getFileTextEditor())
      .find((candidate) => candidate && !candidate.isDestroyed());
    if (!editor) return;

    const previous = edge.requests.get(document);
    const controller = new AbortController();
    edge.requests.set(document, controller);
    previous?.abort();
    try {
      if (!controller.signal.aborted)
        await edge.service.lintEditor(editor, { signal: controller.signal });
    } catch (error) {
      if (!controller.signal.aborted)
        console.error("[jupyter-view] Error linting notebook source:", error);
    } finally {
      if (edge.requests.get(document) === controller) edge.requests.delete(document);
    }
  },

  /**
   * ide's language-server hub. With it, every open notebook is fed to
   * the servers that understand notebooks — each code cell becomes its own
   * document with cross-cell context — and completions, hover, diagnostics,
   * and navigation work inside cells. Optional, like every service here, and
   * gated by the `lsp.enabled` setting.
   */
  consumeIde(ide) {
    this.teardownLspBridge();
    const lease = Symbol();
    this.ideLease = lease;
    this.ide = ide;
    this.setupLspBridge();
    return new Disposable(() => {
      if (this.ideLease !== lease) return;
      this.ide = null;
      this.teardownLspBridge();
    });
  },

  setupLspBridge() {
    if (!this.ide || this.lspBridgeManager || this.firstLspDocument) return;
    if (lumine.config.get("jupyter-view.lsp.enabled") === false) return;
    // The registry publishes a document before loading its cells. The manager
    // replays that document synchronously, including on a later IDE reconnect.
    const registry = this.getDocumentRegistry();
    if (!registry.getDocuments().length) {
      const subscription = registry.onDidAddDocument(() => {
        if (this.firstLspDocument !== subscription) return;
        this.firstLspDocument = null;
        subscription.dispose();
        this.setupLspBridge();
      });
      this.firstLspDocument = subscription;
      return;
    }
    const { LspBridgeManager } = require("./integrations/lsp-bridge");
    const lease = this.ideLease;
    const manager = new LspBridgeManager(this.ide, this);
    if (
      lease === this.ideLease &&
      this.ide &&
      lumine.config.get("jupyter-view.lsp.enabled") !== false
    )
      this.lspBridgeManager = manager;
    else manager.dispose();
  },

  teardownLspBridge() {
    this.firstLspDocument?.dispose();
    this.firstLspDocument = null;
    this.lspBridgeManager?.dispose();
    this.lspBridgeManager = null;
  },

  getNotebookEditors(document) {
    return [...(this.notebookEditors || [])].filter(
      (editor) => editor.document === document && !editor._destroyed,
    );
  },

  async openCell({ notebookPath, cellId }, options = {}) {
    const item = await this.openNotebook(notebookPath);
    if (typeof item?.revealCell === "function") {
      const index = item.document?.cells?.findIndex((cell) => cell.id === cellId) ?? -1;
      if (index >= 0) {
        await item.revealCell(index, {
          row: options.initialLine || 0,
          column: options.initialColumn || 0,
        });
      }
    }
    return item;
  },

  useWorkspaceOpener() {
    return lumine.config.get("jupyter-view.notebook.useOpener") !== false;
  },

  registerWorkspaceOpener() {
    if (this.workspaceOpenerDisposable) return;

    this.workspaceOpenerDisposable = lumine.workspace.addPathOpener({
      id: "jupyter-view",
      label: "Jupyter View",
      canOpen: (uri) => typeof uri === "string" && uri.toLowerCase().endsWith(".ipynb"),
      isDefaultEligible: () => this.useWorkspaceOpener(),
      defaultRole: "notebook-viewer",
      open: (uri) => this.openNotebook(uri),
      handlesItem: (item) => item instanceof require("./jupyter-notebook-editor"),
    });
    this.disposables.add(this.workspaceOpenerDisposable);
  },

  /**
   * jupyter-repl's renderers, through which stored outputs render with full
   * fidelity. Optional: without it the views fall back to text and images.
   */
  consumeJupyterOutput(service, delivery) {
    return require("./output-renderer").consume(service, delivery);
  },

  get executionService() {
    return this.executionProviders?.current ?? null;
  },

  consumeJupyterExecution(provider, delivery) {
    return this.executionProviders?.add(provider, delivery) ?? new Disposable();
  },

  consumeJupyterKernel(provider, delivery) {
    return require("./execution/notebook-kernel").consume(provider, delivery);
  },

  canExecuteNotebook(scope, event) {
    const item = notebookForEvent(this, event);
    if (!item || item._destroyed || !item.document) return false;
    const index = (item.activeCellIndex ?? 0) + (scope === "next" ? 1 : 0);
    const cells =
      scope === "all" ? item.document.cells : [item.document.getCell(index)].filter(Boolean);
    return cells.some((cell) => {
      const editor = item.getCellEditorById?.(cell.id);
      return editor
        ? editor.getGrammar() !== lumine.grammars.nullGrammar
        : cell.getLanguage?.() !== lumine.grammars.nullGrammar.scopeName;
    });
  },

  async executeNotebook(scope, moveDown, event) {
    const item = notebookForEvent(this, event);
    if (!this.canExecuteNotebook(scope, event)) return;
    const owner = item.document;
    const disposables = this.disposables;
    const revision = owner._contentGeneration;
    const adapter = this.provideJupyterAdapter().getAdapterForItem(item);
    const next = scope === "next";
    const targets = next ? [adapter.getNextCellTarget()] : adapter.getRunTargets(scope);
    if (next && !targets[0]) return;
    const current = () =>
      this.disposables === disposables &&
      !disposables?.disposed &&
      !item._destroyed &&
      !owner.isDestroyed() &&
      owner._contentGeneration === revision;
    if (!current()) return;
    const execution = this.executionService;
    if (!execution) {
      lumine.notifications.addWarning("Running notebook cells needs the jupyter-repl package", {
        description:
          "jupyter-view renders the notebook; the jupyter-repl package owns the kernels that run its cells. Install it to run cells.",
      });
      return;
    }
    if (next) {
      adapter.focusTarget(targets[0]);
      if (
        !current() ||
        this.executionService !== execution ||
        adapter.getActiveTargetId() !== targets[0].id
      )
        return;
    }
    return execution.execute({ item, owner, targets, scope: next ? "active" : scope, moveDown });
  },

  consumeScrollmapWidget(Simplemap) {
    this.destroyNotebookScrollmaps();
    const lease = Symbol();
    this.scrollmapLease = lease;
    this.Simplemap = Simplemap;
    this.discoverNotebookEditors();
    for (const editor of this.notebookEditors || []) {
      this.setupNotebookScrollmap(editor);
    }
    return new Disposable(() => {
      if (this.scrollmapLease !== lease) return;
      this.Simplemap = null;
      this.destroyNotebookScrollmaps();
    });
  },

  isNotebookEditor(item) {
    return item?.constructor?.name === "JupyterNotebookEditor";
  },

  discoverNotebookEditors() {
    for (const item of lumine.workspace.getPaneItems()) {
      this.trackNotebookEditor(item);
    }
  },

  trackNotebookEditor(editor) {
    if (!this.isNotebookEditor(editor) || editor._destroyed) return;
    this.notebookEditors = this.notebookEditors || new Set();
    this.notebookScrollmaps = this.notebookScrollmaps || new Map();

    if (!this.notebookEditors.has(editor)) {
      this.notebookEditors.add(editor);
      editor.onDidDestroy(() => {
        this.notebookEditors.delete(editor);
        this.destroyNotebookScrollmap(editor);
      });
      // A split view or restored pane brings its own cell editors; the
      // language-server bridge re-sends the cell list with them. A restored
      // item is tracked before its document loads, so the announcement waits
      // for the attach — without it the bridge never learns this editor
      // belongs to its document and the servers idle until the first edit.
      if (editor.document) {
        this.lspBridgeManager?.editorTracked(editor);
      } else {
        const attachSubscription = editor.onDidAttachDocument?.(() => {
          attachSubscription?.dispose();
          if (!editor._destroyed) this.lspBridgeManager?.editorTracked(editor);
        });
      }
    }

    this.setupNotebookScrollmap(editor);
  },

  setupNotebookScrollmap(editor) {
    this.notebookScrollmaps = this.notebookScrollmaps || new Map();
    if (!this.Simplemap || !editor || this.notebookScrollmaps?.has(editor)) return;
    const ScrollmapClass = getNotebookScrollmap();
    const scrollmap = new ScrollmapClass(editor, this.Simplemap);
    this.notebookScrollmaps.set(editor, scrollmap);
    if (this.linterMessages?.length) {
      scrollmap.setLinterMessages(this.linterMessages);
    }
  },

  destroyNotebookScrollmap(editor) {
    const scrollmap = this.notebookScrollmaps?.get(editor);
    if (!scrollmap) return;
    scrollmap.destroy();
    this.notebookScrollmaps.delete(editor);
  },

  destroyNotebookScrollmaps() {
    for (const scrollmap of this.notebookScrollmaps?.values() || []) {
      scrollmap.destroy();
    }
    this.notebookScrollmaps?.clear();
  },

  // Core functionality
  getDocumentRegistry() {
    if (!this.documentRegistry) {
      const RegistryClass = getNotebookDocumentRegistry();
      this.documentRegistry = new RegistryClass();
    }
    return this.documentRegistry;
  },

  getActiveNotebook() {
    const item = lumine.workspace.getCenter().getActivePaneItem();
    if (item && item.constructor.name === "JupyterNotebookEditor") {
      return item;
    }
    return null;
  },

  *notebookCandidates(uri) {
    // Exact paths include placeholders restored before activation. Only a
    // spelling alias needs to inspect the other notebooks this package owns.
    yield* lumine.workspace.getPaneItemsForURI(uri);
    const key = notebookPathKey(uri).toLowerCase();
    for (const editor of this.notebookEditors || []) {
      const filePath = editor.getPath();
      if (filePath && filePath !== uri && notebookPathKey(filePath).toLowerCase() === key) {
        yield editor;
      }
    }
  },

  async openNotebook(uri) {
    const registry = this.getDocumentRegistry();
    if (uri) {
      const NotebookEditor = require("./jupyter-notebook-editor");
      const key = notebookPathKey(uri);
      for (const item of this.notebookCandidates(uri)) {
        if (!(item instanceof NotebookEditor) || item._destroyed) continue;
        const candidate = item.getPath();
        if (!candidate || !lumine.workspace.paneForItem(item)) continue;
        if (notebookPathKey(candidate) !== key && !(await isNotebookPathAlias(candidate, uri))) {
          continue;
        }
        if (item._loadingPromise) await item._loadingPromise;
        // A placeholder can resolve to a document moved during restoration.
        if (
          item._destroyed ||
          !item.document ||
          !item.view ||
          item.getPath() !== candidate ||
          !lumine.workspace.paneForItem(item)
        )
          continue;

        this.trackNotebookEditor(item);
        const editor = item.copy();
        this.trackNotebookEditor(editor);
        return editor;
      }
    }

    const editor = await registry.buildEditor(uri);
    this.trackNotebookEditor(editor);
    return editor;
  },

  async createNotebook({ signal } = {}, activation = this.disposables) {
    const checkCurrent = () => {
      signal?.throwIfAborted();
      if (!activation || activation.disposed || this.disposables !== activation) {
        throw new Error("Jupyter View is no longer active.");
      }
    };
    checkCurrent();
    const registry = this.getDocumentRegistry();
    const editor = await registry.buildEditor(null);
    try {
      checkCurrent();
    } catch (error) {
      editor.destroy();
      throw error;
    }
    this.trackNotebookEditor(editor);
    return editor;
  },

  async newNotebook() {
    const editor = await this.createNotebook();
    return lumine.workspace.open(editor);
  },

  toggle() {
    const notebook = this.getActiveNotebook();
    if (notebook) {
      lumine.workspace.toggle(notebook);
    } else {
      this.newNotebook();
    }
  },

  // Output operations
  clearOutput(event) {
    delegateToNotebook(this, "clearOutput", event);
  },
  clearAllOutputs(event) {
    delegateToNotebook(this, "clearAllOutputs", event);
  },

  // Cell insertion
  insertCellAbove(event) {
    delegateToNotebook(this, "insertCellAbove", event);
  },
  insertCellBelow(event) {
    delegateToNotebook(this, "insertCellBelow", event);
  },
  insertCellBelowAndEdit(event) {
    delegateToNotebook(this, "insertCellBelowAndEdit", event);
  },
  insertCellBelowAndExtendSelection(event) {
    delegateToNotebook(this, "insertCellBelowAndExtendSelection", event);
  },
  insertCellAboveAndExtendSelection(event) {
    delegateToNotebook(this, "insertCellAboveAndExtendSelection", event);
  },

  // Cell manipulation
  deleteCell(event) {
    delegateToNotebook(this, "deleteCell", event);
  },
  moveCellUp(event) {
    delegateToNotebook(this, "moveCellUp", event);
  },
  moveCellDown(event) {
    delegateToNotebook(this, "moveCellDown", event);
  },
  changeCellType(type, event) {
    delegateToNotebook(this, "changeCellType", event, false, type);
  },
  toggleCellOutput(event) {
    delegateToNotebook(this, "toggleCellOutput", event);
  },
  toggleCellInput(event) {
    delegateToNotebook(this, "toggleCellInput", event);
  },

  // Export functions
  exportToPython(event) {
    return delegateToNotebook(this, "exportToPython", event, false, event?.context?.window);
  },
  exportToHtml(event) {
    return delegateToNotebook(this, "exportToHtml", event, false, event?.context?.window);
  },

  // Mode switching (delegate to view)
  enterEditMode(event) {
    delegateToNotebook(this, "enterEditMode", event, true);
  },
  enterCommandMode(event) {
    if (this.shouldLetEscapeReduceCursors(event)) {
      event.abortKeyBinding();
      return;
    }
    delegateToNotebook(this, "enterCommandMode", event, true);
  },

  shouldLetEscapeReduceCursors(event) {
    const target = event?.target;
    const editorElement =
      target?.closest?.("lumine-text-editor.jupyter-cell-editor") ||
      (target?.matches?.("lumine-text-editor.jupyter-cell-editor") ? target : null);
    const editor = editorElement?.getModel?.();
    return (editor?.getCursors?.().length || 0) > 1;
  },

  // Navigation (delegate to view)
  focusPreviousCell(event) {
    delegateToNotebook(this, "focusPreviousCell", event, true);
  },
  focusNextCell(event) {
    delegateToNotebook(this, "focusNextCell", event, true);
  },
  focusFirstCell(event) {
    delegateToNotebook(this, "focusFirstCell", event, true);
  },
  focusLastCell(event) {
    delegateToNotebook(this, "focusLastCell", event, true);
  },
  selectPreviousCell(event) {
    delegateToNotebook(this, "selectPreviousCell", event, true);
  },
  selectNextCell(event) {
    delegateToNotebook(this, "selectNextCell", event, true);
  },

  // Save
  save(event) {
    delegateToNotebook(this, "save", event);
  },

  saveAs(event) {
    const notebook = notebookForEvent(this, event);
    if (notebook) {
      // Use Lumine's pane to show save dialog properly
      const pane = lumine.workspace.paneForItem(notebook);
      if (pane) {
        pane.saveItemAs(notebook);
      }
    }
  },

  // Undo/Redo notebook edits
  undoCellOperation(event) {
    delegateToNotebook(this, "undoCellOperation", event);
  },
  redoCellOperation(event) {
    delegateToNotebook(this, "redoCellOperation", event);
  },

  // Cut/Copy/Paste cells
  cutCell(event) {
    delegateToNotebook(this, "cutCell", event);
  },
  copyCell(event) {
    delegateToNotebook(this, "copyCell", event);
  },
  pasteCellBelow(event) {
    delegateToNotebook(this, "pasteCellBelow", event);
  },
  pasteCellAbove(event) {
    delegateToNotebook(this, "pasteCellAbove", event);
  },
  duplicateCell(event) {
    delegateToNotebook(this, "duplicateCell", event);
  },

  // Merge cells
  mergeCellBelow(event) {
    delegateToNotebook(this, "mergeCellBelow", event);
  },
};
