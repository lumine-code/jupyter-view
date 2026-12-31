const { CompositeDisposable, Disposable } = require("lumine");
const cellSource = require("../cells/cell-source");
const { inspectPrefix, languageForMagic } = require("../cells/cell-magic");
const {
  getGrammarForLanguage,
  getGrammarScopesForLanguage,
  getNotebookLanguage,
} = require("../document/notebook-language");

const noop = new Disposable(() => {});
const MAX_VIEWPORT_DEFERRALS = 5;

// rAF coalesces bursts into one update per paint, but an occluded window
// suspends its rAF queue entirely — a notebook the user cannot currently see
// would never reach the servers. The timer backstop keeps the sync moving;
// whichever fires first wins.
function nextFrame(callback) {
  let done = false;
  let frame, timer;
  const run = () => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    frame?.dispose();
    callback();
  };
  frame = lumine.views?.updateDocument?.(run);
  if (!done) timer = setTimeout(run, 50);
}

// Feeds the open notebooks to the language servers through ide's
// notebook bridge (`openNotebookDocument`). Nothing here speaks LSP: the hub
// owns the protocol, this package owns the notebook, and this file translates
// between their vocabularies. One NotebookLspBridge per document; the manager
// follows the registry. Content sync is not this file's job — the hub follows
// each cell's buffer on its own; what flows through here is structure.
class NotebookLspBridge {
  constructor(ide, host, document, onDispose) {
    this.ide = ide;
    // The main module: getNotebookEditors(document) and the tracked editors.
    this.host = host;
    this.document = document;
    this.onDispose = onDispose;
    this.bridge = null;
    this.disposed = false;
    this.updateScheduled = null;
    this.lintScheduled = null;
    this.lintTargetReady = false;
    this.subscribedEditors = new WeakSet();
    this.subscribedCellEditors = new WeakSet();
    this.liveCodeCells = new Set();
    this.magicLanguages = new WeakMap();
    this.subscriptions = new CompositeDisposable(
      this.document.onDidChange?.((event) => {
        if (!event?.affectsSource) return;
        if (
          this.bridge &&
          this.ide.supportsNotebookTextSources &&
          (event.reason === "cell-source" || event.reason === "cell-sources") &&
          event.cellIds?.length &&
          event.cellIds.every((id) => this.liveCodeCells.has(id))
        ) {
          // The primary buffer already reports these text changes to the hub.
          return;
        }
        this.scheduleUpdate();
      }) ?? noop,
      // A restored document registers before its content loads, so the bridge
      // can open against an empty cell list; the load completion is the only
      // signal that the real cells arrived.
      this.document.onDidLoad?.(() => this.scheduleUpdate()) ?? noop,
      this.document.onDidReload?.(() => this.scheduleUpdate()) ?? noop,
      this.document.onDidSave?.(() => {
        // The hub serializes calls. Publish the last cell list before its
        // save barrier even if an earlier projection is still pending.
        this.flushUpdate();
        this.bridge?.didSave();
      }) ?? noop,
      // Cell URIs embed the notebook's path, so a rename is a close and a
      // fresh open — which is also how servers expect it.
      this.document.onDidChangePath?.(() => this.reopen()) ?? noop,
      this.document.onDidDestroy?.(() => this.dispose()) ?? noop,
    );
    this.open();
  }

  open() {
    if (this.disposed || this.bridge) return;
    // An untitled notebook has no URI to give a server; onDidChangePath
    // reopens once the first save names it.
    if (!this.document.filePath) return;
    let cells;
    try {
      cells = this.buildCells();
    } catch (error) {
      this.suspendUnsupportedSource(error);
      return;
    }
    this.bridge = this.ide.openNotebookDocument({
      filePath: this.document.filePath,
      notebookType: "jupyter-notebook",
      cells,
      show: ({ cellId, range }) => this.revealCell(cellId, range),
      editorForCell: (cellId) => this.editorForCell(cellId),
    });
    this.requestLint();
    this.watchAttach(this.bridge?.attached);
  }

  // Adapter attach settles asynchronously — after sessions spawn, initialize
  // and accept the notebook — and the CLI linters' stand-down answer flips
  // exactly then, not at open. The nudge waits for each update's attach and
  // fires only when the serving-adapter set actually changed, so the CLI
  // route re-asks at the right moment and typing does not re-lint anything.
  watchAttach(attached, updating = false) {
    if (!attached?.then) return;
    const bridge = this.bridge;
    const token = updating ? (this.inFlight = {}) : null;
    const settle = (error) => {
      if (this.disposed || this.bridge !== bridge || !this.document.filePath) return;
      if (token) {
        if (token !== this.inFlight) return;
        this.inFlight = null;
        if (this.updateScheduled) {
          this.updateScheduled = null;
          this.scheduleUpdate();
        }
      }
      if (error) {
        if (error.name !== "AbortError" && !this.syncFailed) {
          this.syncFailed = true;
          lumine.notifications.addWarning("Notebook language services could not refresh", {
            detail: error.message || String(error),
          });
        }
        return;
      }
      this.syncFailed = false;
      const adapters = (this.ide.adaptersForNotebook?.(this.document.filePath) || [])
        .map((adapter) => adapter.id)
        .sort()
        .join(",");
      if (adapters === this.lastAdapters) return;
      this.lastAdapters = adapters;
      this.requestLint();
    };
    Promise.resolve(attached).then(() => settle(), settle);
  }

