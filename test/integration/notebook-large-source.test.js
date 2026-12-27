const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { TextBuffer } = require("lumine");

describe("canonical notebook source snapshots", () => {
  let documents;
  beforeEach(() => {
    documents = [];
  });
  afterEach(() => {
    for (const document of documents) document.destroy();
  });

  function source(text) {
    const buffer = new TextBuffer(text);
    const result = buffer.getTextSnapshot();
    buffer.destroy();
    return result;
  }

  async function setup(text, serializedState) {
    const Document = require("../../lib/notebook-document");
    const Editor = require("../../lib/jupyter-notebook-editor");
    const document = new Document();
    documents.push(document);
    await document.initializeFromData({
      nbformat: 4,
      nbformat_minor: 5,
      cells: [{ id: "cell", cell_type: "code", source: text, metadata: {}, outputs: [] }],
    });
    if (serializedState?.pendingWrites?.length)
      document.currentHistoryStateId = serializedState.pendingWrites.at(-1).historyStateId;
    const editor = Object.create(Editor.prototype);
    editor.document = document;
    editor.activeCellIndex = 0;
    editor.view = null;
    editor.requestFrame = (callback) => callback();
    editor.updateView = () => {};
    editor.focusHistoryMode = () => {};
    const controller = document.getSourceController(serializedState);
    controller.ensureGrammar = () => {};
    editor.sourceController = controller;
    await controller.attach(editor);
    editor.sourceEditor = controller.sourceEditor;
    return { document, editor, controller };
  }

  function holdInitialProjection(testContext, text) {
    const codec = require("../../lib/document/notebook-json");
    const encode = codec.stringifySource;
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    testContext.mock.method(codec, "stringifySource", async (...args) => {
      started.resolve();
      await release.promise;
      return encode(...args);
    });
    const opening = setup(text);
    const preparing = Promise.race([
      started.promise,
      opening.then(() => {
        throw new Error("Initial source projection did not use the asynchronous encoder");
      }),
    ]);
    return { opening, preparing, release: release.resolve };
  }

  it("completes the initial large source projection after a display highlight change", async (testContext) => {
    const original = source("large source\n".repeat(100000));
    const { opening, preparing, release } = holdInitialProjection(testContext, original);
    try {
      await preparing;
      const controller = documents.at(-1).getSourceController();
      const editor = controller.sourceEditor;
      const buffer = editor.getBuffer();
      const revision = buffer.getTextRevision();
      const changed = testContext.mock.fn();
      const appearance = editor.onDidChange(changed);
      try {
        editor.getScreenLineCount();
        buffer.getLanguageMode().emitter.emit("did-change-highlighting", buffer.getRange());
        assert.ok(changed.mock.callCount() > 0);
        assert.equal(buffer.getTextRevision(), revision);
      } finally {
        appearance.dispose();
      }

      release();
      await opening;
      assert.ok(buffer.getLength() > original.length);
      assert.equal(controller.pendingWrites.length, 0);
    } finally {
      release();
      await Promise.allSettled([opening]);
    }
  });

  it("retains a real source buffer edit made during the initial projection", async (testContext) => {
    const { opening, preparing, release } = holdInitialProjection(
      testContext,
      source("x".repeat(1024 * 1024)),
    );
    try {
      await preparing;
      const controller = documents.at(-1).getSourceController();
      const buffer = controller.sourceEditor.getBuffer();
      buffer.setText("{ raw draft");
      release();

      await assert.rejects(opening, { name: "AbortError" });
      assert.equal(buffer.getText(), "{ raw draft");
      assert.equal(controller.pendingWrites.length, 1);
      assert.equal(controller.canSaveModel(), false);
    } finally {
      release();
      await Promise.allSettled([opening]);
    }
  });

  it("projects and undoes a cell larger than a native string without reading it", async (testContext) => {
    let original = source("x".repeat(32768));
    while (original.canMaterialize())
      original = original.replace(original.length, original.length, original);
    const prototype = Object.getPrototypeOf(original);
    const toString = prototype.toString;
    const materializations = [];
    testContext.mock.method(prototype, "toString", function (...args) {
      if (this.length > 1024 * 1024) {
        materializations.push(this.length);
        throw new Error("Whole cell materialization");
      }
      return toString.apply(this, args);
    });
    const { document, editor, controller } = await setup(original);
    assert.ok(controller.sourceEditor.getBuffer().getLength() > original.length);
    testContext.mock.method(controller.sourceEditor, "getText", () => {
      throw new Error("Whole projection materialization");
    });
    const changed = original.replace(original.length, original.length, "\r\n😀e\u0301");
    document.updateCellSource(0, changed, editor);
    await controller.commitSnapshot("edit", editor);
    assert.equal(document.cells[0].getSourceSnapshot(), changed);
    await controller.performHistory("undo", editor);
    assert.equal(document.cells[0].getSourceSnapshot().equals(original), true);
    await controller.performHistory("redo", editor);
    assert.equal(document.cells[0].getSourceSnapshot().equals(changed), true);
    const state = controller.serialize();
    assert.equal(state.bufferState.text, undefined);
    assert.ok(state.bufferState.textSnapshot.length > original.length);
    assert.deepEqual(materializations, []);
  });

  it("checks magic-prefix bounds before reading a giant first line", (testContext) => {
    const buffer = new TextBuffer();
    let text = source("x".repeat(32768));
    while (text.canMaterialize()) text = text.replace(text.length, text.length, text);
    buffer.setTextInRange(buffer.getRange(), text);
    const { CellMagicPrefix, rootRanges } = require("../../lib/cells/cell-magic");
    const prefix = new CellMagicPrefix(buffer);
    testContext.mock.method(buffer, "lineForRow", () => {
      throw new Error("Whole first line");
    });
    try {
      assert.equal(prefix.get(), null);
      assert.equal(rootRanges(text), null);
      buffer.setTextInRange(buffer.getRange(), "\r\n%%html\r\n<b>😀</b>");
      assert.equal(prefix.get().name, "html");
      assert.equal(rootRanges(buffer.getTextSnapshot())[0].start.row, 2);
    } finally {
      prefix.destroy();
      buffer.destroy();
    }
  });

  it("mounts an oversized cell with a scrolling source editor and preserves exact content", (testContext) => {
    let text = source("x".repeat(32768));
    while (text.canMaterialize()) text = text.replace(text.length, text.length, text);
    text = text.replace(text.length, text.length, "\r\n😀\r\n");
    const cell = new (require("../../lib/cells/cell-model"))({
      id: "large-mounted",
      source: text,
      metadata: { vscode: { languageId: lumine.grammars.nullGrammar.scopeName } },
    });
    testContext.mock.getter(cell, "source", () => {
      throw new Error("Whole source getter");
    });
    const view = new (require("../../lib/cells/cell-view"))({
      cell,
      index: 0,
      active: true,
      selected: false,
      mode: "edit",
      notebookLanguage: "python",
      cellSourceRevision: 0,
    });
    try {
      require("@lumine-code/etch").updateSync(view);
      assert.equal(view.editor.autoHeight, false);
      assert.equal(view.editor.getBuffer().getTextSnapshot().equals(text), true);
      assert.equal(view.editorElement.style.height, "100%");
    } finally {
      view.destroy();
      cell.destroy();
    }
  });

  it("preserves edits and queued history captured while an earlier projection is preparing", async (testContext) => {
    const original = source("ab".repeat(100000));
    const { document, editor, controller } = await setup(original);
    const codec = require("../../lib/document/notebook-json");
    const encode = codec.stringifySource;
    let release;
    const barrier = new Promise((resolve) => {
      release = resolve;
    });
    testContext.mock.method(codec, "stringifySource", async (...args) => {
      await barrier;
      return encode(...args);
    });
    const first = original.replace(original.length, original.length, "first");
    const second = first.replace(first.length, first.length, "second");
    document.updateCellSource(0, first, editor);
    controller.commitSnapshot("first", editor);
    document.updateCellSource(0, second, editor);
    controller.commitSnapshot("second", editor);
    const recovered = controller.serialize();
    assert.equal(recovered.pendingWrites.length, 2);
    assert.equal(controller.sourceEditor.isReadOnly(), true);
    assert.equal(document.cells[0].getSourceSnapshot(), second);
    release();
    await controller.flush(editor);
    assert.equal(controller.sourceEditor.isReadOnly(), false);
    await controller.performHistory("undo", editor);
    assert.equal(document.cells[0].getSourceSnapshot().equals(first), true);
    await controller.performHistory("undo", editor);
    assert.equal(document.cells[0].getSourceSnapshot().equals(original), true);
    const restored = await setup(second, recovered);
    assert.equal(restored.document.cells[0].getSourceSnapshot().equals(second), true);
    await restored.controller.performHistory("undo", restored.editor);
    assert.equal(restored.document.cells[0].getSourceSnapshot().equals(first), true);
  });

  it("isolates cached history metadata from mutations after undo", async () => {
    const { document, editor, controller } = await setup(source("original"));
    document.metadata.custom = { label: "first" };
    document.getCell(0).metadata.custom = { label: "cell one" };
    document.updateCellSource(0, "edit one", editor);
    await controller.commitSnapshot("first", editor);
    document.metadata.custom.label = "second";
    document.getCell(0).metadata.custom.label = "cell two";
    document.updateCellSource(0, "edit two", editor);
    await controller.commitSnapshot("second", editor);

    await controller.performHistory("undo", editor);
    assert.equal(document.getCell(0).source, "edit one");
    document.metadata.custom.label = "local";
    document.getCell(0).metadata.custom.label = "local";
    await controller.performHistory("redo", editor);
    assert.equal(document.getCell(0).source, "edit two");
    assert.equal(document.metadata.custom.label, "second");
    await controller.performHistory("undo", editor);
    assert.equal(document.metadata.custom.label, "first");
    assert.equal(document.getCell(0).metadata.custom.label, "cell one");
  });

  it("copies and duplicates roots with exact Unicode and line endings", async (testContext) => {
    const original = source("\t😀\r\n e\u0301\n");
    const { document, editor } = await setup(original);
    testContext.mock.getter(document.cells[0], "source", () => {
      throw new Error("Legacy source getter");
    });
    editor.copyCell();
    editor.pasteCellBelow();
    assert.equal(document.cells[1].getSourceSnapshot().equals(original), true);
    editor.duplicateCell();
    assert.equal(document.cells[2].getSourceSnapshot().equals(original), true);
    assert.equal(document.cells[2].getSourceSnapshot().toString(), "\t😀\r\n e\u0301\n");
  });

  it("keeps invalid raw JSON dirty and recoverable instead of saving stale model content", async () => {
    const original = source("saved source");
    const { document, editor, controller } = await setup(original);
    document._markCurrentStateSaved();
    controller.sourceEditor.setText("{ invalid JSON\r\n");
    assert.equal(document.isModified(), true);
    assert.equal(controller.canSaveModel(), false);
    const state = document.serializeState();
    assert.equal(state.notebookData.cells[0].sourceSnapshot.equals(original), true);
    const restored = await setup(original, state.sourceControllerState);
    assert.equal(restored.controller.sourceEditor.getText(), "{ invalid JSON\r\n");
    assert.equal(restored.controller.canSaveModel(), false);
    await restored.controller.performHistory("undo", restored.editor);
    assert.equal(restored.document.cells[0].getSourceSnapshot().equals(original), true);
    assert.equal(restored.controller.canSaveModel(), true);
    assert.equal(editor.document, document);
  });

  it("streams a multimegabyte UTF-8 save and reload with exact surrogate and CRLF content", async (testContext) => {
    const fs = require("node:fs"),
      os = require("node:os"),
      path = require("node:path");
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "notebook-source-stream-"));
    const relative = path.relative(fs.realpathSync(os.tmpdir()), fs.realpathSync(directory));
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative))
      throw new Error("Unsafe scratch path");
    const filePath = path.join(directory, "source.ipynb");
    const original = source(("x".repeat(32767) + "😀\r\ne\u0301").repeat(40));
    const { document, controller } = await setup(original);
    document.setPath(filePath);
    testContext.mock.method(controller.sourceEditor, "getText", () => {
      throw new Error("Whole source projection");
    });
    try {
      assert.equal(await document.save(), true);
      const Document = require("../../lib/notebook-document");
      const loaded = new Document(filePath);
      documents.push(loaded);
      await loaded.load();
      assert.equal(loaded.cells[0].getSourceSnapshot().equals(original), true);
      assert.equal(loaded.savedDiskFingerprint, document.savedDiskFingerprint);
    } finally {
      for (const item of documents) item.destroy();
      await lumine.fileWatchClient.settlePendingTeardown();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});
