const { Emitter } = require("lumine");
const { LspBridgeManager } = require("../lib/lsp-bridge");
const main = require("../lib/main");

// The language-server bridge against fakes: a fake ide records the
// hub-bridge calls, fake documents speak the document-model event vocabulary.
// The contract under test is event names and payload shapes.

function fakeDocument({ filePath = null, cells = [] } = {}) {
  const emitter = new Emitter();
  return {
    filePath,
    cells,
    emitter,
    onDidChange: (fn) => emitter.on("did-change", fn),
    onDidLoad: (fn) => emitter.on("did-load", fn),
    onDidReload: (fn) => emitter.on("did-reload", fn),
    onDidSave: (fn) => emitter.on("did-save", fn),
    onDidChangePath: (fn) => emitter.on("did-change-path", fn),
    onDidDestroy: (fn) => emitter.on("did-destroy", fn),
  };
}

function fakeIde() {
  const opened = [];
  return {
    opened,
    adapters: [],
    adaptersForNotebook() {
      return this.adapters;
    },
    openNotebookDocument(descriptor) {
      const bridge = {
        descriptor,
        updates: [],
        saves: 0,
        disposed: false,
        attached: Promise.resolve(),
        updateCells(cells) {
          this.updates.push(cells);
          return Promise.resolve();
        },
        didSave() {
          this.saves++;
        },
        dispose() {
          this.disposed = true;
        },
      };
      opened.push(bridge);
      return bridge;
    },
  };
}

function fakeHost(documents = []) {
  const registryEmitter = new Emitter();
  const registry = {
    documents: [...documents],
    observeDocuments(callback) {
      for (const document of this.documents) callback(document);
      return registryEmitter.on("did-add-document", callback);
    },
    add(document) {
      this.documents.push(document);
      registryEmitter.emit("did-add-document", document);
    },
  };
  return {
    registry,
    getDocumentRegistry: () => registry,
    getNotebookEditors: () => [],
    requestNotebookLint: jasmine.createSpy("request notebook lint"),
  };
}

const flushFrame = () => new Promise((resolve) => requestAnimationFrame(() => resolve()));