  reopen() {
    this.inFlight = null;
    this.updateScheduled = null;
    this.bridge?.dispose();
    this.bridge = null;
    this.open();
  }

  // The full ordered cell list, with every split view's live editor per code
  // cell. A cell whose editor etch has not built yet ships its model text; the
  // editor arrives through a later update via onDidChangeCellEditors.
  buildCells() {
    const editors = this.host.getNotebookEditors(this.document);
    for (const editor of editors) this.subscribeEditor(editor);
    const notebookLanguage = getNotebookLanguage(this.document.metadata || {});
    const defaultScope =
      this.document.metadata &&
      (getGrammarForLanguage(notebookLanguage)?.scopeName ||
        getGrammarScopesForLanguage(notebookLanguage)[0]);
    const liveCodeCells = new Set();
    let notebookScope = null;
    let legacyUnits = 0;
    const cells = (this.document.cells || []).map((cell) => {
      const kind = cell.type === "code" ? "code" : "markup";
      const cellEditors =
        kind === "code"
          ? editors.map((editor) => editor.getCellEditorById?.(cell.id)).filter(Boolean)
          : [];
      for (const cellEditor of cellEditors) this.subscribeCellEditor(cellEditor);
      const scopeName = cellEditors[0]?.getGrammar?.()?.scopeName;
      if (cellEditors.length) liveCodeCells.add(cell.id);
      const source = cellSource.forCell(cell);
      let language = cell.metadata?.vscode?.languageId;
      if (
        !language &&
        kind === "code" &&
        !cellEditors.length &&
        notebookLanguage === "python" &&
        typeof source.subtext === "function"
      ) {
        if (!this.magicLanguages.has(source)) {
          const magic = inspectPrefix(source).value;
          this.magicLanguages.set(source, magic ? languageForMagic(magic.name) : null);
        }
        language = this.magicLanguages.get(source);
      }
      const inferredScope =
        language && !cellEditors.length
          ? getGrammarForLanguage(language)?.scopeName || getGrammarScopesForLanguage(language)[0]
          : undefined;
      if (scopeName && !language && !notebookScope) notebookScope = scopeName;
      let text;
      if (!this.ide.supportsNotebookTextSources) {
        legacyUnits += source.length;
        if (legacyUnits > 32 * 1024 * 1024)
          throw new RangeError(
            "This IDE provider does not support notebook source snapshots. Language services are suspended for this notebook until its sources fit the 32 Mi UTF-16 compatibility budget or the provider is upgraded.",
          );
        text = source.toString();
      }
      return {
        id: cell.id,
        kind,
        editors: cellEditors,
        scopeName: scopeName ?? inferredScope,
        ...(this.ide.supportsNotebookTextSources ? { textSource: source } : { text }),
      };
    });
    // Sibling cells share the notebook's language, so an editor-less cell
    // borrows a sibling's scope rather than opening as plain text.
    for (const cell of cells)
      if (cell.kind === "code" && !cell.scopeName && !cell.editors.length) {
        cell.scopeName = defaultScope ?? notebookScope;
      }
    this.liveCodeCells = liveCodeCells;
    return cells;
  }

  suspendUnsupportedSource(error) {
    this.bridge?.dispose();
    this.bridge = null;
    if (!this.unsupportedSource)
      lumine.notifications.addWarning("Notebook language services are unavailable", {
        detail: error.message,
        persistent: true,
      });
    this.unsupportedSource = true;
    this.requestLint();
  }

  // Scrolling can construct and discard hundreds of fragment editors. A
  // closed split must also disappear from the hub's live editor references.
  editorLifetime(editor, observed) {
    if (!editor || observed.has(editor) || this.disposed) return;
    observed.add(editor);
    if (!editor.onDidDestroy) return this.subscriptions;
    const lifetime = new CompositeDisposable();
    this.subscriptions.add(lifetime);
    lifetime.add(
      editor.onDidDestroy(() => {
        this.subscriptions.remove(lifetime);
        lifetime.dispose();
        this.scheduleUpdate();
      }),
    );
    return lifetime;
  }

