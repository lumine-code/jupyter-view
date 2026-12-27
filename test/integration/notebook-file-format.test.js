const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const NotebookDocument = require("../../lib/notebook-document");
const NotebookDocumentRegistry = require("../../lib/document/notebook-document-registry");
const JupyterNotebookEditor = require("../../lib/jupyter-notebook-editor");

function notebook(source = "zażółć") {
  return {
    cells: [
      {
        cell_type: "code",
        id: "cell",
        metadata: {},
        source: [source],
        execution_count: null,
        outputs: [],
      },
    ],
    metadata: { kernelspec: { name: "python3", display_name: "Python 3", language: "python" } },
    nbformat: 4,
    nbformat_minor: 5,
  };
}

function withLineEndings(value, lineEnding) {
  return JSON.stringify(value, null, 2).replace(/\n/g, lineEnding);
}

describe("notebook file format identity", () => {
  let directory;
  let filePath;
  let document_;
  let editor;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "notebook-format-"));
    filePath = path.join(directory, "notebook.ipynb");
  });

  afterEach(async () => {
    const watchedFile = document_?.file;
    if (editor && !editor._destroyed) editor.destroy();
    if (document_ && document_.refCount <= 0) document_.destroy();
    await watchedFile?.closed;
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  async function openFile(text) {
    fs.writeFileSync(filePath, text, "utf8");
    document_ = new NotebookDocument(filePath);
    await document_.load();
    editor = new JupyterNotebookEditor(document_);
    await editor._sourceEditorSetupPromise;
    return editor.getFileTextEditor();
  }

  async function pauseFileReplacement(t) {
    const target = await fs.promises.realpath(filePath);
    const rename = fs.promises.rename.bind(fs.promises);
    let entered = false;
    let release;
    const barrier = new Promise((resolve) => (release = resolve));
    t.mock.method(fs.promises, "rename", async (from, to) => {
      if (to === target && !entered) {
        entered = true;
        await barrier;
      }
      return rename(from, to);
    });
    return {
      wait: () => globalThis.conditionPromise(() => entered, "notebook replacement"),
      release,
    };
  }

  it("exposes the ipynb source as read-only UTF-8", async () => {
    const sourceEditor = await openFile(withLineEndings(notebook(), "\n"));
    assert.equal(sourceEditor.getEncoding(), "utf8");
    assert.equal(sourceEditor.isEncodingReadOnly(), true);
    assert.equal(sourceEditor.setEncoding("utf16le"), false);
    assert.equal(sourceEditor.getEncoding(), "utf8");
  });

  it("saves display outputs without transient state and preserves their live display IDs", async () => {
    await openFile(withLineEndings(notebook(), "\n"));
    const cell = document_.getCell(0);
    const outputs = [
      Object.freeze({
        output_type: "display_data",
        data: { "text/plain": "live display" },
        metadata: { transient: "persistent MIME metadata" },
        transient: Object.freeze({ display_id: "owned-live-display" }),
      }),
      Object.freeze({
        output_type: "execute_result",
        data: { "text/plain": "42" },
        metadata: {},
        execution_count: 1,
        transient: Object.freeze({}),
      }),
    ];
    for (const output of outputs) cell.addOutput(output);

    assert.equal(await editor.save(), true);

    assert.deepEqual(JSON.parse(fs.readFileSync(filePath, "utf8")).cells[0].outputs, [
      {
        output_type: "display_data",
        data: { "text/plain": "live display" },
        metadata: { transient: "persistent MIME metadata" },
      },
      {
        output_type: "execute_result",
        data: { "text/plain": "42" },
        metadata: {},
        execution_count: 1,
      },
    ]);
    assert.equal(cell.outputs[0], outputs[0]);
    assert.equal(cell.outputs[0].transient, outputs[0].transient);
    assert.equal(cell.outputs[0].transient.display_id, "owned-live-display");
    assert.equal(cell.outputs[1], outputs[1]);
    assert.deepEqual(cell.outputs[1].transient, {});
  });

  it("detects, converts, saves, undoes, and redoes line endings through the source editor", async () => {
    const sourceEditor = await openFile(withLineEndings(notebook(), "\n"));
    const changes = [];
    sourceEditor.onDidChangeLineEndings((lineEndings) => changes.push(Array.from(lineEndings)));

    assert.deepEqual(Array.from(sourceEditor.getLineEndings()), ["\n"]);
    assert.equal(sourceEditor.setLineEnding("\r\n"), true);
    assert.deepEqual(Array.from(sourceEditor.getLineEndings()), ["\r\n"]);
    assert.ok(sourceEditor.getText().includes("\r\n"));
    assert.equal(document_.getFileState(), "modified");

    editor.undoCellOperation();
    assert.deepEqual(Array.from(sourceEditor.getLineEndings()), ["\n"]);
    assert.equal(document_.getFileState(), "unmodified");

    editor.redoCellOperation();
    assert.deepEqual(Array.from(sourceEditor.getLineEndings()), ["\r\n"]);
    assert.equal(document_.getFileState(), "modified");
    assert.deepEqual(changes, [["\r\n"], ["\n"], ["\r\n"]]);

    assert.equal(await editor.save(), true);
    const bytes = fs.readFileSync(filePath, "utf8");
    assert.ok(bytes.includes("\r\n"));
    assert.ok(!bytes.replace(/\r\n/g, "").includes("\n"));
    assert.deepEqual(JSON.parse(bytes).cells[0].source, ["zażółć"]);
  });

  it("reports mixed input and normalizes it to the first ending on save", async () => {
    const lines = JSON.stringify(notebook(), null, 2).split("\n");
    const mixed = lines
      .map((line, index) => line + (index === lines.length - 1 ? "" : index % 2 ? "\n" : "\r\n"))
      .join("");
    const sourceEditor = await openFile(mixed);

    assert.deepEqual(Array.from(sourceEditor.getLineEndings()), ["\r\n", "\n"]);
    assert.equal(await editor.save(), true);
    const bytes = fs.readFileSync(filePath, "utf8");
    assert.ok(bytes.includes("\r\n"));
    assert.ok(!bytes.replace(/\r\n/g, "").includes("\n"));
    assert.deepEqual(Array.from(sourceEditor.getLineEndings()), ["\r\n"]);
    assert.equal(document_.getFileState(), "unmodified");
  });

  it("preserves a newer invalid source draft while a save normalizes mixed line endings", async (t) => {
    const original = "earlier revision";
    const mixed = withLineEndings(notebook(original), "\n").replace("\n", "\r\n");
    const sourceEditor = await openFile(mixed);
    const replacement = await pauseFileReplacement(t);
    const saving = editor.save();
    const draft = sourceEditor.getText() + "\n{ unfinished user draft";
    try {
      await replacement.wait();
      sourceEditor.setText(draft);
      assert.equal(document_.isModified(), true);
    } finally {
      replacement.release();
    }
    assert.equal(await saving, true);
    await globalThis.conditionPromise(
      () => !editor.sourceController.scheduled,
      "snapshot after mixed-line-ending save",
    );

    const persisted = fs.readFileSync(filePath, "utf8");
    assert.ok(persisted.includes("\r\n"));
    assert.ok(!persisted.replace(/\r\n/g, "").includes("\n"));
    assert.deepEqual(JSON.parse(persisted).cells[0].source, [original]);
    assert.equal(sourceEditor.getText(), draft);
    assert.equal(document_.getFileState(), "modified");
    assert.equal(await editor.save(), false);
    assert.equal(fs.readFileSync(filePath, "utf8"), persisted);
    assert.equal(
      document_.serializeState().sourceControllerState.bufferState.textSnapshot.toString(),
      draft,
    );
  });

  it("still applies a large source edit that starts parsing during a save", async (t) => {
    const original = "earlier revision";
    const sourceEditor = await openFile(withLineEndings(notebook(original), "\n"));
    const replacement = await pauseFileReplacement(t);
    const codec = require("../../lib/document/notebook-json");
    const parseSource = codec.parseSource;
    let resumeParsing;
    const barrier = new Promise((resolve) => (resumeParsing = resolve));
    t.mock.method(codec, "parseSource", async (...args) => {
      await barrier;
      return parseSource(...args);
    });

    const saving = editor.save();
    const newerSource = "new draft " + "x".repeat(1024 * 1024);
    const draft = withLineEndings(notebook(newerSource), "\n");
    let parsing;
    try {
      await replacement.wait();
      sourceEditor.setText(draft);
      parsing = editor.sourceController.pendingParse;
      assert.notEqual(parsing, undefined);
      assert.equal(document_.getFileState(), "modified");
      replacement.release();
      assert.equal(await saving, true);
      assert.deepEqual(JSON.parse(fs.readFileSync(filePath, "utf8")).cells[0].source, [original]);
    } finally {
      replacement.release();
      resumeParsing();
    }
    await parsing;
    assert.equal(document_.getCell(0).source === newerSource, true);
    assert.equal(sourceEditor.getText() === draft, true);
    assert.equal(document_.getFileState(), "modified");
    assert.equal(await editor.save(), true);
    assert.equal(
      JSON.parse(fs.readFileSync(filePath, "utf8")).cells[0].source[0] === newerSource,
      true,
    );
    assert.equal(document_.getFileState(), "unmodified");
  });

  it("keeps valid source edits with inherited history metadata dirty until saved", async (t) => {
    const sourceEditor = await openFile(withLineEndings(notebook("on disk"), "\n"));
    document_.updateCellSource(0, "accepted revision", editor);
    const replacement = await pauseFileReplacement(t);
    const saving = editor.save();
    const draft = sourceEditor.getText().replace("accepted revision", "new source draft");
    try {
      await replacement.wait();
      sourceEditor.setText(draft);
      assert.equal(document_.getCell(0).source, "new source draft");
    } finally {
      replacement.release();
    }
    assert.equal(await saving, true);
    assert.deepEqual(JSON.parse(fs.readFileSync(filePath, "utf8")).cells[0].source, [
      "accepted revision",
    ]);
    assert.equal(sourceEditor.getText(), draft);
    assert.equal(document_.getFileState(), "modified");
    assert.equal(
      document_.serializeState().notebookData.cells[0].sourceSnapshot.toString(),
      "new source draft",
    );

    await editor.undoCellOperation();
    assert.equal(document_.getCell(0).source, "accepted revision");
    assert.equal(document_.getFileState(), "unmodified");
    await editor.redoCellOperation();
    assert.equal(document_.getCell(0).source, "new source draft");
    assert.equal(document_.getFileState(), "modified");

    assert.equal(await editor.save(), true);
    assert.deepEqual(JSON.parse(fs.readFileSync(filePath, "utf8")).cells[0].source, [
      "new source draft",
    ]);
    await editor.undoCellOperation();
    assert.equal(document_.getCell(0).source, "accepted revision");
    assert.equal(document_.getFileState(), "modified");
    await editor.redoCellOperation();
    assert.equal(document_.getCell(0).source, "new source draft");
    assert.equal(document_.getFileState(), "unmodified");

    document_.updateCellSource(0, "cell editor change", editor);
    editor.sourceController.commitSnapshot("test", editor);
    await editor.undoCellOperation();
    assert.equal(document_.getCell(0).source, "new source draft");
    assert.equal(document_.getFileState(), "unmodified");
    await editor.redoCellOperation();
    assert.equal(document_.getCell(0).source, "cell editor change");
    assert.equal(document_.getFileState(), "modified");
  });

  it("recovers a valid dirty source edit and the saved history state", async () => {
    const sourceEditor = await openFile(withLineEndings(notebook("original file"), "\n"));
    const savedSource = sourceEditor.getText().replace("original file", "saved raw edit");
    sourceEditor.setText(savedSource);
    assert.equal(await editor.save(), true);
    const draft = savedSource.replace("saved raw edit", "unsaved raw edit");
    sourceEditor.setText(draft);
    const documentId = document_.id;
    const state = document_.serializeState();
    const editedHistoryStateId = document_.currentHistoryStateId;
    const watchedFile = document_.file;
    editor.destroy();
    await watchedFile.closed;

    const registry = new NotebookDocumentRegistry({ [documentId]: state });
    try {
      document_ = await registry.getOrCreateDocumentById(documentId);
      editor = new JupyterNotebookEditor(document_);
      await editor._sourceEditorSetupPromise;
      assert.equal(editor.getFileTextEditor().getText(), draft);
      assert.equal(document_.getCell(0).source, "unsaved raw edit");
      assert.equal(document_.currentHistoryStateId, editedHistoryStateId);
      assert.equal(document_.getFileState(), "modified");
      await editor.undoCellOperation();
      assert.equal(editor.getFileTextEditor().getText(), savedSource);
      assert.equal(document_.getCell(0).source, "saved raw edit");
      assert.equal(document_.getFileState(), "unmodified");
      await editor.redoCellOperation();
      assert.equal(document_.getCell(0).source, "unsaved raw edit");
      assert.equal(document_.getFileState(), "modified");
      assert.deepEqual(JSON.parse(fs.readFileSync(filePath, "utf8")).cells[0].source, [
        "saved raw edit",
      ]);
    } finally {
      const restoredFile = document_?.file;
      editor?.destroy();
      registry.destroy();
      await restoredFile?.closed;
    }
  });

  it("redetects line endings after an external reload", async () => {
    const sourceEditor = await openFile(withLineEndings(notebook(), "\n"));
    fs.writeFileSync(filePath, withLineEndings(notebook(), "\r\n"), "utf8");

    await document_._handleFileChange();

    assert.deepEqual(Array.from(sourceEditor.getLineEndings()), ["\r\n"]);
    assert.equal(document_.getFileState(), "unmodified");
  });

  it("uses the selected ending and UTF-8 when an untitled notebook is saved as", async () => {
    document_ = new NotebookDocument(null);
    await document_.initialize();
    document_.updateCellSource(0, "gęślą jaźń");
    editor = new JupyterNotebookEditor(document_);
    await editor._sourceEditorSetupPromise;
    const sourceEditor = editor.getFileTextEditor();
    sourceEditor.setLineEnding("\r\n");

    assert.equal(await editor.saveAs(filePath), true);

    const bytes = fs.readFileSync(filePath, "utf8");
    assert.ok(bytes.includes("\r\n"));
    assert.ok(!bytes.replace(/\r\n/g, "").includes("\n"));
    assert.deepEqual(JSON.parse(bytes).cells[0].source, ["gęślą jaźń"]);
    assert.equal(sourceEditor.getPath(), filePath);
    assert.equal(sourceEditor.getEncoding(), "utf8");
  });

  it("preserves an unparsed draft across a second snapshot before editor attachment", async () => {
    const sourceEditor = await openFile(withLineEndings(notebook("saved cell"), "\n"));
    const draft = '{ "cells": [ { "source": "not yet finished';
    sourceEditor.setText(draft);
    const id = document_.id;
    const state = document_.serializeState();
    const watched = document_.file;
    editor.destroy();
    await watched.closed;
    const registry = new NotebookDocumentRegistry({ [id]: state });
    try {
      document_ = await registry.getOrCreateDocumentById(id);
      assert.equal(document_.isModified(), true);
      assert.equal(document_.getFileState(), "modified");
      for (const stage of ["hydrated", "controller created"]) {
        if (stage === "controller created") document_.getSourceController();
        const snapshot = registry.serialize()[id];
        assert.equal(snapshot.notebookData.cells[0].sourceSnapshot.toString(), "saved cell");
        assert.equal(snapshot.sourceControllerState.bufferState.textSnapshot.toString(), draft);
      }
      assert.equal(await document_.save(), false);
      editor = new JupyterNotebookEditor(document_);
      await editor._sourceEditorSetupPromise;
      assert.equal(editor.getFileTextEditor().getText(), draft);
      assert.equal(document_.isModified(), true);
      assert.deepEqual(JSON.parse(fs.readFileSync(filePath, "utf8")).cells[0].source, [
        "saved cell",
      ]);
    } finally {
      registry.destroy();
    }
  });

  it("rebuilds a clean restored source projection from the current disk revision", async () => {
    const sourceEditor = await openFile(withLineEndings(notebook("serialized"), "\n"));
    const documentId = document_.id;
    const state = document_.serializeState();
    assert.equal(state.notebookData, null);
    assert.ok(!sourceEditor.getText().includes("\r\n"));

    const oldFile = document_.file;
    editor.destroy();
    await oldFile.closed;

    fs.writeFileSync(filePath, withLineEndings(notebook("current disk"), "\r\n"), "utf8");
    document_ = new NotebookDocument(filePath);
    await document_.load();
    document_.restoreState({ ...state, documentId }, { preserveLoadedRevision: true });
    editor = new JupyterNotebookEditor(document_);
    await editor._sourceEditorSetupPromise;

    const restoredSourceEditor = editor.getFileTextEditor();
    assert.equal(document_.getCell(0).source, "current disk");
    assert.deepEqual(Array.from(restoredSourceEditor.getLineEndings()), ["\r\n"]);
    assert.ok(restoredSourceEditor.getText().includes("\r\n"));
    assert.ok(!restoredSourceEditor.getText().replace(/\r\n/g, "").includes("\n"));
  });
});