describe("the language-server bridge", () => {
  let manager;

  afterEach(() => {
    manager?.dispose();
    manager = null;
  });

  it("passes snapshot metadata to capable providers without materializing sources", () => {
    const source = {
      length: 512 * 1024 * 1024,
      toString: jasmine.createSpy("whole cell").and.throwError("must not read"),
    };
    const document = fakeDocument({
      filePath: "C:\\proj\\large.ipynb",
      cells: [{ id: "large", type: "code", getSourceSnapshot: () => source }],
    });
    const ide = fakeIde();
    ide.supportsNotebookTextSources = true;
    manager = new LspBridgeManager(ide, fakeHost([document]));
    expect(ide.opened[0].descriptor.cells[0].textSource).toBe(source);
    expect(source.toString).not.toHaveBeenCalled();
  });

  it("suspends legacy providers before oversized reads and recovers after shrinking", async () => {
    const source = {
      length: 512 * 1024 * 1024,
      toString: jasmine.createSpy("whole cell").and.throwError("must not read"),
    };
    const document = fakeDocument({
      filePath: "C:\\proj\\legacy.ipynb",
      cells: [{ id: "large", type: "code", getSourceSnapshot: () => source }],
    });
    const ide = fakeIde();
    spyOn(lumine.notifications, "addWarning");
    manager = new LspBridgeManager(ide, fakeHost([document]));
    expect(ide.opened.length).toBe(0);
    expect(source.toString).not.toHaveBeenCalled();
    document.cells = [{ id: "large", type: "code", source: "😀\r\n" }];
    document.emitter.emit("did-change", { affectsSource: true });
    await flushFrame();
    expect(ide.opened[0].descriptor.cells[0].text).toBe("😀\r\n");
  });

  it("opens pre-existing and later documents, and skips untitled ones", () => {
    const untitled = fakeDocument({ filePath: null });
    const host = fakeHost([fakeDocument({ filePath: "C:\\proj\\a.ipynb" }), untitled]);
    const ide = fakeIde();
    manager = new LspBridgeManager(ide, host);

    // The untitled document produced no hub call.
    expect(ide.opened.length).toBe(1);
    expect(ide.opened[0].descriptor.filePath).toBe("C:\\proj\\a.ipynb");

    host.registry.add(fakeDocument({ filePath: "C:\\proj\\b.ipynb" }));
    expect(ide.opened.length).toBe(2);

    // The untitled notebook attaches once its first save names it.
    untitled.filePath = "C:\\proj\\c.ipynb";
    untitled.emitter.emit("did-change-path", untitled.filePath);
    expect(ide.opened.length).toBe(3);
  });

  it("translates document events into hub-bridge calls", async () => {
    const cells = [
      { id: "c1", type: "code", source: "x = 1\n" },
      { id: "m1", type: "markdown", source: "# hi\n" },
      { id: "r1", type: "raw", source: "raw\n" },
    ];
    const document = fakeDocument({ filePath: "C:\\proj\\nb.ipynb", cells });
    const host = fakeHost([document]);
    const ide = fakeIde();
    manager = new LspBridgeManager(ide, host);
    const bridge = ide.opened[0];

    // The descriptor carries the full list: code as code, markdown and raw as
    // markup, model text standing in while no editor exists.
    expect(bridge.descriptor.cells.map((cell) => cell.kind)).toEqual(["code", "markup", "markup"]);
    expect(bridge.descriptor.cells[0].text).toBe("x = 1\n");

    document.emitter.emit("did-change", { affectsSource: true });
    // A runtime-only event schedules nothing.
    document.emitter.emit("did-change", { affectsSource: false, category: "runtime" });
    await flushFrame();
    expect(bridge.updates.length).toBe(1);

    // Coalescing: a burst of structural events is one reconciliation.
    document.emitter.emit("did-change", { affectsSource: true });
    document.emitter.emit("did-change", { affectsSource: true });
    document.emitter.emit("did-reload");
    await flushFrame();
    expect(bridge.updates.length).toBe(2);

    document.emitter.emit("did-save");
    expect(bridge.saves).toBe(1);

    // A path change is a dispose and a fresh open under the new URI.
    document.filePath = "C:\\proj\\renamed.ipynb";
    document.emitter.emit("did-change-path", document.filePath);
    expect(bridge.disposed).toBe(true);
    expect(ide.opened.length).toBe(2);
    expect(ide.opened[1].descriptor.filePath).toBe("C:\\proj\\renamed.ipynb");

    document.emitter.emit("did-destroy");
    expect(ide.opened[1].disposed).toBe(true);
  });

  it("returns notebook revelation for server-initiated shows", () => {
    const cells = [
      { id: "m1", type: "markdown", source: "" },
      { id: "c1", type: "code", source: "x\n" },
    ];
    const document = fakeDocument({ filePath: "C:\\proj\\nb.ipynb", cells });
    const host = fakeHost([document]);
    const revealed = [];
    const revelation = Promise.resolve();
    host.getNotebookEditors = () => [
      {
        getCellEditorById: () => null,
        onDidChangeCellEditors: () => ({ dispose() {} }),
        revealCell: (index, position) => {
          revealed.push({ index, position });
          return revelation;
        },
      },
    ];
    const ide = fakeIde();
    manager = new LspBridgeManager(ide, host);

    const result = ide.opened[0].descriptor.show({
      cellId: "c1",
      range: [
        [2, 4],
        [2, 9],
      ],
    });
    expect(revealed).toEqual([{ index: 1, position: { row: 2, column: 4 } }]);
    expect(result).toBe(revelation);
  });

  it("supplies a notebook code editor on demand for workspace edits without revealing it", () => {
    const document = fakeDocument({
      filePath: "C:\\proj\\nb.ipynb",
      cells: [
        { id: "note", type: "markdown", source: "# Introduction" },
        { id: "code", type: "code", source: "x" },
      ],
    });
    const host = fakeHost([document]);
    const editor = {};
    const getCellEditor = jasmine.createSpy("open cell editor").and.returnValue(editor);
    const revealCell = jasmine.createSpy("reveal cell");
    host.getNotebookEditors = () => [{ getCellEditor, revealCell }];
    const ide = fakeIde();
    manager = new LspBridgeManager(ide, host);
    const { editorForCell } = ide.opened[0].descriptor;

    expect(getCellEditor).not.toHaveBeenCalled();
    expect(editorForCell("note")).toBeNull();
    expect(editorForCell("missing")).toBeNull();
    expect(editorForCell("code")).toBe(editor);
    expect(getCellEditor).toHaveBeenCalledOnceWith(2);
    expect(revealCell).not.toHaveBeenCalled();
  });

  it("syncs the cells a restored document loads after the bridge opened", async () => {
    // A restored document registers before its async load completes; the
    // bridge opens against an empty cell list and must hear the load.
    const document = fakeDocument({ filePath: "C:\\proj\\nb.ipynb", cells: [] });
    const host = fakeHost([document]);
    const ide = fakeIde();
    manager = new LspBridgeManager(ide, host);
    const bridge = ide.opened[0];
    expect(bridge.descriptor.cells).toEqual([]);

    document.cells = [{ id: "c1", type: "code", source: "import os\n" }];
    document.emitter.emit("did-load");
    await flushFrame();
    expect(bridge.updates.length).toBe(1);
    expect(bridge.updates[0].map((cell) => cell.text)).toEqual(["import os\n"]);
  });

  it("re-sends the cells when a cell editor's grammar resolves late", async () => {
    const cells = [{ id: "c1", type: "code", source: "a\n" }];
    const document = fakeDocument({ filePath: "C:\\proj\\nb.ipynb", cells });
    const host = fakeHost([document]);
    const grammarEmitter = new Emitter();
    let scopeName = null;
    const cellEditor = {
      getGrammar: () => (scopeName ? { scopeName } : null),
      onDidChangeGrammar: (fn) => grammarEmitter.on("did-change-grammar", fn),
    };
    host.getNotebookEditors = () => [
      {
        getCellEditorById: () => cellEditor,
        onDidChangeCellEditors: () => ({ dispose() {} }),
      },
    ];
    const ide = fakeIde();
    manager = new LspBridgeManager(ide, host);
    expect(ide.opened[0].descriptor.cells[0].scopeName ?? null).toBeNull();

    scopeName = "source.python.ipy";
    grammarEmitter.emit("did-change-grammar");
    await flushFrame();
    expect(ide.opened[0].updates.length).toBe(1);
    expect(ide.opened[0].updates[0][0].scopeName).toBe("source.python.ipy");
  });

  it("reconciles model-only text changes and lets live buffers synchronize their own edits", async () => {
    const document = fakeDocument({
      filePath: "C:\\proj\\nb.ipynb",
      cells: [
        { id: "live", type: "code", source: "x" },
        { id: "deferred", type: "code", source: "y" },
      ],
    });
    const host = fakeHost([document]);
    const cellEditor = { getGrammar: () => ({ scopeName: "source.python" }) };
    host.getNotebookEditors = () => [
      {
        getCellEditorById: (id) => (id === "live" ? cellEditor : null),
      },
    ];
    const ide = fakeIde();
    ide.supportsNotebookTextSources = true;
    manager = new LspBridgeManager(ide, host);
    const bridge = ide.opened[0];

    const change = (id) =>
      document.emitter.emit("did-change", {
        affectsSource: true,
        reason: "cell-source",
        cellIds: [id],
      });
    change("live");
    await flushFrame();
    expect(bridge.updates).toEqual([]);

    document.cells[1].source = "changed";
    change("deferred");
    await flushFrame();
    expect(bridge.updates.length).toBe(1);
    expect(bridge.updates[0][1].textSource.toString()).toBe("changed");
  });

  it("nudges the CLI linters only when the attach settles on a changed adapter set", async () => {
    const document = fakeDocument({ filePath: "C:\\proj\\nb.ipynb", cells: [] });
    const host = fakeHost([document]);
    const ide = fakeIde();
    const lints = host.requestNotebookLint;
    manager = new LspBridgeManager(ide, host);
    await flushFrame();
    await flushFrame();
    const baseline = lints.calls.count();

    // An update whose attach leaves the adapter set unchanged lints nothing —
    // this is every keystroke.
    document.emitter.emit("did-change", { affectsSource: true });
    await flushFrame();
    await flushFrame();
    expect(lints.calls.count()).toBe(baseline);

    // A server accepting the notebook changes the available analysis and asks
    // document linter providers for another pass.
    ide.adapters = [{ id: "ide-ruff" }];
    document.emitter.emit("did-change", { affectsSource: true });
    await flushFrame();
    await flushFrame();
    expect(lints.calls.count()).toBe(baseline + 1);
    expect(lints.calls.mostRecent().args).toEqual([document]);
  });

  it("retries the lint nudge once when a notebook's backing editor becomes available", async () => {
    const document = fakeDocument({ filePath: "C:\\proj\\nb.ipynb" });
    const host = fakeHost([document]);
    const events = new Emitter();
    let backingEditor;
    const item = {
      getFileTextEditor: () => backingEditor,
      onDidChangeActiveTextEditors: (callback) => events.on("did-change-editors", callback),
    };
    host.getNotebookEditors = () => [item];
    manager = new LspBridgeManager(fakeIde(), host);
    await flushFrame();
    await flushFrame();
    host.requestNotebookLint.calls.reset();

    events.emit("did-change-editors");
    await flushFrame();
    expect(host.requestNotebookLint).not.toHaveBeenCalled();

    backingEditor = {};
    events.emit("did-change-editors");
    await flushFrame();
    events.emit("did-change-editors");
    await flushFrame();
    expect(host.requestNotebookLint).toHaveBeenCalledOnceWith(document);
  });

  it("borrows a sibling's grammar scope for a cell whose editor is not built", () => {
    const cells = [
      { id: "c1", type: "code", source: "a\n" },
      { id: "c2", type: "code", source: "b\n" },
    ];
    const document = fakeDocument({ filePath: "C:\\proj\\nb.ipynb", cells });
    const host = fakeHost([document]);
    const editorForC1 = { getGrammar: () => ({ scopeName: "source.python.ipy" }) };
    host.getNotebookEditors = () => [
      {
        getCellEditorById: (id) => (id === "c1" ? editorForC1 : null),
        onDidChangeCellEditors: () => ({ dispose() {} }),
      },
    ];
    const ide = fakeIde();
    manager = new LspBridgeManager(ide, host);

    const described = ide.opened[0].descriptor.cells;
    expect(described[0].scopeName).toBe("source.python.ipy");
    expect(described[1].scopeName).toBe("source.python.ipy");
    expect(described[1].editors).toEqual([]);
    expect(described[1].text).toBe("b\n");
  });
});