  subscribeEditor(editor) {
    const lifetime = this.editorLifetime(editor, this.subscribedEditors);
    if (!lifetime) return;
    const subscription = editor.onDidChangeCellEditors?.((change) => {
      // Only a newly mounted, inactive fragment may wait for its neighbors.
      // Removals have to release old diagnostic routes on the next flush.
      const passive = change?.editor && change.cellId !== editor.getActiveCell?.()?.id;
      this.scheduleUpdate(passive ? editor.view?.cellViewport : null);
    });
    if (subscription) lifetime.add(subscription);
    const activation = editor.onDidChangeActiveTextEditors?.(() => {
      if (this.updateScheduled?.viewport) this.scheduleUpdate();
    });
    if (activation) lifetime.add(activation);
    if (this.lintTargetReady) return;
    if (editor.getFileTextEditor?.()) {
      this.lintTargetReady = true;
      this.requestLint();
      return;
    }
    const readiness = editor.onDidChangeActiveTextEditors?.(() => {
      if (!editor.getFileTextEditor?.()) return;
      lifetime.remove(readiness);
      readiness.dispose();
      if (this.lintTargetReady) return;
      this.lintTargetReady = true;
      this.requestLint();
    });
    if (readiness) lifetime.add(readiness);
  }

  // A cell editor's grammar arrives asynchronously — text.plain until the
  // language package loads — and adapter matching reads the grammar, so the
  // resolution has to re-send the cells or the servers never attach.
  subscribeCellEditor(cellEditor) {
    const lifetime = this.editorLifetime(cellEditor, this.subscribedCellEditors);
    if (!lifetime) return;
    const subscription = cellEditor.onDidChangeGrammar?.(() => this.scheduleUpdate());
    if (subscription) lifetime.add(subscription);
  }

  // A split view opened after the bridge did brings its own cell editors.
  editorJoined(editor) {
    this.subscribeEditor(editor);
    this.scheduleUpdate();
  }

  scheduleUpdate(viewport = null) {
    if (this.disposed) return;
    if (this.updateScheduled) {
      // An edit, a change of focus or a second split takes priority.
      if (this.updateScheduled.viewport !== viewport) this.updateScheduled.viewport = null;
      return;
    }
    const token = { viewport };
    this.updateScheduled = token;
    // The full projection can be expensive. While the hub is still consuming
    // one, retain the need to refresh instead of queuing obsolete arrays.
    if (this.inFlight) return;
    let remaining = MAX_VIEWPORT_DEFERRALS;
    const publish = () => {
      if (this.disposed || this.updateScheduled !== token) return;
      if (remaining > 0 && token.viewport?.incoming.size && !token.viewport.inactive?.()) {
        remaining--;
        // The view registry drains new writes in the same frame. Leave its
        // current pass before scheduling the next bounded refresh.
        queueMicrotask(() => {
          if (!this.disposed && this.updateScheduled === token) nextFrame(publish);
        });
        return;
      }
      this.flushUpdate();
    };
    nextFrame(publish);
  }

  flushUpdate() {
    if (!this.updateScheduled || this.disposed) return;
    this.updateScheduled = null;
    try {
      if (!this.bridge) {
        this.open();
        return;
      }
      this.watchAttach(this.bridge.updateCells(this.buildCells()), true);
      this.unsupportedSource = false;
    } catch (error) {
      this.inFlight = null;
      this.suspendUnsupportedSource(error);
    }
  }

  revealCell(cellId, range) {
    const editor = this.host.getNotebookEditors(this.document)[0];
    const index = (this.document.cells || []).findIndex((cell) => cell.id === cellId);
    if (!editor || index < 0) return;
    const position = range?.[0] ? { row: range[0][0], column: range[0][1] } : undefined;
    return editor.revealCell?.(index, position);
  }

  editorForCell(cellId) {
    if (this.disposed || this.document.isDestroyed?.()) return null;
    const index =
      this.document.getCellIndexById?.(cellId) ??
      this.document.cells.findIndex((cell) => cell.id === cellId);
    if (index < 0 || this.document.cells[index]?.type !== "code") return null;
    for (const editor of this.host.getNotebookEditors(this.document)) {
      if (editor._destroyed) continue;
      const cellEditor = editor.getCellEditor?.(index + 1);
      if (cellEditor && !cellEditor.isDestroyed?.()) return cellEditor;
    }
    return null;
  }

  // Ask document linter providers for another pass after notebook coverage
  // changes, so their results reflect the currently available analysis.
  requestLint() {
    if (this.lintScheduled) return;
    const token = {};
    this.lintScheduled = token;
    nextFrame(() => {
      if (this.lintScheduled !== token) return;
      this.lintScheduled = null;
      void this.host.requestNotebookLint(this.document);
    });
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.bridge?.dispose();
    this.bridge = null;
    this.subscriptions.dispose();
    this.requestLint();
    this.onDispose?.();
  }
}

module.exports = { NotebookLspBridge };
