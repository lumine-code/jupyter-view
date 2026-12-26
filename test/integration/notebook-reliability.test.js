const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { TextBuffer } = require("lumine");

const tick = () => new Promise((resolve) => setImmediate(resolve));
async function waitFor(predicate) {
  const started = performance.now();
  while (!predicate()) {
    if (performance.now() - started > 5000)
      throw new Error("Timed out waiting for notebook operation");
    await tick();
  }
}

function notebook(type = "code") {
  return {
    nbformat: 4,
    nbformat_minor: 0,
    metadata: {},
    cells: [
      {
        id: "cell",
        cell_type: type,
        source: ["original"],
        metadata: { nested: { value: "original" } },
        ...(type === "code"
          ? {
              outputs: [{ output_type: "stream", name: "stdout", text: "original" }],
              execution_count: 1,
            }
          : { attachments: { "image.png": { "image/png": "original-pixels" } } }),
      },
    ],
  };
}

describe("notebook persistence and ownership", () => {
  let NotebookDocument, NotebookDocumentRegistry, JupyterNotebookEditor, CellModel;
  let directory, documents, editors, registries;

  beforeEach(async () => {
    // Grammar loading and notebook fingerprinting can yield to browser timers.

    directory = null;
    documents = [];
    editors = [];
    registries = [];
    for (const name of ["language-json", "language-python", "language-gfm", "language-text"]) {
      const grammarPackage = await lumine.packages.activatePackage(name);
      await grammarPackage.resourceLoadPromise;
    }
    NotebookDocument = require("../../lib/notebook-document");
    NotebookDocumentRegistry = require("../../lib/notebook-document-registry");
    JupyterNotebookEditor = require("../../lib/jupyter-notebook-editor");
    CellModel = require("../../lib/cell-model");
    // Atomic saves resolve symlinks and Windows 8.3 aliases. Match the same
    // physical directory when scoping fault injection to our fixture files.
    directory = await fs.promises.realpath(
      fs.mkdtempSync(path.join(os.tmpdir(), "notebook-reliability-")),
    );
  });

  afterEach(async () => {
    for (const editor of editors) editor.destroy();
    for (const registry of registries) registry.destroy();
    for (const document of documents) document.destroy();
    await lumine.fileWatchClient.settlePendingTeardown();
    // Native watcher teardown is already settled above. Windows can still hold
    // directory entries briefly while antivirus or indexing releases the file.
    if (directory)
      await fs.promises.rm(directory, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      });
  });

  async function documentFor(data = notebook(), fileName = "notebook.ipynb") {
    const filePath = path.join(directory, fileName);
    fs.writeFileSync(filePath, JSON.stringify(data));
    const document = new NotebookDocument(filePath);
    documents.push(document);
    await document.load();
    return document;
  }

  function delayWrites(t) {
    const writeFile = fs.promises.writeFile.bind(fs.promises);
    const pending = [];
    t.mock.method(fs.promises, "writeFile", async (...args) => {
      if (path.dirname(String(args[0])) !== directory) return writeFile(...args);
      await new Promise((resolve) => pending.push({ text: args[1], release: resolve }));
      return writeFile(...args);
    });
    return pending;
  }

  it("keeps attachments and v4.0 format through source editing, undo, copy and save", async () => {
    const document = await documentFor(notebook("markdown"));
    const editor = new JupyterNotebookEditor(document);
    editors.push(editor);
    await editor._sourceEditorSetupPromise;
    document.updateCellSource(0, "changed", editor);
    editor.sourceController.commitSnapshot("test", editor);
    editor.undoCellOperation();
    assert.equal(document.getCell(0).source, "original");
    assert.deepEqual(document.getCell(0).attachments, notebook("markdown").cells[0].attachments);
    editor.copyCell();
    document.getCell(0).attachments["image.png"]["image/png"] = "later-pixels";
    editor.pasteCellBelow();
    assert.equal(document.getCell(1).attachments["image.png"]["image/png"], "original-pixels");
    assert.equal(await editor.save(), true);
    const saved = JSON.parse(fs.readFileSync(document.filePath, "utf8"));
    assert.ok(saved.nbformat_minor === 0);
    assert.deepEqual(saved.cells[1].attachments, notebook("markdown").cells[0].attachments);
  });

  it("gives a duplicate its own outputs and nested metadata", async () => {
    const document = await documentFor();
    const original = document.getCell(0);
    const [copy] = document.insertCellsFromData(1, [original.toJSON()]);
    copy.metadata.nested.value = "copy";
    copy.addOutput({ output_type: "stream", name: "stdout", text: " appended" });
    assert.equal(original.metadata.nested.value, "original");
    assert.equal(original.outputs[0].text, "original");
    assert.equal(copy.outputs[0].text, "original appended");
  });

  it("serializes saves and preserves the last requested snapshot", async (t) => {
    const errors = t.mock.method(lumine.notifications, "addError");
    const document = await documentFor();
    const pending = delayWrites(t);
    document.updateCellSource(0, "first");
    const first = document.save();
    await waitFor(() => pending.length === 1);
    document.updateCellSource(0, "second");
    const second = document.save();
    await tick();
    assert.equal(pending.length, 1);
    pending[0].release();
    assert.equal(await first, true);
    await waitFor(() => pending.length === 2);
    await delay(600);
    assert.equal(document._isSaving, true);
    pending[1].release();
    const secondSaved = await second;
    if (!secondSaved)
      throw new Error(
        `Second save failed: ${JSON.stringify(errors.mock.calls.map((call) => call.arguments))}`,
      );
    assert.equal(secondSaved, true);
    assert.deepEqual(JSON.parse(fs.readFileSync(document.filePath, "utf8")).cells[0].source, [
      "second",
    ]);
    assert.equal(document.isModified(), false);
  });

  it("does not mark a Save As destination saved when an earlier path finishes writing", async (t) => {
    const document = await documentFor();
    const originalPath = document.filePath;
    document.updateCellSource(0, "saving original path");
    const pending = delayWrites(t);
    const saving = document.save();
    await waitFor(() => pending.length === 1);
    document.setPath(path.join(directory, "new.ipynb"));
    pending[0].release();
    assert.equal(await saving, true);
    assert.equal(document.isModified(), true);
    assert.equal(fs.existsSync(document.filePath), false);
    assert.deepEqual(JSON.parse(fs.readFileSync(originalPath, "utf8")).cells[0].source, [
      "saving original path",
    ]);
  });

  it("keeps the written fingerprint when runtime output changes during save", async (t) => {
    const document = await documentFor();
    const pending = delayWrites(t);
    const saving = document.save();
    await waitFor(() => pending.length === 1);
    document.getCell(0).addOutput({ output_type: "stream", name: "stdout", text: " later" });
    pending[0].release();
    assert.equal(await saving, true);
    assert.equal(document.isModified(), true);
    assert.ok(!document.savedDiskFingerprint.includes("original later"));
    assert.equal(
      JSON.parse(fs.readFileSync(document.filePath, "utf8")).cells[0].outputs[0].text,
      "original",
    );
  });

  it("preserves the original file if replacing the atomic save fails", async (t) => {
    const document = await documentFor();
    const original = fs.readFileSync(document.filePath, "utf8");
    document.updateCellSource(0, "cannot save");
    const rename = fs.promises.rename.bind(fs.promises);
    t.mock.method(fs.promises, "rename", (from, to) =>
      path.dirname(from) === directory
        ? Promise.reject(new Error("Replace failed"))
        : rename(from, to),
    );
    assert.equal(await document.save(), false);
    assert.equal(fs.readFileSync(document.filePath, "utf8"), original);
    assert.deepEqual(fs.readdirSync(directory), ["notebook.ipynb"]);
    assert.equal(document.isModified(), true);
  });

  it("refuses a corrupt notebook instead of creating a saveable empty replacement", async () => {
    const filePath = path.join(directory, "broken.ipynb");
    fs.writeFileSync(filePath, "broken content");
    const registry = new NotebookDocumentRegistry();
    registries.push(registry);
    await assert.rejects(registry.getOrCreateDocument(filePath));
    assert.deepEqual(registry.getDocuments(), []);
    assert.ok(registry._loadingPromisesById.size === 0);
    assert.equal(fs.readFileSync(filePath, "utf8"), "broken content");
  });

  it("makes concurrent opens join the load before exposing their data", async (t) => {
    const registry = new NotebookDocumentRegistry();
    registries.push(registry);
    let release;
    const read = new Promise((resolve) => {
      release = resolve;
    });
    t.mock.method(NotebookDocument.prototype, "_readFile", () => read);
    const filePath = path.join(directory, "loading.ipynb");
    fs.writeFileSync(filePath, JSON.stringify(notebook()));
    const first = registry.getOrCreateDocument(filePath);
    let secondSettled = false;
    const second = registry.getOrCreateDocument(filePath).then((document) => {
      secondSettled = true;
      return document;
    });
    await tick();
    assert.equal(secondSettled, false);
    release({
      notebook: notebook(),
      fingerprint: "saved",
      lineEndings: new Set(["\n"]),
      firstLineEnding: "\n",
    });
    const [firstDocument, secondDocument] = await Promise.all([first, second]);
    assert.equal(firstDocument, secondDocument);
    assert.equal(secondDocument.getCell(0).source, "original");
  });

  it("keeps a pending load bound to its document when the path changes", async () => {
    const registry = new NotebookDocumentRegistry();
    registries.push(registry);
    const original = path.join(directory, "before.ipynb");
    const moved = path.join(directory, "after.ipynb");
    const loading = registry.getOrCreateDocumentFromData(original, notebook());
    const pending = registry.getDocument(original);
    pending.setPath(moved);
    const same = registry.getOrCreateDocument(moved);
    const replacement = registry.getOrCreateDocumentFromData(original, notebook("markdown"));
    assert.equal(await same, await loading);
    assert.equal((await replacement).getCell(0).type, "markdown");
    assert.equal(registry.getDocument(original), await replacement);
    assert.equal(registry.getDocument(moved), pending);
  });

  it("does not resurrect a registry when a file load finishes after teardown", async (t) => {
    const registry = new NotebookDocumentRegistry();
    registries.push(registry);
    let reject;
    t.mock.method(
      NotebookDocument.prototype,
      "_readFile",
      (
        (value) => () =>
          value
      )(
        new Promise((_resolve, rejectRead) => {
          reject = rejectRead;
        }),
      ),
    );
    const pending = registry.getOrCreateDocument(path.join(directory, "missing.ipynb"));
    await tick();
    const [document] = registry.getDocuments();
    registry.destroy();
    reject(Object.assign(new Error("Missing file"), { code: "ENOENT" }));
    await assert.rejects(
      pending,
      (error) => error instanceof Error && /destroyed/.test(error.message),
    );
    assert.deepEqual(document.cells, []);
    assert.deepEqual(registry.getDocuments(), []);
  });

  it("abandons source buffer restoration after the last notebook view closes", async (t) => {
    const document = await documentFor();
    const bufferState = { text: "{}" };
    document._serializedSourceControllerState = { bufferState };
    let release;
    const deserialize = TextBuffer.deserialize.bind(TextBuffer);
    t.mock.method(TextBuffer, "deserialize", (state) =>
      state === bufferState
        ? new Promise((resolve) => {
            release = resolve;
          })
        : deserialize(state),
    );
    const editor = new JupyterNotebookEditor(document);
    editors.push(editor);
    const setup = editor._sourceEditorSetupPromise;
    editor.destroy();
    const buffer = new TextBuffer({ text: "restored text" });
    release(buffer);
    await setup;
    assert.equal(buffer.isDestroyed(), true);
    assert.equal(editor.sourceEditor, null);
    assert.equal(editor.sourceController.sourceEditor, null);
  });

  it("makes editor destruction idempotent while a split still owns the document", async () => {
    const document = await documentFor();
    const first = new JupyterNotebookEditor(document);
    const second = new JupyterNotebookEditor(document);
    editors.push(first, second);
    await Promise.all([first._sourceEditorSetupPromise, second._sourceEditorSetupPromise]);
    first.destroy();
    first.destroy();
    assert.equal(document.refCount, 1);
    assert.equal(document.isDestroyed(), false);
  });

  it("retains carriage-return cursor state across stream chunks", () => {
    const cell = new CellModel({ id: "stream" });
    cell.addOutput({ output_type: "stream", name: "stdout", text: "abcdef\r" });
    cell.addOutput({ output_type: "stream", name: "stdout", text: "12" });
    cell.addOutput({ output_type: "stream", name: "stdout", text: "3\nnext" });
    assert.equal(cell.outputs[0].text, "123def\nnext");
    cell.destroy();
  });

  it("cancels cell runtime timers on destruction", async (t) => {
    const cell = new CellModel({ id: "timers" });
    const changed = t.mock.fn();
    cell.onDidChange(changed);
    cell.setRunning();
    cell.scheduleClearOutputs();
    cell.destroy();
    await delay(100);
    assert.equal(cell._runningTimer, null);
    assert.equal(cell._pendingClearTimer, null);
    assert.equal(cell.status, null);
    assert.equal(changed.mock.callCount(), 0);
  });

  it("shares overlapping execution state across fresh adapter handles", async (t) => {
    const document = await documentFor();
    const editor = new JupyterNotebookEditor(document);
    editors.push(editor);
    await editor._sourceEditorSetupPromise;
    const AdapterService = require("../../lib/jupyter-adapter");
    const service = new AdapterService();
    const first = service.getAdapterForItem(editor);
    const second = service.getAdapterForItem(editor);
    const cell = document.getCell(0);
    const firstTarget = first.getRunTarget(cell.id);
    const secondTarget = second.getRunTarget(cell.id);
    const clear = t.mock.method(cell, "clearRunning");
    first.beginTargetExecution(firstTarget);
    second.beginTargetExecution(secondTarget);
    await waitFor(() => cell.status === "running");
    first.finishTargetExecution(firstTarget);
    assert.equal(clear.mock.callCount(), 0);
    assert.equal(cell.status, "running");
    second.finishTargetExecution(secondTarget);
    assert.equal(clear.mock.callCount(), 1);
    assert.equal(cell.status, null);
  });

  it("indexes cell ids once for repeated target lookups and refreshes after reordering", async () => {
    const document = new NotebookDocument(null);
    documents.push(document);
    await document.initializeFromData({
      ...notebook(),
      cells: Array.from({ length: 1000 }, (_, index) => ({
        id: `cell-${index}`,
        cell_type: "markdown",
        source: "",
        metadata: {},
      })),
    });
    let reads = 0;
    for (const cell of document.cells) {
      const id = cell.id;
      Object.defineProperty(cell, "id", {
        get: () => {
          reads++;
          return id;
        },
      });
    }
    for (let index = 0; index < 1000; index++) {
      assert.equal(document.getCellIndexById(`cell-${index}`), index);
    }
    assert.equal(reads, 1000);
    document.moveCell(999, 0);
    assert.ok(document.getCellIndexById("cell-999") === 0);
    assert.equal(document.getCellIndexById("cell-0"), 1);
    assert.ok(reads < 2100);
  });
});
