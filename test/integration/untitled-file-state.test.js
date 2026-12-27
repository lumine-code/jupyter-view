const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

describe("untitled notebook file state", () => {
  let NotebookDocumentRegistry;
  let directory;
  let registries;
  let editors;

  beforeEach(async () => {
    for (const name of ["language-json", "language-python", "language-gfm", "language-text"]) {
      const grammarPackage = await lumine.packages.activatePackage(name);
      await grammarPackage.resourceLoadPromise;
    }
    NotebookDocumentRegistry = require("../../lib/document/notebook-document-registry");
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "notebook-untitled-state-"));
    registries = [];
    editors = [];
  });

  afterEach(async () => {
    for (const editor of editors) editor.destroy();
    for (const registry of registries) registry.destroy();
    await lumine.fileWatchClient.settlePendingTeardown();
    await fs.promises.rm(directory, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  });

  function createRegistry(state) {
    const registry = new NotebookDocumentRegistry(state);
    registries.push(registry);
    return registry;
  }

  async function createEditor(registry = createRegistry(), filePath = null) {
    const editor = await registry.buildEditor(filePath);
    editors.push(editor);
    await editor._sourceEditorSetupPromise;
    return editor;
  }

  it("starts clean and prompts only after an edit, including undo and redo", async () => {
    const editor = await createEditor();
    const document = editor.document;
    const states = [];
    editor.onDidChangeFileState((state) => states.push(state));
    lumine.config.set("core.promptOnCloseDirtyBuffer", true);

    assert.equal(editor.getPath(), null);
    assert.equal(document.isModified(), false);
    assert.equal(editor.getFileState(), "unmodified");
    assert.equal(editor.shouldPromptToSave({ lastView: true }), false);
    document.updateCellSource(0, "");
    assert.deepEqual(states, []);

    editor.getCellEditor(1).insertText("print('changed')");
    assert.equal(document.getCell(0).source, "");
    assert.equal(editor.getFileState(), "modified");
    assert.equal(editor.shouldPromptToSave({ lastView: true }), true);
    editor.sourceController.flushPendingChanges(editor);
    assert.equal(document.isModified(), true);
    assert.equal(editor.getFileState(), "modified");
    assert.equal(editor.shouldPromptToSave({ lastView: true }), true);

    editor.undoCellOperation();
    assert.equal(document.getCell(0).source, "");
    assert.equal(document.isModified(), false);
    assert.equal(editor.getFileState(), "unmodified");
    assert.equal(editor.shouldPromptToSave({ lastView: true }), false);

    editor.redoCellOperation();
    assert.equal(document.getCell(0).source, "print('changed')");
    assert.equal(editor.getFileState(), "modified");
    assert.deepEqual(states, ["modified", "unmodified", "modified"]);
  });

  it("shares pending input state across splits and clears it when input is reverted", async () => {
    const editor = await createEditor();
    const copy = editor.copy();
    editors.push(copy);
    await copy._sourceEditorSetupPromise;
    const firstStates = [];
    const secondStates = [];
    editor.onDidChangeFileState((state) => firstStates.push(state));
    copy.onDidChangeFileState((state) => secondStates.push(state));
    const cellEditor = editor.getCellEditor(1);

    cellEditor.insertText("pending");
    assert.equal(editor.document.getCell(0).source, "");
    assert.equal(editor.getFileState(), "modified");
    assert.equal(copy.getFileState(), "modified");

    cellEditor.setText("");
    assert.equal(editor.document.isModified(), false);
    assert.equal(editor.getFileState(), "unmodified");
    assert.equal(copy.getFileState(), "unmodified");
    assert.deepEqual(firstStates, ["modified", "unmodified"]);
    assert.deepEqual(secondStates, firstStates);
  });

  it("preserves pending input when the edited split closes", async () => {
    const editor = await createEditor();
    const copy = editor.copy();
    editors.push(copy);
    await copy._sourceEditorSetupPromise;
    editor.getCellEditor(1).insertText("pending input");

    editor.destroy();

    assert.equal(copy.document.getCell(0).source, "pending input");
    assert.equal(copy.getFileState(), "modified");
  });

  it("commits pending markdown before command mode destroys its cell editor", async () => {
    const editor = await createEditor();
    editor.changeCellType("markdown");
    await editor.saveAs(path.join(directory, "markdown.ipynb"));
    editor.view.enterEditMode();
    const cellId = editor.document.getCell(0).id;
    editor.getCellEditorById(cellId).insertText("# Pending markdown");
    assert.equal(editor.document.getCell(0).source, "");
    assert.equal(editor.getFileState(), "modified");

    editor.view.enterCommandMode();

    assert.equal(editor.document.getCell(0).source, "# Pending markdown");
    assert.equal(editor.getCellEditorById(cellId), null);
    assert.equal(
      editor.view.element.querySelector(".markdown-rendered h1").textContent,
      "Pending markdown",
    );
    assert.equal(editor.getFileState(), "modified");
  });

  it("marks execution output as a change to the initial notebook", async () => {
    const editor = await createEditor();
    editor.document.getCell(0).addOutput({
      output_type: "stream",
      name: "stdout",
      text: "result",
    });

    assert.equal(editor.document.isModified(), true);
    assert.equal(editor.getFileState(), "modified");
  });

  it("saves a pristine notebook when explicitly requested", async () => {
    const editor = await createEditor();
    const filePath = path.join(directory, "pristine.ipynb");
    assert.equal(editor.getFileState(), "unmodified");

    assert.equal(await editor.saveAs(filePath), true);

    assert.equal(editor.getPath(), filePath);
    assert.equal(editor.getFileState(), "unmodified");
    const saved = JSON.parse(fs.readFileSync(filePath, "utf8"));
    assert.equal(saved.cells.length, 1);
    assert.deepEqual(saved.cells[0].source, []);
    assert.equal(saved.metadata.kernelspec.name, "python3");

    await lumine.workspace.open(editor);
    editor.getCellEditor(1).insertText("saved immediately");
    await lumine.workspace.saveAll();
    assert.deepEqual(JSON.parse(fs.readFileSync(filePath, "utf8")).cells[0].source, [
      "saved immediately",
    ]);
    assert.equal(editor.getFileState(), "unmodified");
  });

  it("saves debounced input from a sibling split when the other view initiates the save", async () => {
    const editor = await createEditor();
    const copy = editor.copy();
    editors.push(copy);
    await copy._sourceEditorSetupPromise;
    const filePath = path.join(directory, "shared.ipynb");
    copy.getCellEditor(1).insertText("from the split");
    assert.equal(editor.document.getCell(0).source, "");
    assert.equal(await editor.saveAs(filePath), true);
    assert.equal(
      JSON.parse(fs.readFileSync(filePath, "utf8")).cells[0].source.join(""),
      "from the split",
    );
    assert.equal(editor.getFileState(), "unmodified");
  });

  it("rolls back a failed Save As and keeps the untitled edits available for recovery", async () => {
    const registry = createRegistry();
    const editor = await createEditor(registry);
    editor.getCellEditor(1).insertText("keep pending input");
    const missing = path.join(directory, "unavailable", "failed.ipynb");
    assert.equal(await editor.saveAs(missing), false);
    assert.equal(editor.getPath(), null);
    assert.equal(editor.sourceEditor.getPath(), undefined);
    assert.equal(editor.getFileState(), "modified");
    assert.equal(registry.getDocument(missing), undefined);
    const state = registry.serialize()[editor.document.id];
    assert.equal(state.filePath, null);
    assert.equal(state.notebookData.cells[0].sourceSnapshot.toString(), "keep pending input");
  });

  it("retains the destination when a queued save succeeds after the first Save As fails", async (t) => {
    const registry = createRegistry();
    const editor = await createEditor(registry);
    const filePath = path.join(directory, "retried.ipynb");
    const document = editor.document;
    const write = document._saveSnapshot.bind(document);
    let first = true;
    t.mock.method(document, "_saveSnapshot", async (snapshot) => {
      if (!first) return write(snapshot);
      first = false;
      return false;
    });
    const saving = editor.saveAs(filePath);
    const pending = registry.serialize()[document.id];
    assert.equal(pending.filePath, null);
    assert.equal(pending.notebookData.cells.length, 1);
    editor.getCellEditor(1).insertText("second revision");
    const retry = editor.save();
    assert.equal(await saving, false);
    assert.equal(await retry, true);
    assert.equal(registry.getDocument(filePath), document);
    assert.equal(editor.getFileState(), "unmodified");
    assert.equal(
      JSON.parse(fs.readFileSync(filePath, "utf8")).cells[0].source.join(""),
      "second revision",
    );
  });

  it("includes pending input when serializing a previously saved notebook", async () => {
    const editor = await createEditor();
    await editor.saveAs(path.join(directory, "saved.ipynb"));
    editor.getCellEditor(1).insertText("pending after save");
    assert.equal(editor.document.getCell(0).source, "");

    const state = editor.document.serializeState();

    assert.equal(state.notebookData.cells[0].sourceSnapshot.toString(), "pending after save");
    assert.equal(state.fileState, "modified");
    assert.notEqual(state.currentHistoryStateId, state.savedHistoryStateId);
  });

  for (const source of ["", "unsaved source"]) {
    it(`restores an untitled notebook ${source ? "with edits" : "without edits"}`, async () => {
      const registry = createRegistry();
      const editor = await createEditor(registry);
      const documentId = editor.document.id;
      if (source) {
        editor.getCellEditor(1).insertText(source);
        assert.equal(editor.document.getCell(0).source, "");
      }
      const state = registry.serialize();
      editor.destroy();
      registry.destroy();

      const restoredRegistry = createRegistry(state);
      const restoredDocument = await restoredRegistry.getOrCreateDocumentById(documentId);
      const NotebookEditor = require("../../lib/jupyter-notebook-editor");
      const restored = new NotebookEditor(restoredDocument);
      editors.push(restored);
      await restored._sourceEditorSetupPromise;

      assert.equal(restored.getPath(), null);
      assert.equal(restoredDocument.getCell(0).source, source);
      assert.equal(restoredDocument.isModified(), Boolean(source));
      assert.equal(restored.getFileState(), source ? "modified" : "unmodified");
    });
  }

  it("keeps a notebook opened at a missing path modified", async () => {
    const editor = await createEditor(createRegistry(), path.join(directory, "missing.ipynb"));

    assert.equal(editor.document.isModified(), true);
    assert.equal(editor.getFileState(), "modified");
  });

  it("keeps imported notebook data modified before its first save", async () => {
    const initial = await createEditor();
    const registry = createRegistry();
    const imported = await registry.buildEditorFromData(initial.document.toJSON());
    editors.push(imported);
    await imported._sourceEditorSetupPromise;

    assert.equal(imported.getPath(), null);
    assert.equal(imported.document.isModified(), true);
    assert.equal(imported.getFileState(), "modified");
  });
});
