const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

describe("the notebook document registry bootstrap", () => {
  it("preserves recovered cells when another snapshot starts before hydration completes", async () => {
    const Registry = require("../../lib/document/notebook-document-registry");
    const source = new Registry();
    const registry = new Registry();
    try {
      const original = await source.createUntitledDocument();
      original.updateCellSource(0, "unsaved_work = 42");
      const state = source.serialize();
      registry.restoreSessionState(state);
      const loading = registry.getOrCreateDocumentById(original.id);

      assert.equal(registry.isDocumentLoading(original.id), true);
      assert.deepEqual(registry.serialize()[original.id], state[original.id]);
      const document = await loading;
      document.updateCellSource(0, "newer_work = 43");
      assert.equal(
        registry.serialize()[original.id].notebookData.cells[0].sourceSnapshot.toString(),
        "newer_work = 43",
      );
    } finally {
      source.destroy();
      registry.destroy();
    }
  });

  it("hydrates recovery records without replacing a live document or its registry", async () => {
    const Registry = require("../../lib/document/notebook-document-registry");
    const registry = new Registry();
    try {
      const document = await registry.createUntitledDocument();
      document.updateCellSource(0, "unsaved = 1");
      const state = registry.serialize();
      registry.restoreSessionState(state);
      assert.equal(await registry.getOrCreateDocumentById(document.id), document);
      assert.equal(document.getCell(0).source, "unsaved = 1");
      assert.equal(document.isModified(), true);
    } finally {
      registry.destroy();
    }
  });

  it("keeps document models and views unloaded until a notebook is requested", async (t) => {
    const filename = path.join(__dirname, "../../lib/document/notebook-document-registry.js");
    const isolatedModule = { exports: {} };
    const requested = [];
    vm.runInNewContext(fs.readFileSync(filename, "utf8"), {
      module: isolatedModule,
      require: (request) => {
        requested.push(request);
        if (request !== "lumine") throw new Error(`Unexpected module: ${request}`);
        return require("lumine");
      },
    });
    const Registry = isolatedModule.exports;
    const registry = new Registry({
      saved: { filePath: "/notebook.ipynb", notebookData: { cells: [] } },
    });
    const observed = t.mock.fn();
    const subscription = registry.observeDocuments(observed);
    const reservation = registry.reserveDocumentView({ documentId: "saved" });
    // Compare the values across the isolated VM's prototype boundary.
    assert.deepEqual(structuredClone(registry.getDocuments()), []);
    assert.equal(registry.serializedDocuments.size, 1);
    assert.equal(await registry.whenDocumentReady("saved"), null);
    assert.deepEqual(structuredClone(registry.serialize()), {});
    assert.equal(observed.mock.callCount(), 0);
    reservation.dispose();
    subscription.dispose();
    registry.destroy();
    registry.destroy();
    assert.deepEqual(requested, ["lumine"]);
  });
});

describe("the notebook execution service bootstrap", () => {
  let service, requested, Editor, ExecutionAdapter;

  beforeEach(() => {
    Editor = class JupyterNotebookEditor {
      getCellEditor() {}
    };
    ExecutionAdapter = class {
      constructor(editor) {
        this.editor = editor;
      }
    };
    requested = [];
    const isolatedModule = { exports: {} };
    const isolatedRequire = (request) => {
      requested.push(request);
      if (request === "../jupyter-notebook-editor") return Editor;
      if (request === "../execution/notebook-execution-adapter") return ExecutionAdapter;
      throw new Error(`Unexpected module: ${request}`);
    };
    isolatedRequire.resolve = (request) => request;
    isolatedRequire.cache = { "../jupyter-notebook-editor": { exports: Editor } };
    vm.runInNewContext(
      fs.readFileSync(path.join(__dirname, "../../lib/integrations/jupyter-adapter.js"), "utf8"),
      {
        module: isolatedModule,
        lumine: { workspace: { getCenter: () => ({ getActivePaneItem: () => null }) } },
        require: isolatedRequire,
      },
    );
    service = new isolatedModule.exports();
  });

  it("rejects ordinary items without loading notebook models or execution", () => {
    assert.equal(service.handlesItem(null), false);
    assert.equal(service.handlesItem({ getBuffer() {} }), false);
    assert.equal(service.handlesItem({ getCellEditor() {} }), false);
    assert.equal(service.getAdapterForItem({ getPath: () => "/source.py" }), null);
    assert.equal(service.getActiveAdapter(), null);
    assert.deepEqual(requested, []);
  });

  it("keeps notebook and subclass handling synchronous", () => {
    const notebook = new Editor();
    const Split = class extends Editor {};
    const split = new Split();
    assert.equal(service.handlesItem(notebook), true);
    assert.deepEqual(requested, []);
    assert.equal(service.handlesItem(split), true);
    assert.deepEqual(requested, []);
    const adapter = service.getAdapterForItem(notebook);
    assert.ok(adapter instanceof ExecutionAdapter);
    assert.equal(adapter.editor, notebook);
    assert.deepEqual(requested, ["../execution/notebook-execution-adapter"]);
  });
});
