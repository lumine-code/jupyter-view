const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const NotebookDocument = require("../../lib/notebook-document");
const NotebookDocumentRegistry = require("../../lib/notebook-document-registry");
const JupyterNotebookEditor = require("../../lib/jupyter-notebook-editor");
const main = require("../../lib/main");

describe("notebook change tracking", () => {
  let documents = [];
  let editors = [];
  let tempDirectories = [];

  afterEach(async () => {
    for (const editor of editors) {
      if (!editor._destroyed) editor.destroy();
    }
    for (const document of documents) {
      if (document.refCount <= 0) document.destroy();
    }
    editors = [];
    documents = [];
    await lumine.fileWatchClient.settlePendingTeardown();
    for (const directory of tempDirectories) {
      fs.rmSync(directory, { recursive: true, force: true });
    }
    tempDirectories = [];
  });

  async function buildDocument() {
    const document = new NotebookDocument(null);
    documents.push(document);
    await document.initialize();
    document._markCurrentStateSaved();
    return document;
  }

  async function buildFileDocument() {
    // Disk fingerprinting yields to the browser clock when a slice runs long.

    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "jupyter-file-state-"));
    const filePath = path.join(directory, "notebook.ipynb");
    const notebook = {
      cells: [
        {
          cell_type: "code",
          id: "cell-1",
          metadata: {},
          source: ["saved\n"],
          execution_count: null,
          outputs: [],
        },
      ],
      metadata: {},
      nbformat: 4,
      nbformat_minor: 5,
    };
    fs.writeFileSync(filePath, JSON.stringify(notebook, null, 2));
    tempDirectories.push(directory);
    const document = new NotebookDocument(filePath);
    documents.push(document);
    await document._loadFromFile();
    document._markCurrentStateSaved();
    return { document, filePath, notebook };
  }

  it("shares one exclusive file state across split views", async () => {
    const { document } = await buildFileDocument();
    const first = new JupyterNotebookEditor(document);
    const second = new JupyterNotebookEditor(document);
    editors.push(first, second);
    const firstStates = [];
    const secondStates = [];
    first.onDidChangeFileState((fileState) => firstStates.push(fileState));
    second.onDidChangeFileState((fileState) => secondStates.push(fileState));

    assert.equal(first.getFileState(), "unmodified");
    document.updateCellSource(0, "local edit", first);

    assert.equal(first.getFileState(), "modified");
    assert.equal(second.getFileState(), "modified");
    assert.deepEqual(firstStates, ["modified"]);
    assert.deepEqual(secondStates, ["modified"]);
    assert.equal(first.getPaneItemDocument(), second.getPaneItemDocument());
    assert.equal(first.shouldPromptToSave(), false, "another split still owns the document");
    assert.equal(first.shouldPromptToSave({ lastView: false }), false);
    assert.equal(
      first.shouldPromptToSave({ lastView: true }),
      true,
      "a batch closing every view must still prompt",
    );

    second.destroy();
    assert.equal(first.shouldPromptToSave(), true);
    const promptOnClose = lumine.config.get("core.promptOnCloseDirtyBuffer");
    lumine.config.set("core.promptOnCloseDirtyBuffer", false);
    assert.equal(first.shouldPromptToSave(), false);
    lumine.config.set("core.promptOnCloseDirtyBuffer", promptOnClose);
  });

  it("distinguishes no-op disk events, conflicts, disk reverts, and removal", async () => {
    const { document, filePath, notebook } = await buildFileDocument();
    const states = [];
    document.onDidChangeFileState((fileState) => states.push(fileState));
    document.updateCellSource(0, "local edit");

    // Reformatting the saved revision is not a conflict.
    fs.writeFileSync(filePath, JSON.stringify(notebook));
    await document._handleFileChange();
    assert.equal(document.getFileState(), "modified");

    const external = structuredClone(notebook);
    external.cells[0].source = ["external\n"];
    fs.writeFileSync(filePath, JSON.stringify(external));
    await document._handleFileChange();
    assert.equal(document.getFileState(), "conflicted");
    assert.equal(document.getCell(0).source, "local edit");

    fs.writeFileSync(filePath, JSON.stringify(notebook, null, 2));
    await document._handleFileChange();
    assert.equal(document.getFileState(), "modified");

    document._watchFile();
    fs.unlinkSync(filePath);
    await document._handleFileChange();
    assert.equal(document.getFileState(), "removed");
    document.savedHistoryStateId = document.currentHistoryStateId;
    document.savedRuntimeRevision = document.runtimeRevision;
    document.updateModifiedState();
    assert.equal(document.getFileState(), "removed");

    assert.equal(await document.save(), true);
    assert.equal(document.getFileState(), "unmodified");
    assert.deepEqual(states, ["modified", "conflicted", "modified", "removed", "unmodified"]);
  });

  it("reloads a changed disk revision when the document is clean", async () => {
    const { document, filePath, notebook } = await buildFileDocument();
    const external = structuredClone(notebook);
    external.cells[0].source = ["external\n"];
    fs.writeFileSync(filePath, JSON.stringify(external));

    await document._handleFileChange();

    assert.equal(document.getCell(0).source, "external\n");
    assert.equal(document.getFileState(), "unmodified");
  });

  it("turns an async reload into a conflict when an edit wins the race", async (t) => {
    const { document, filePath, notebook } = await buildFileDocument();
    const external = structuredClone(notebook);
    external.cells[0].source = ["external\n"];
    fs.writeFileSync(filePath, JSON.stringify(external));
    const revision = await document._readFile();
    let finishRead;
    t.mock.method(
      document,
      "_readFileWithRetries",
      (
        (value) => () =>
          value
      )(
        new Promise((resolve) => {
          finishRead = () => resolve(revision);
        }),
      ),
    );

    const reload = document._handleFileChange();
    document.updateCellSource(0, "local edit");
    finishRead();
    await reload;

    assert.equal(document.getCell(0).source, "local edit");
    assert.equal(document.getFileState(), "conflicted");
  });

  it("serializes and revalidates a restored non-unmodified state", async () => {
    const { document, filePath, notebook } = await buildFileDocument();
    document.updateCellSource(0, "local edit");
    const external = structuredClone(notebook);
    external.cells[0].source = ["external\n"];
    fs.writeFileSync(filePath, JSON.stringify(external));
    await document._handleFileChange();
    const state = document.serializeState();

    assert.equal(state.fileState, "conflicted");
    assert.equal(state.notebookData.cells[0].sourceSnapshot.toString(), "local edit");
    assert.notEqual(state.savedDiskFingerprint, null);

    const restored = new NotebookDocument(filePath);
    documents.push(restored);
    await restored.initializeFromData(state.notebookData);
    restored.restoreState(state);
    await restored.reconcileRestoredFileState();
    assert.equal(restored.getFileState(), "conflicted");
    assert.equal(restored.getCell(0).source, "local edit");

    fs.writeFileSync(filePath, JSON.stringify(notebook));
    await restored.reconcileRestoredFileState();
    assert.equal(restored.getFileState(), "modified");

    // The restored path is what must be absent. Renaming avoids Windows' delete-pending
    // state, where unlink can succeed while a scanner still holds the old file open.
    fs.renameSync(filePath, path.join(path.dirname(filePath), "removed.ipynb"));
    await restored.reconcileRestoredFileState();
    assert.equal(restored.getFileState(), "removed");
  });

  it("classifies history, runtime and transient changes without hashing outputs", async () => {
    const document = await buildDocument();
    const cell = document.getCell(0);
    const events = [];
    document.onDidChange((event) => events.push(event));

    cell.outputs = [
      {
        output_type: "display_data",
        toJSON() {
          throw new Error("output was serialized on the interactive path");
        },
      },
    ];

    assert.doesNotThrow(() => document.updateCellSource(0, "print('fast')"));
    assert.equal(events.length, 1);
    assert.equal(events[0].category, "history");
    assert.equal(events[0].affectsSource, true);

    document._markCurrentStateSaved();
    events.length = 0;
    cell.toggleInputVisibility();
    assert.equal(events.length, 1);
    assert.equal(events[0].category, "transient");
    assert.equal(document.isModified(), false);

    cell.addOutput({ output_type: "stream", name: "stdout", text: "x" });
    assert.equal(events[1].category, "runtime");
    assert.equal(document.isModified(), true);
  });

  it("keeps runtime dirty when source history returns to the saved state", async () => {
    const document = await buildDocument();
    const savedStateId = document.savedHistoryStateId;
    const savedNotebook = document.toJSON();

    document.updateCellSource(0, "changed");
    document.getCell(0).addOutput({ output_type: "stream", name: "stdout", text: "result" });
    document.applySourceSnapshot(savedNotebook, {
      historyStateId: savedStateId,
      cellIds: [document.getCell(0).id],
    });

    assert.equal(document.currentHistoryStateId, savedStateId);
    assert.ok(document.runtimeRevision > document.savedRuntimeRevision);
    assert.equal(document.isModified(), true);
  });

  it("uses one source controller and one source editor for split views", async (t) => {
    const document = await buildDocument();
    const first = new JupyterNotebookEditor(document);
    const second = new JupyterNotebookEditor(document);
    editors.push(first, second);
    await Promise.all([first._sourceEditorSetupPromise, second._sourceEditorSetupPromise]);

    assert.equal(first.sourceController, second.sourceController);
    assert.equal(first.getSourceEditor(), second.getSourceEditor());
    assert.equal(first.sourceController.editors.size, 2);

    t.mock.method(first.sourceController, "scheduleSnapshot");
    document.getCell(0).addOutput({ output_type: "stream", name: "stdout", text: "x" });
    assert.equal(first.sourceController.scheduleSnapshot.mock.callCount(), 0);
    document.updateCellSource(0, "changed", first);
    assert.equal(first.sourceController.scheduleSnapshot.mock.callCount(), 1);
  });

  it("projects one cell diagnostic onto every split cell buffer", async () => {
    const document = await buildDocument();
    const first = new JupyterNotebookEditor(document);
    const second = new JupyterNotebookEditor(document);
    editors.push(first, second);
    await Promise.all([first._sourceEditorSetupPromise, second._sourceEditorSetupPromise]);
    const sourceBuffer = first.getSourceEditor().getBuffer();
    const diagnostic = {
      location: {
        buffer: sourceBuffer,
        cell: 1,
        position: [
          [0, 0],
          [0, 1],
        ],
      },
    };
    const previousEditors = main.notebookEditors;
    main.notebookEditors = new Set([first, second]);

    try {
      const locations = main.provideLinterAdapter().getMarkerLocationsForMessage(diagnostic);

      assert.equal(locations.length, 2);
      assert.deepEqual(
        locations.map((location) => location.buffer),
        [first.getCellEditor(1).getBuffer(), second.getCellEditor(1).getBuffer()],
      );
      assert.deepEqual(
        locations.map((location) => location.cell),
        [1, 1],
      );
      assert.equal(diagnostic.location.buffer, sourceBuffer);
    } finally {
      main.notebookEditors = previousEditors;
    }
  });

  it("serializes a document and its source history once regardless of split count", async (t) => {
    const registry = new NotebookDocumentRegistry();
    const document = await registry.createUntitledDocument();
    const serialize = t.mock.fn(
      (
        (value) => () =>
          value
      )({
        bufferState: { text: "{}" },
      }),
    );
    document._sourceController = { serialize };

    const state = registry.serialize();
    assert.deepEqual(Object.keys(state), [document.id]);
    assert.equal(serialize.mock.callCount(), 1);
    assert.equal(state[document.id].sourceControllerState.bufferState.text, "{}");
    registry.destroy();
  });

  it("restores shared undo history from the package-level document record", async () => {
    const registry = new NotebookDocumentRegistry();
    const document = await registry.createUntitledDocument();
    const editor = new JupyterNotebookEditor(document);
    await editor._sourceEditorSetupPromise;

    document.updateCellSource(0, "after restart", editor);
    editor.sourceController.flushPendingChanges(editor);
    const packageState = registry.serialize();
    const documentId = document.id;
    editor.destroy();
    registry.destroy();

    const restoredRegistry = new NotebookDocumentRegistry(packageState);
    const restoredDocument = await restoredRegistry.getOrCreateDocumentById(documentId);
    const first = new JupyterNotebookEditor(restoredDocument);
    const second = new JupyterNotebookEditor(restoredDocument);
    await Promise.all([first._sourceEditorSetupPromise, second._sourceEditorSetupPromise]);

    assert.equal(first.document, second.document);
    assert.equal(first.getSourceEditor(), second.getSourceEditor());
    assert.equal(restoredDocument.getCell(0).source, "after restart");

    restoredDocument.updateCellSource(0, "other content", first);
    first.sourceController.commitSnapshot("test", first);
    first.getCellEditor(1).setCursorBufferPosition([0, 3]);
    second.getCellEditor(1).setCursorBufferPosition([0, 8]);
    second.undoCellOperation();
    assert.equal(restoredDocument.getCell(0).source, "after restart");
    assert.equal(first.getCellEditor(1).getCursorBufferPosition().column, 3);

    first.undoCellOperation();
    assert.equal(restoredDocument.getCell(0).source, "");
    assert.equal(second.document.getCell(0).source, "");

    first.destroy();
    second.destroy();
    restoredRegistry.destroy();
  });

  it("restores the source projection of a file-backed notebook", async () => {
    const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "jupyter-view-source-"));
    const filePath = path.join(tempDirectory, "restored-notebook.ipynb");
    fs.writeFileSync(
      filePath,
      JSON.stringify({
        nbformat: 4,
        nbformat_minor: 5,
        metadata: {
          kernelspec: { display_name: "Python 3", language: "python", name: "python3" },
          language_info: { name: "python" },
        },
        cells: [
          {
            cell_type: "code",
            id: "restored-cell",
            metadata: {},
            source: ["undefined_name\n"],
            execution_count: null,
            outputs: [],
          },
        ],
      }),
    );
    const registry = new NotebookDocumentRegistry();
    const document = await registry.getOrCreateDocument(filePath);
    const editor = new JupyterNotebookEditor(document);
    await editor._sourceEditorSetupPromise;
    const sourceText = editor.getSourceEditor().getText();
    const documentId = document.id;
    const packageState = registry.serialize();

    assert.equal(packageState[documentId].notebookData, null);
    assert.equal(packageState[documentId].sourceControllerState.bufferState.filePath, undefined);
    assert.equal(
      packageState[documentId].sourceControllerState.bufferState.textSnapshot.toString(),
      sourceText,
    );

    // State written by the previous implementation had history metadata but
    // neither a file path nor text. The first restart after upgrading must
    // recover directly from that state instead of requiring an edit and a
    // second restart.
    delete packageState[documentId].sourceControllerState.bufferState.textSnapshot;

    editor.destroy();
    registry.destroy();

    await lumine.packages.activatePackage("language-json");
    const restoredRegistry = new NotebookDocumentRegistry(packageState);
    const restoredDocument = await restoredRegistry.getOrCreateDocumentById(documentId);
    const restoredEditor = new JupyterNotebookEditor(restoredDocument);
    await restoredEditor._sourceEditorSetupPromise;
    const restoredSourceEditor = restoredEditor.getSourceEditor();

    assert.equal(restoredSourceEditor.getText(), sourceText);
    assert.ok(restoredSourceEditor.getText().includes("undefined_name"));
    assert.equal(restoredSourceEditor.getPath(), restoredDocument.filePath);
    assert.equal(restoredSourceEditor.getGrammar().scopeName, "source.jupyter");
    assert.equal(lumine.textEditors.roleFor(restoredSourceEditor), null);
    assert.ok(!lumine.textEditors.getEditors().includes(restoredSourceEditor));

    restoredEditor.destroy();
    restoredRegistry.destroy();
    await lumine.fileWatchClient.settlePendingTeardown();
    fs.rmSync(tempDirectory, { recursive: true, force: true });
  });
});

describe("large notebook performance fixture", () => {
  it("keeps the source projection independent of 50 MB of outputs", async () => {
    const document = new NotebookDocument(null);
    await document.initialize();
    const template = document.getCell(0);
    const CellModel = require("../../lib/cell-model");
    const oneMegabyte = "x".repeat(1024 * 1024);
    template.outputs = Array.from({ length: 50 }, () => ({
      output_type: "display_data",
      data: { "image/png": oneMegabyte },
    }));
    document.cells = Array.from(
      { length: 1000 },
      (_, index) =>
        new CellModel({
          id: `cell-${index}`,
          type: "code",
          source: "x".repeat(1024),
          outputs: index === 0 ? template.outputs : [],
          executionCount: null,
          metadata: {},
        }),
    );
    document._resubscribeCells();

    const editor = Object.create(JupyterNotebookEditor.prototype);
    editor.document = document;
    editor.activeCellIndex = 0;
    editor.view = null;
    const projection = editor.getSourceEditorJSON({ includeHistoryState: false });

    assert.equal(projection.cells.length, 1000);
    assert.deepEqual(projection.cells[0].outputs, []);
    assert.ok(JSON.stringify(projection).length < 2 * 1024 * 1024);
    document.destroy();
  });
});