describe("the notebook lint service consumption", () => {
  let owner;

  beforeEach(async () => {
    owner = (await lumine.packages.activatePackage("jupyter-view")).mainModule;
  });

  afterEach(async () => {
    await lumine.packages.deactivatePackage("jupyter-view");
  });

  it("targets the owned backing editor and cancels work when providers are replaced", async () => {
    const document = { isDestroyed: () => false };
    const backingEditor = { isDestroyed: () => false };
    const pending = Promise.withResolvers();
    const older = { lintEditor: jasmine.createSpy("old lint").and.returnValue(pending.promise) };
    const replacement = { lintEditor: jasmine.createSpy("new lint").and.resolveTo() };
    const currentEditors = spyOn(owner, "getNotebookEditors").and.returnValue([
      { getFileTextEditor: () => null },
      { getFileTextEditor: () => backingEditor },
    ]);
    const oldLease = owner.consumeLinterLint(older);
    const linting = owner.requestNotebookLint(document);
    const { signal } = older.lintEditor.calls.mostRecent().args[1];
    expect(currentEditors).toHaveBeenCalledOnceWith(document);
    expect(older.lintEditor).toHaveBeenCalledOnceWith(backingEditor, { signal });

    const currentLease = owner.consumeLinterLint(replacement);
    expect(signal.aborted).toBeTrue();
    oldLease.dispose();
    pending.resolve();
    await linting;
    await owner.requestNotebookLint(document);
    expect(replacement.lintEditor).toHaveBeenCalledTimes(1);
    const [target, options] = replacement.lintEditor.calls.mostRecent().args;
    expect(target).toBe(backingEditor);
    expect(options.signal.aborted).toBeFalse();

    currentLease.dispose();
    await owner.requestNotebookLint(document);
    expect(replacement.lintEditor).toHaveBeenCalledTimes(1);
  });
});

