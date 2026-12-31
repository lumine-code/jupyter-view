const { describe, afterEach, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { Emitter } = require("lumine");
const { LspBridgeManager } = require("../../lib/integrations/lsp-bridge");
const main = require("../../lib/main");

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

function fakeHost(t, documents = []) {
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
    requestNotebookLint: t.mock.fn(),
  };
}

const flushFrame = () => new Promise((resolve) => requestAnimationFrame(() => resolve()));

describe("the language-server bridge", () => {
  let manager;

  afterEach(() => {
    manager?.dispose();
    manager = null;
  });

  it("passes snapshot metadata to capable providers without materializing sources", (t) => {
    const source = {
      length: 512 * 1024 * 1024,
      toString: t.mock.fn(() => {
        throw new Error("must not read");
      }),
    };
    const document = fakeDocument({
      filePath: "C:\\proj\\large.ipynb",
      cells: [{ id: "large", type: "code", getSourceSnapshot: () => source }],
    });
    const ide = fakeIde();
    ide.supportsNotebookTextSources = true;
    manager = new LspBridgeManager(ide, fakeHost(t, [document]));
    assert.equal(ide.opened[0].descriptor.cells[0].textSource, source);
    assert.equal(source.toString.mock.callCount(), 0);
  });

  it("suspends legacy providers before oversized reads and recovers after shrinking", async (t) => {
    const source = {
      length: 512 * 1024 * 1024,
      toString: t.mock.fn(() => {
        throw new Error("must not read");
      }),
    };
    const document = fakeDocument({
      filePath: "C:\\proj\\legacy.ipynb",
      cells: [{ id: "large", type: "code", getSourceSnapshot: () => source }],
    });
    const ide = fakeIde();
    t.mock.method(lumine.notifications, "addWarning", () => {});
    manager = new LspBridgeManager(ide, fakeHost(t, [document]));
    assert.equal(ide.opened.length, 0);
    assert.equal(source.toString.mock.callCount(), 0);
    document.cells = [{ id: "large", type: "code", source: "😀\r\n" }];
    document.emitter.emit("did-change", { affectsSource: true });
    await flushFrame();
    assert.equal(ide.opened[0].descriptor.cells[0].text, "😀\r\n");
  });

  it("opens pre-existing and later documents, and skips untitled ones", (t) => {
    const untitled = fakeDocument({ filePath: null });
    const host = fakeHost(t, [fakeDocument({ filePath: "C:\\proj\\a.ipynb" }), untitled]);
    const ide = fakeIde();
    manager = new LspBridgeManager(ide, host);

    // The untitled document produced no hub call.
    assert.equal(ide.opened.length, 1);
    assert.equal(ide.opened[0].descriptor.filePath, "C:\\proj\\a.ipynb");

    host.registry.add(fakeDocument({ filePath: "C:\\proj\\b.ipynb" }));
    assert.equal(ide.opened.length, 2);

    // The untitled notebook attaches once its first save names it.
    untitled.filePath = "C:\\proj\\c.ipynb";
    untitled.emitter.emit("did-change-path", untitled.filePath);
    assert.equal(ide.opened.length, 3);
  });

  it("translates document events into hub-bridge calls", async (t) => {
    const cells = [
      { id: "c1", type: "code", source: "x = 1\n" },
      { id: "m1", type: "markdown", source: "# hi\n" },
      { id: "r1", type: "raw", source: "raw\n" },
    ];
    const document = fakeDocument({ filePath: "C:\\proj\\nb.ipynb", cells });
    const host = fakeHost(t, [document]);
    const ide = fakeIde();
    manager = new LspBridgeManager(ide, host);
    const bridge = ide.opened[0];

    // The descriptor carries the full list: code as code, markdown and raw as
    // markup, model text standing in while no editor exists.
    assert.deepEqual(
      bridge.descriptor.cells.map((cell) => cell.kind),
      ["code", "markup", "markup"],
    );
    assert.equal(bridge.descriptor.cells[0].text, "x = 1\n");

    document.emitter.emit("did-change", { affectsSource: true });
    // A runtime-only event schedules nothing.
    document.emitter.emit("did-change", { affectsSource: false, category: "runtime" });
    await flushFrame();
    assert.equal(bridge.updates.length, 1);

    // Coalescing: a burst of structural events is one reconciliation.
    document.emitter.emit("did-change", { affectsSource: true });
    document.emitter.emit("did-change", { affectsSource: true });
    document.emitter.emit("did-reload");
    await flushFrame();
    assert.equal(bridge.updates.length, 2);

    document.emitter.emit("did-save");
    assert.equal(bridge.saves, 1);

    // A path change is a dispose and a fresh open under the new URI.
    document.filePath = "C:\\proj\\renamed.ipynb";
    document.emitter.emit("did-change-path", document.filePath);
    assert.equal(bridge.disposed, true);
    assert.equal(ide.opened.length, 2);
    assert.equal(ide.opened[1].descriptor.filePath, "C:\\proj\\renamed.ipynb");

    document.emitter.emit("did-destroy");
    assert.equal(ide.opened[1].disposed, true);
  });

  it("returns notebook revelation for server-initiated shows", (t) => {
    const cells = [
      { id: "m1", type: "markdown", source: "" },
      { id: "c1", type: "code", source: "x\n" },
    ];
    const document = fakeDocument({ filePath: "C:\\proj\\nb.ipynb", cells });
    const host = fakeHost(t, [document]);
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
    assert.deepEqual(revealed, [{ index: 1, position: { row: 2, column: 4 } }]);
    assert.equal(result, revelation);
  });

  it("supplies a notebook code editor on demand for workspace edits without revealing it", (t) => {
    const document = fakeDocument({
      filePath: "C:\\proj\\nb.ipynb",
      cells: [
        { id: "note", type: "markdown", source: "# Introduction" },
        { id: "code", type: "code", source: "x" },
      ],
    });
    const host = fakeHost(t, [document]);
    const editor = {};
    const getCellEditor = t.mock.fn(() => editor);
    const revealCell = t.mock.fn();
    host.getNotebookEditors = () => [{ getCellEditor, revealCell }];
    const ide = fakeIde();
    manager = new LspBridgeManager(ide, host);
    const { editorForCell } = ide.opened[0].descriptor;

    assert.equal(getCellEditor.mock.callCount(), 0);
    assert.equal(editorForCell("note"), null);
    assert.equal(editorForCell("missing"), null);
    assert.equal(editorForCell("code"), editor);
    assert.deepEqual(globalThis.callArgs(getCellEditor), [[2]]);
    assert.equal(revealCell.mock.callCount(), 0);
  });

  it("syncs the cells a restored document loads after the bridge opened", async (t) => {
    // A restored document registers before its async load completes; the
    // bridge opens against an empty cell list and must hear the load.
    const document = fakeDocument({ filePath: "C:\\proj\\nb.ipynb", cells: [] });
    const host = fakeHost(t, [document]);
    const ide = fakeIde();
    manager = new LspBridgeManager(ide, host);
    const bridge = ide.opened[0];
    assert.deepEqual(bridge.descriptor.cells, []);

    document.cells = [{ id: "c1", type: "code", source: "import os\n" }];
    document.emitter.emit("did-load");
    await flushFrame();
    assert.equal(bridge.updates.length, 1);
    assert.deepEqual(
      bridge.updates[0].map((cell) => cell.text),
      ["import os\n"],
    );
  });

  it("re-sends the cells when a cell editor's grammar resolves late", async (t) => {
    const cells = [{ id: "c1", type: "code", source: "a\n" }];
    const document = fakeDocument({ filePath: "C:\\proj\\nb.ipynb", cells });
    const host = fakeHost(t, [document]);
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
    assert.equal(ide.opened[0].descriptor.cells[0].scopeName ?? null, null);

    scopeName = "source.python.ipy";
    grammarEmitter.emit("did-change-grammar");
    await flushFrame();
    assert.equal(ide.opened[0].updates.length, 1);
    assert.equal(ide.opened[0].updates[0][0].scopeName, "source.python.ipy");
  });

  it("reconciles model-only text changes and lets live buffers synchronize their own edits", async (t) => {
    const document = fakeDocument({
      filePath: "C:\\proj\\nb.ipynb",
      cells: [
        { id: "live", type: "code", source: "x" },
        { id: "deferred", type: "code", source: "y" },
      ],
    });
    const host = fakeHost(t, [document]);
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
    assert.deepEqual(bridge.updates, []);

    document.cells[1].source = "changed";
    change("deferred");
    await flushFrame();
    assert.equal(bridge.updates.length, 1);
    assert.equal(bridge.updates[0][1].textSource.toString(), "changed");
  });

  it("keeps the newest pending projection and sends it before the save barrier", async (t) => {
    const cell = { id: "c", type: "code", source: "initial" };
    const document = fakeDocument({ filePath: "cells.ipynb", cells: [cell] });
    const host = fakeHost(t, [document]);
    const ide = fakeIde();
    manager = new LspBridgeManager(ide, host);
    const bridge = ide.opened[0];
    const calls = [];
    const pending = Promise.withResolvers();
    const saving = Promise.withResolvers();
    bridge.updateCells = ([{ text }]) => {
      calls.push(text);
      if (text === "first") return pending.promise;
      if (text === "slow") return saving.promise;
      return Promise.resolve();
    };
    bridge.didSave = () => calls.push("did-save");
    const change = (text) => {
      cell.source = text;
      document.emitter.emit("did-change", {
        affectsSource: true,
        reason: "cell-source",
        cellIds: ["c"],
      });
    };
    for (const value of ["first", "second", "third", "fourth"]) {
      change(value);
      await flushFrame();
    }
    assert.deepEqual(calls, ["first"]);
    pending.resolve();
    await globalThis.waitForFrames(() => calls.length >= 2);
    assert.deepEqual(calls, ["first", "fourth"]);
    change("slow");
    await flushFrame();
    change("saved");
    document.emitter.emit("did-save");
    assert.deepEqual(calls, ["first", "fourth", "slow", "saved", "did-save"]);
    saving.resolve();
    await flushFrame();
    assert.equal(calls.length, 5);
  });

  it("batches passive cell arrivals but prioritizes activation, edits, removal and save", async (t) => {
    const cells = Array.from({ length: 10 }, (_, i) => ({
      id: String(i),
      type: "code",
      source: "value " + i,
    }));
    const document = fakeDocument({ filePath: "cells.ipynb", cells });
    const host = fakeHost(t, [document]);
    const ide = fakeIde();
    const events = new Emitter();
    t.after(() => events.dispose());
    const incoming = new Set(cells);
    const editors = new Map();
    const notebook = {
      view: { cellViewport: { incoming } },
      getActiveCell: () => cells[0],
      getCellEditorById: (id) => editors.get(id),
      onDidChangeCellEditors: (fn) => events.on("editors", fn),
      onDidChangeActiveTextEditors: (fn) => events.on("active", fn),
    };
    const arrive = (index) => {
      const { id } = cells[index];
      const editor = { getGrammar: () => ({ scopeName: "source.python" }) };
      editors.set(id, editor);
      incoming.delete(cells[index]);
      events.emit("editors", { cellId: id, editor });
    };
    host.getNotebookEditors = () => [notebook];
    arrive(0);
    manager = new LspBridgeManager(ide, host);
    const bridge = ide.opened[0];
    arrive(1);
    await flushFrame();
    arrive(2);
    await flushFrame();
    assert.equal(bridge.updates.length, 0, "no full projection per incoming editor");
    events.emit("active");
    await flushFrame();
    assert.equal(bridge.updates.length, 1);
    assert.ok(bridge.updates[0][2].editors[0] === editors.get("2"), "included the latest editor");
    arrive(3);
    cells[3].source = "new source";
    document.emitter.emit("did-change", {
      affectsSource: true,
      reason: "cell-source",
      cellIds: ["3"],
    });
    await flushFrame();
    assert.equal(bridge.updates[1][3].text, "new source");
    arrive(4);
    editors.delete("1");
    events.emit("editors", { cellId: "1", editor: null });
    await flushFrame();
    assert.deepEqual(bridge.updates[2][1].editors, []);
    arrive(5);
    document.emitter.emit("did-save");
    assert.equal(bridge.saves, 1);
    assert.ok(bridge.updates[3][5].editors[0] === editors.get("5"), "saved the pending list");
    await flushFrame();
    assert.equal(bridge.updates.length, 4);
    arrive(6);
    await globalThis.waitForFrames(() => bridge.updates.length === 5);
    assert.ok(incoming.size > 0, "a long burst cannot postpone synchronization indefinitely");
    arrive(7);
    incoming.clear();
    await flushFrame();
    assert.equal(bridge.updates.length, 6);
  });

  it("releases closed cells and splits without waiting for another edit", async (t) => {
    const cell = { id: "c", type: "code", source: "value" };
    const document = fakeDocument({ filePath: "cells.ipynb", cells: [cell] });
    const host = fakeHost(t, [document]);
    const ide = fakeIde();
    const fragment = () => {
      const events = new Emitter();
      t.after(() => events.dispose());
      return {
        events,
        onDidChangeGrammar: (fn) => events.on("grammar", fn),
        onDidDestroy: (fn) => events.on("destroy", fn),
        getGrammar: () => ({ scopeName: "source.python" }),
      };
    };
    const makeSplit = () => {
      const events = new Emitter();
      t.after(() => events.dispose());
      return {
        events,
        cell: fragment(),
        getCellEditorById() {
          return this.cell;
        },
        onDidChangeCellEditors: (fn) => events.on("editors", fn),
        onDidDestroy: (fn) => events.on("destroy", fn),
      };
    };
    const left = makeSplit();
    const right = makeSplit();
    const splits = [left, right];
    host.getNotebookEditors = () => splits;
    manager = new LspBridgeManager(ide, host);
    const bridge = ide.opened[0];
    assert.deepEqual(bridge.descriptor.cells[0].editors, [left.cell, right.cell]);
    const width = () => manager.bridges.get(document).subscriptions.disposables.size;
    const size = width();
    for (let i = 0; i < 5; i++) {
      const previous = left.cell;
      left.cell = fragment();
      previous.events.emit("destroy");
      left.events.emit("editors");
      await flushFrame();
      assert.equal(previous.events.listenerCountForEventName("grammar"), 0);
      assert.equal(width(), size);
      assert.deepEqual(bridge.updates.at(-1)[0].editors, [left.cell, right.cell]);
    }
    splits.pop();
    right.events.emit("destroy");
    right.cell.events.emit("destroy");
    await flushFrame();
    assert.equal(right.events.listenerCountForEventName("editors"), 0);
    assert.deepEqual(bridge.updates.at(-1)[0].editors, [left.cell]);
    const count = bridge.updates.length;
    right.cell.events.emit("grammar");
    right.events.emit("editors");
    await flushFrame();
    assert.equal(bridge.updates.length, count);
  });

  it("retires a failed projection on rename and retries after a live rejection", async (t) => {
    const document = fakeDocument({ filePath: "old.ipynb" });
    const ide = fakeIde();
    const warning = t.mock.method(lumine.notifications, "addWarning", () => {});
    manager = new LspBridgeManager(ide, fakeHost(t, [document]));
    const slow = Promise.withResolvers();
    ide.opened[0].updateCells = () => slow.promise;
    document.emitter.emit("did-change", { affectsSource: true });
    await flushFrame();
    document.filePath = "new.ipynb";
    document.emitter.emit("did-change-path");
    slow.reject(new Error("Retired"));
    await globalThis.flushMicrotasks();
    assert.equal(warning.mock.callCount(), 0);
    const current = ide.opened[1];
    const update = t.mock.method(current, "updateCells", async () => {
      throw new Error("Offline");
    });
    document.emitter.emit("did-change", { affectsSource: true });
    await flushFrame();
    await globalThis.flushMicrotasks();
    assert.equal(warning.mock.callCount(), 1);
    assert.equal(warning.mock.calls[0].arguments[1].detail, "Offline");
    update.mock.restore();
    document.emitter.emit("did-change", { affectsSource: true });
    await flushFrame();
    assert.equal(current.updates.length, 1);
  });

  it("nudges the CLI linters only when the attach settles on a changed adapter set", async (t) => {
    const document = fakeDocument({ filePath: "C:\\proj\\nb.ipynb", cells: [] });
    const host = fakeHost(t, [document]);
    const ide = fakeIde();
    const lints = host.requestNotebookLint;
    manager = new LspBridgeManager(ide, host);
    await flushFrame();
    await flushFrame();
    const baseline = lints.mock.callCount();

    // An update whose attach leaves the adapter set unchanged lints nothing —
    // this is every keystroke.
    document.emitter.emit("did-change", { affectsSource: true });
    await flushFrame();
    await flushFrame();
    assert.equal(lints.mock.callCount(), baseline);

    // A server accepting the notebook changes the available analysis and asks
    // document linter providers for another pass.
    ide.adapters = [{ id: "ide-ruff" }];
    document.emitter.emit("did-change", { affectsSource: true });
    await flushFrame();
    await flushFrame();
    assert.equal(lints.mock.callCount(), baseline + 1);
    assert.deepEqual(lints.mock.calls.at(-1).arguments, [document]);
  });

  it("retries the lint nudge once when a notebook's backing editor becomes available", async (t) => {
    const document = fakeDocument({ filePath: "C:\\proj\\nb.ipynb" });
    const host = fakeHost(t, [document]);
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
    host.requestNotebookLint.mock.resetCalls();

    events.emit("did-change-editors");
    await flushFrame();
    assert.equal(host.requestNotebookLint.mock.callCount(), 0);

    backingEditor = {};
    events.emit("did-change-editors");
    await flushFrame();
    events.emit("did-change-editors");
    await flushFrame();
    assert.deepEqual(globalThis.callArgs(host.requestNotebookLint), [[document]]);
  });

  it("borrows a sibling's grammar scope for a cell whose editor is not built", (t) => {
    const cells = [
      { id: "c1", type: "code", source: "a\n" },
      { id: "c2", type: "code", source: "b\n" },
    ];
    const document = fakeDocument({ filePath: "C:\\proj\\nb.ipynb", cells });
    const host = fakeHost(t, [document]);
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
    assert.equal(described[0].scopeName, "source.python.ipy");
    assert.equal(described[1].scopeName, "source.python.ipy");
    assert.deepEqual(described[1].editors, []);
    assert.equal(described[1].text, "b\n");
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

  it("targets the owned backing editor and cancels work when providers are replaced", async (t) => {
    const document = { isDestroyed: () => false };
    const backingEditor = { isDestroyed: () => false };
    const pending = Promise.withResolvers();
    const older = {
      lintEditor: t.mock.fn(globalThis.mockResult.value(pending.promise)),
    };
    const replacement = { lintEditor: t.mock.fn(async () => {}) };
    const currentEditors = t.mock.method(
      owner,
      "getNotebookEditors",
      globalThis.mockResult.value([
        { getFileTextEditor: () => null },
        { getFileTextEditor: () => backingEditor },
      ]),
    );
    const oldLease = owner.consumeLinterLint(older);
    const linting = owner.requestNotebookLint(document);
    const { signal } = older.lintEditor.mock.calls.at(-1).arguments[1];
    assert.deepEqual(globalThis.callArgs(currentEditors), [[document]]);
    assert.deepEqual(globalThis.callArgs(older.lintEditor), [[backingEditor, { signal }]]);

    const currentLease = owner.consumeLinterLint(replacement);
    assert.equal(signal.aborted, true);
    oldLease.dispose();
    pending.resolve();
    await linting;
    await owner.requestNotebookLint(document);
    assert.equal(replacement.lintEditor.mock.callCount(), 1);
    const [target, options] = replacement.lintEditor.mock.calls.at(-1).arguments;
    assert.equal(target, backingEditor);
    assert.equal(options.signal.aborted, false);

    currentLease.dispose();
    await owner.requestNotebookLint(document);
    assert.equal(replacement.lintEditor.mock.callCount(), 1);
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
    assert.notEqual(main.lspBridgeManager, undefined);
    disposable.dispose();
    assert.equal(main.lspBridgeManager, null);
  });

  it("honours the lsp.enabled setting as the off switch", () => {
    lumine.config.set("jupyter-view.lsp.enabled", false);
    const disposable = main.consumeIde(fakeIde());
    assert.equal(main.lspBridgeManager || null, null);
    // Flipping it back on connects with the stashed service; the config
    // observer wiring itself lives in activate().
    lumine.config.set("jupyter-view.lsp.enabled", true);
    main.setupLspBridge();
    assert.notEqual(main.lspBridgeManager, undefined);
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
      assert.deepEqual(tracked, []);
      editor.document = {};
      editor.emitter.emit("did-attach-document", editor.document);
      assert.deepEqual(tracked, [editor]);
    } finally {
      main.notebookEditors = previousEditors;
      main.lspBridgeManager = previousManager;
    }
  });

  it("opens a cell location by revealing the addressed cell", async (t) => {
    const item = {
      revealCell: t.mock.fn(),
      document: { cells: [{ id: "a" }, { id: "b" }] },
    };
    t.mock.method(main, "openNotebook", globalThis.mockResult.value(Promise.resolve(item)));

    await main.openCell(
      { notebookPath: "C:\\proj\\nb.ipynb", cellId: "b" },
      { initialLine: 3, initialColumn: 1 },
    );

    globalThis.assertCalledWith(main.openNotebook, "C:\\proj\\nb.ipynb");
    globalThis.assertCalledWith(item.revealCell, 1, { row: 3, column: 1 });
  });
});
