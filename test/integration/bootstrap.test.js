const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { Emitter } = require("lumine");

const packagePath = path.join(__dirname, "../..");
function isLoaded(name) {
  return Object.values(require.cache).some(
    (entry) =>
      typeof entry?.filename === "string" &&
      entry.filename.startsWith(packagePath) &&
      entry.filename.endsWith(name),
  );
}

describe("notebook service bootstrap", () => {
  let pack, events;

  beforeEach(async () => {
    if (lumine.packages.isPackageLoaded("jupyter-view")) {
      await lumine.packages.unloadPackage("jupyter-view");
    }
    pack = await lumine.packages.startPackage(packagePath);
    events = new Emitter();
  });

  afterEach(async () => {
    if (lumine.packages.isPackageLoaded("jupyter-view")) {
      await lumine.packages.unloadPackage("jupyter-view");
    }
    events?.dispose();
  });

  it("keeps the adapter cold until the first notebook lookup", (t) => {
    // Other specs may have loaded a different generation of the same files.
    const load = t.mock.method(require("node:module"), "_load");
    const requests = (id) => load.mock.calls.filter(({ arguments: args }) => args[0] === id).length;
    const service = pack.mainModule.provideJupyterAdapter();
    assert.equal(service.handlesItem({}), false);
    assert.equal(service.getAdapterForItem(null), null);
    assert.equal(requests("./integrations/jupyter-adapter"), 0);
    const item = new (class JupyterNotebookEditor {})();
    assert.equal(service.handlesItem(item), true);
    assert.equal(service.handlesItem(item), true);
    assert.equal(requests("./integrations/jupyter-adapter"), 1);
    assert.equal(requests("./execution/notebook-execution-adapter"), 0);
    assert.equal(requests("../execution/notebook-execution-adapter"), 0);
  });

  it("waits for the first notebook and tracks changes that precede the first request", () => {
    const main = pack.mainModule;
    const service = main.provideJupyterNotebook();
    main.provideMcpTools();
    assert.equal(main.notebookControl, null);
    const document = {
      id: "early-document",
      filePath: null,
      isDestroyed: () => false,
      destroy() {
        events.emit("destroy");
      },
    };
    for (const method of [
      "onDidChange",
      "onDidLoad",
      "onDidReload",
      "onDidSave",
      "onDidChangePath",
      "onDidChangeFileState",
      "onDidDestroy",
    ]) {
      document[method] = (callback) =>
        events.on(method === "onDidDestroy" ? "destroy" : method, callback);
    }
    main.getDocumentRegistry()._registerDocument(document);
    events.emit("onDidChange", { category: "history", reason: "edit", cellIds: [] });
    assert.match(service.getNotebookRevision(document.id), /:source:1$/);
    document.destroy();
  });

  it("retires an unused service before a subsequent activation can attach to it", async () => {
    const old = pack.mainModule.provideJupyterNotebook();
    await lumine.packages.deactivatePackage("jupyter-view");
    await lumine.packages.activatePackage("jupyter-view");
    assert.throws(() => old.listNotebooks(), /unloaded/);
    await assert.rejects(old.getCellSnapshot(), /unloaded/);
  });

  it("publishes callable services and observes source changes before loading requests", async () => {
    const main = pack.mainModule;
    const service = main.provideJupyterNotebook();
    const tools = main.provideMcpTools();
    const list = tools.find((tool) => tool.name === "ListJupyterNotebooks").execute;
    assert.equal(list, service.listNotebooks);
    assert.equal(isLoaded("notebook-control-requests.js"), false);

    const changes = [];
    const subscription = service.onDidChangeNotebook((change) => changes.push(change));
    let destroyed = false;
    const document = {
      id: "bootstrap-document",
      filePath: null,
      cells: [],
      metadata: {},
      modified: true,
      isDestroyed: () => destroyed,
      getFileState: () => "ready",
      destroy() {
        if (destroyed) return;
        destroyed = true;
        events.emit("destroy");
      },
    };
    for (const [method, event] of [
      ["onDidChange", "change"],
      ["onDidLoad", "load"],
      ["onDidReload", "reload"],
      ["onDidSave", "save"],
      ["onDidChangePath", "path"],
      ["onDidChangeFileState", "file-state"],
      ["onDidDestroy", "destroy"],
    ]) {
      document[method] = (callback) => events.on(event, callback);
    }
    main.getDocumentRegistry()._registerDocument(document);
    events.emit("change", { category: "history", reason: "edit", cellIds: ["cell"] });
    assert.equal(changes.length, 1);
    assert.equal(changes[0].kind, "edit");
    assert.match(changes[0].revision, /:source:1$/);
    assert.equal(isLoaded("notebook-control-requests.js"), false);

    const result = list();
    assert.equal(result.notebooks[0].revision, changes[0].revision);
    assert.equal(isLoaded("notebook-control-requests.js"), true);
    document.destroy();
    assert.equal(changes.at(-1).closed, true);
    await lumine.packages.unloadPackage("jupyter-view");
    assert.throws(
      () => list(),
      (error) => error instanceof Error && /unloaded/.test(error.message),
    );
    pack = await lumine.packages.startPackage(packagePath);
    assert.notEqual(
      pack.mainModule.provideJupyterNotebook().listNotebooks().generation,
      result.generation,
    );
    subscription.dispose();
  });

  function registerDocument() {
    const document = {
      id: "first-notebook",
      filePath: null,
      cells: [],
      destroy: () => events.emit("onDidDestroy"),
    };
    for (const method of [
      "onDidChange",
      "onDidLoad",
      "onDidReload",
      "onDidSave",
      "onDidChangePath",
      "onDidChangeFileState",
      "onDidDestroy",
    ]) {
      document[method] = (callback) => events.on(method, callback);
    }
    return pack.mainModule.getDocumentRegistry()._registerDocument(document);
  }

  it("starts the LSP manager on the first document and replays it on reconnect", (t) => {
    const main = pack.mainModule;
    const load = t.mock.method(require("node:module"), "_load");
    const requests = () =>
      load.mock.calls.filter(({ arguments: args }) => args[0] === "./integrations/lsp-bridge")
        .length;
    const edge = main.consumeIde({ openNotebookDocument: t.mock.fn() });
    assert.equal(requests(), 0);
    assert.equal(isLoaded("notebook-lsp-bridge.js"), false);
    const document = registerDocument();
    assert.equal(requests(), 1);
    assert.equal(isLoaded("notebook-lsp-bridge.js"), true);
    assert.ok(main.lspBridgeManager.bridges.has(document));
    assert.equal(main.lspBridgeManager.bridges.size, 1);
    edge.dispose();
    assert.equal(main.lspBridgeManager, null);
    const next = main.consumeIde({ openNotebookDocument: t.mock.fn() });
    assert.ok(main.lspBridgeManager.bridges.has(document));
    document.destroy();
    assert.equal(main.lspBridgeManager.bridges.size, 0);
    next.dispose();
  });

  it("cancels pending discovery on service removal or when notebook LSP is disabled", () => {
    const main = pack.mainModule;
    const first = main.consumeIde({});
    assert.ok(main.firstLspDocument);
    first.dispose();
    assert.equal(main.firstLspDocument, null);
    const next = main.consumeIde({});
    let document;
    try {
      lumine.config.set("jupyter-view.lsp.enabled", false);
      assert.equal(main.firstLspDocument, null);
      document = registerDocument();
      assert.equal(main.lspBridgeManager, null);
      lumine.config.set("jupyter-view.lsp.enabled", true);
      assert.ok(main.lspBridgeManager.bridges.has(document));
    } finally {
      next.dispose();
      document?.destroy();
      lumine.config.unset("jupyter-view.lsp.enabled");
    }
  });
});
