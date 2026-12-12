const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const NotebookDocument = require("../lib/notebook-document");
const NotebookDocumentRegistry = require("../lib/notebook-document-registry");
const JupyterNotebookEditor = require("../lib/jupyter-notebook-editor");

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
    jasmine.useRealClock();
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

  async function pauseFileReplacement() {
    const target = await fs.promises.realpath(filePath);
    const rename = fs.promises.rename.bind(fs.promises);
    let entered = false;
    let release;
    const barrier = new Promise((resolve) => (release = resolve));
    spyOn(fs.promises, "rename").and.callFake(async (from, to) => {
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
    expect(sourceEditor.getEncoding()).toBe("utf8");
    expect(sourceEditor.isEncodingReadOnly()).toBe(true);
    expect(sourceEditor.setEncoding("utf16le")).toBe(false);
    expect(sourceEditor.getEncoding()).toBe("utf8");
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

    expect(await editor.save()).toBe(true);

    expect(JSON.parse(fs.readFileSync(filePath, "utf8")).cells[0].outputs).toEqual([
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
    expect(cell.outputs[0]).toBe(outputs[0]);
    expect(cell.outputs[0].transient).toBe(outputs[0].transient);
    expect(cell.outputs[0].transient.display_id).toBe("owned-live-display");
    expect(cell.outputs[1]).toBe(outputs[1]);
    expect(cell.outputs[1].transient).toEqual({});
  });

  it("detects, converts, saves, undoes, and redoes line endings through the source editor", async () => {
    const sourceEditor = await openFile(withLineEndings(notebook(), "\n"));
    const changes = [];
    sourceEditor.onDidChangeLineEndings((lineEndings) => changes.push(Array.from(lineEndings)));

    expect(Array.from(sourceEditor.getLineEndings())).toEqual(["\n"]);
    expect(sourceEditor.setLineEnding("\r\n")).toBe(true);
    expect(Array.from(sourceEditor.getLineEndings())).toEqual(["\r\n"]);
    expect(sourceEditor.getText()).toContain("\r\n");
    expect(document_.getFileState()).toBe("modified");

    editor.undoCellOperation();
    expect(Array.from(sourceEditor.getLineEndings())).toEqual(["\n"]);
    expect(document_.getFileState()).toBe("unmodified");

    editor.redoCellOperation();
    expect(Array.from(sourceEditor.getLineEndings())).toEqual(["\r\n"]);
    expect(document_.getFileState()).toBe("modified");
    expect(changes).toEqual([["\r\n"], ["\n"], ["\r\n"]]);

    expect(await editor.save()).toBe(true);
    const bytes = fs.readFileSync(filePath, "utf8");
    expect(bytes).toContain("\r\n");
    expect(bytes.replace(/\r\n/g, "")).not.toContain("\n");
    expect(JSON.parse(bytes).cells[0].source).toEqual(["zażółć"]);
  });

  it("reports mixed input and normalizes it to the first ending on save", async () => {
    const lines = JSON.stringify(notebook(), null, 2).split("\n");
    const mixed = lines
      .map((line, index) => line + (index === lines.length - 1 ? "" : index % 2 ? "\n" : "\r\n"))
      .join("");
    const sourceEditor = await openFile(mixed);

    expect(Array.from(sourceEditor.getLineEndings())).toEqual(["\r\n", "\n"]);
    expect(await editor.save()).toBe(true);
    const bytes = fs.readFileSync(filePath, "utf8");
    expect(bytes).toContain("\r\n");
    expect(bytes.replace(/\r\n/g, "")).not.toContain("\n");
    expect(Array.from(sourceEditor.getLineEndings())).toEqual(["\r\n"]);
    expect(document_.getFileState()).toBe("unmodified");
  });

  it("preserves a newer invalid source draft while a save normalizes mixed line endings", async () => {
    const original = "earlier revision";
    const mixed = withLineEndings(notebook(original), "\n").replace("\n", "\r\n");
    const sourceEditor = await openFile(mixed);
    const replacement = await pauseFileReplacement();
    const saving = editor.save();
    const draft = sourceEditor.getText() + "\n{ unfinished user draft";
    try {
      await replacement.wait();
      sourceEditor.setText(draft);
      expect(document_.isModified()).toBe(true);
    } finally {
      replacement.release();
    }
    expect(await saving).toBe(true);
    await globalThis.conditionPromise(
      () => !editor.sourceController.scheduled,
      "snapshot after mixed-line-ending save",
    );

    const persisted = fs.readFileSync(filePath, "utf8");
    expect(persisted).toContain("\r\n");
    expect(persisted.replace(/\r\n/g, "")).not.toContain("\n");
    expect(JSON.parse(persisted).cells[0].source).toEqual([original]);
    expect(sourceEditor.getText()).toBe(draft);
    expect(document_.getFileState()).toBe("modified");
    expect(await editor.save()).toBe(false);
    expect(fs.readFileSync(filePath, "utf8")).toBe(persisted);
    expect(
      document_.serializeState().sourceControllerState.bufferState.textSnapshot.toString(),
    ).toBe(draft);
  });

  it("still applies a large source edit that starts parsing during a save", async () => {
    const original = "earlier revision";
    const sourceEditor = await openFile(withLineEndings(notebook(original), "\n"));
    const replacement = await pauseFileReplacement();
    const codec = require("../lib/notebook-json");
    const parseSource = codec.parseSource;
    let resumeParsing;
    const barrier = new Promise((resolve) => (resumeParsing = resolve));
    spyOn(codec, "parseSource").and.callFake(async (...args) => {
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
      expect(parsing).toBeDefined();
      expect(document_.getFileState()).toBe("modified");
      replacement.release();
      expect(await saving).toBe(true);
      expect(JSON.parse(fs.readFileSync(filePath, "utf8")).cells[0].source).toEqual([original]);
    } finally {
      replacement.release();
      resumeParsing();
    }
    await parsing;
    expect(document_.getCell(0).source === newerSource).toBe(true);
    expect(sourceEditor.getText() === draft).toBe(true);
    expect(document_.getFileState()).toBe("modified");
    expect(await editor.save()).toBe(true);
    expect(JSON.parse(fs.readFileSync(filePath, "utf8")).cells[0].source[0] === newerSource).toBe(
      true,
    );
    expect(document_.getFileState()).toBe("unmodified");
  });

  it("keeps valid source edits with inherited history metadata dirty until saved", async () => {
    const sourceEditor = await openFile(withLineEndings(notebook("on disk"), "\n"));
    document_.updateCellSource(0, "accepted revision", editor);
    const replacement = await pauseFileReplacement();
    const saving = editor.save();
    const draft = sourceEditor.getText().replace("accepted revision", "new source draft");
    try {
      await replacement.wait();
      sourceEditor.setText(draft);
      expect(document_.getCell(0).source).toBe("new source draft");
    } finally {
      replacement.release();
    }
    expect(await saving).toBe(true);
    expect(JSON.parse(fs.readFileSync(filePath, "utf8")).cells[0].source).toEqual([
      "accepted revision",
    ]);
    expect(sourceEditor.getText()).toBe(draft);
    expect(document_.getFileState()).toBe("modified");
    expect(document_.serializeState().notebookData.cells[0].sourceSnapshot.toString()).toBe(
      "new source draft",
    );

    await editor.undoCellOperation();
    expect(document_.getCell(0).source).toBe("accepted revision");
    expect(document_.getFileState()).toBe("unmodified");
    await editor.redoCellOperation();
    expect(document_.getCell(0).source).toBe("new source draft");
    expect(document_.getFileState()).toBe("modified");

    expect(await editor.save()).toBe(true);
    expect(JSON.parse(fs.readFileSync(filePath, "utf8")).cells[0].source).toEqual([
      "new source draft",
    ]);
    await editor.undoCellOperation();
    expect(document_.getCell(0).source).toBe("accepted revision");
    expect(document_.getFileState()).toBe("modified");
    await editor.redoCellOperation();
    expect(document_.getCell(0).source).toBe("new source draft");
    expect(document_.getFileState()).toBe("unmodified");

    document_.updateCellSource(0, "cell editor change", editor);
    editor.sourceController.commitSnapshot("test", editor);
    await editor.undoCellOperation();
    expect(document_.getCell(0).source).toBe("new source draft");
    expect(document_.getFileState()).toBe("unmodified");
    await editor.redoCellOperation();
    expect(document_.getCell(0).source).toBe("cell editor change");
    expect(document_.getFileState()).toBe("modified");
  });

  it("recovers a valid dirty source edit and the saved history state", async () => {
    const sourceEditor = await openFile(withLineEndings(notebook("original file"), "\n"));
    const savedSource = sourceEditor.getText().replace("original file", "saved raw edit");
    sourceEditor.setText(savedSource);
    expect(await editor.save()).toBe(true);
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
      expect(editor.getFileTextEditor().getText()).toBe(draft);
      expect(document_.getCell(0).source).toBe("unsaved raw edit");
      expect(document_.currentHistoryStateId).toBe(editedHistoryStateId);
      expect(document_.getFileState()).toBe("modified");
      await editor.undoCellOperation();
      expect(editor.getFileTextEditor().getText()).toBe(savedSource);
      expect(document_.getCell(0).source).toBe("saved raw edit");
      expect(document_.getFileState()).toBe("unmodified");
      await editor.redoCellOperation();
      expect(document_.getCell(0).source).toBe("unsaved raw edit");
      expect(document_.getFileState()).toBe("modified");
      expect(JSON.parse(fs.readFileSync(filePath, "utf8")).cells[0].source).toEqual([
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

    expect(Array.from(sourceEditor.getLineEndings())).toEqual(["\r\n"]);
    expect(document_.getFileState()).toBe("unmodified");
  });

  it("uses the selected ending and UTF-8 when an untitled notebook is saved as", async () => {
    document_ = new NotebookDocument(null);
    await document_.initialize();
    document_.updateCellSource(0, "gęślą jaźń");
    editor = new JupyterNotebookEditor(document_);
    await editor._sourceEditorSetupPromise;
    const sourceEditor = editor.getFileTextEditor();
    sourceEditor.setLineEnding("\r\n");

    expect(await editor.saveAs(filePath)).toBe(true);

    const bytes = fs.readFileSync(filePath, "utf8");
    expect(bytes).toContain("\r\n");
    expect(bytes.replace(/\r\n/g, "")).not.toContain("\n");
    expect(JSON.parse(bytes).cells[0].source).toEqual(["gęślą jaźń"]);
    expect(sourceEditor.getPath()).toBe(filePath);
    expect(sourceEditor.getEncoding()).toBe("utf8");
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
      expect(document_.isModified()).toBeTrue();
      expect(document_.getFileState()).toBe("modified");
      for (const stage of ["hydrated", "controller created"]) {
        if (stage === "controller created") document_.getSourceController();
        const snapshot = registry.serialize()[id];
        expect(snapshot.notebookData.cells[0].sourceSnapshot.toString()).toBe("saved cell");
        expect(snapshot.sourceControllerState.bufferState.textSnapshot.toString()).toBe(draft);
      }
      expect(await document_.save()).toBe(false);
      editor = new JupyterNotebookEditor(document_);
      await editor._sourceEditorSetupPromise;
      expect(editor.getFileTextEditor().getText()).toBe(draft);
      expect(document_.isModified()).toBeTrue();
      expect(JSON.parse(fs.readFileSync(filePath, "utf8")).cells[0].source).toEqual(["saved cell"]);
    } finally {
      registry.destroy();
    }
  });

  it("rebuilds a clean restored source projection from the current disk revision", async () => {
    const sourceEditor = await openFile(withLineEndings(notebook("serialized"), "\n"));
    const documentId = document_.id;
    const state = document_.serializeState();
    expect(state.notebookData).toBeNull();
    expect(sourceEditor.getText()).not.toContain("\r\n");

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
    expect(document_.getCell(0).source).toBe("current disk");
    expect(Array.from(restoredSourceEditor.getLineEndings())).toEqual(["\r\n"]);
    expect(restoredSourceEditor.getText()).toContain("\r\n");
    expect(restoredSourceEditor.getText().replace(/\r\n/g, "")).not.toContain("\n");
  });
});