describe("the ide service consumption", () => {
  afterEach(() => {
    main.teardownLspBridge();
    main.ide = null;
    lumine.config.unset("jupyter-view.lsp.enabled");
  });

  it("bridges while the service is present and stands down when it goes", () => {
    const disposable = main.consumeIde(fakeIde());
    expect(main.lspBridgeManager).toBeDefined();
    disposable.dispose();
    expect(main.lspBridgeManager).toBeNull();
  });

  it("honours the lsp.enabled setting as the off switch", () => {
    lumine.config.set("jupyter-view.lsp.enabled", false);
    const disposable = main.consumeIde(fakeIde());
    expect(main.lspBridgeManager || null).toBeNull();
    // Flipping it back on connects with the stashed service; the config
    // observer wiring itself lives in activate().
    lumine.config.set("jupyter-view.lsp.enabled", true);
    main.setupLspBridge();
    expect(main.lspBridgeManager).toBeDefined();
    disposable.dispose();
  });

  it("announces a restored editor to the bridge when its document attaches", () => {
    // Deserialized pane items are tracked while their document is still null;
    // the announcement has to wait for the attach or the bridge never joins
    // the editor to its document.
    class JupyterNotebookEditor {
      constructor() {
        this.emitter = new Emitter();
        this.document = null;
      }
      onDidDestroy() {
        return { dispose() {} };
      }
      onDidAttachDocument(fn) {
        return this.emitter.on("did-attach-document", fn);
      }
    }
    const editor = new JupyterNotebookEditor();
    const tracked = [];
    const previousEditors = main.notebookEditors;
    const previousManager = main.lspBridgeManager;
    main.notebookEditors = new Set();
    main.lspBridgeManager = { editorTracked: (joined) => tracked.push(joined) };
    try {
      main.trackNotebookEditor(editor);
      expect(tracked).toEqual([]);
      editor.document = {};
      editor.emitter.emit("did-attach-document", editor.document);
      expect(tracked).toEqual([editor]);
    } finally {
      main.notebookEditors = previousEditors;
      main.lspBridgeManager = previousManager;
    }
  });

  it("opens a cell location by revealing the addressed cell", async () => {
    const item = {
      revealCell: jasmine.createSpy("revealCell"),
      document: { cells: [{ id: "a" }, { id: "b" }] },
    };
    spyOn(main, "openNotebook").and.returnValue(Promise.resolve(item));

    await main.openCell(
      { notebookPath: "C:\\proj\\nb.ipynb", cellId: "b" },
      { initialLine: 3, initialColumn: 1 },
    );

    expect(main.openNotebook).toHaveBeenCalledWith("C:\\proj\\nb.ipynb");
    expect(item.revealCell).toHaveBeenCalledWith(1, { row: 3, column: 1 });
  });
});
