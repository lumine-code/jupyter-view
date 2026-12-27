const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { NotebookControl } = require("../../lib/execution/notebook-control");
const { notebookTools } = require("../../lib/integrations/notebook-tools");
const Registry = require("../../lib/document/notebook-document-registry");
const AdapterService = require("../../lib/integrations/jupyter-adapter");

describe("live notebook MCP control", () => {
  let registry, control, editors, directory, host;

  beforeEach(async () => {
    for (const name of ["language-json", "language-python", "language-gfm", "language-text"]) {
      const grammar = await lumine.packages.activatePackage(name);
      await grammar.resourceLoadPromise;
    }
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "notebook-mcp-"));
    registry = new Registry();
    editors = [];
    host = {
      getDocumentRegistry: () => registry,
      getNotebookEditors: (document) =>
        editors.filter((editor) => !editor._destroyed && editor.document === document),
      provideJupyterAdapter: () => new AdapterService(),
      async openNotebook(filePath) {
        const editor = await registry.buildEditor(filePath);
        editors.push(editor);
        return editor;
      },
      async newNotebook() {
        const editor = await registry.buildEditor(null);
        editors.push(editor);
        return editor;
      },
    };
    control = new NotebookControl(host);
  });

  afterEach(async () => {
    control.dispose();
    for (const editor of editors) editor.destroy();
    registry.destroy();
    await lumine.fileWatchClient.settlePendingTeardown();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  async function create() {
    const editor = await host.newNotebook();
    await editor._sourceEditorSetupPromise;
    return { editor, document: editor.document, notebookId: editor.document.id };
  }

  async function edit(notebookId, operation, options = {}) {
    return control.editCell({
      notebookId,
      operation,
      expectedRevision: control.getNotebookRevision(notebookId),
      operationId: `${operation}-${Math.random()}`,
      ...options,
    });
  }

  it("rejects oversized operation input before fingerprint serialization", async (t) => {
    const { notebookId, document } = await create();
    const source = {
      toJSON: t.mock.fn(() => {
        throw new Error("Must not serialize");
      }),
    };
    await assert.rejects(
      edit(notebookId, "replace", { cellId: document.cells[0].id, source }),
      (error) => error instanceof Error && /scalar values/.test(error.message),
    );
    assert.equal(source.toJSON.mock.callCount(), 0);
    await assert.rejects(
      edit(notebookId, "replace", { cellId: document.cells[0].id, source: "x".repeat(1000001) }),
      (error) => error instanceof Error && /input budget/.test(error.message),
    );
    assert.equal(document.cells[0].source, "");
  });

  it("discovers unsaved IDs and reads bounded source and outputs without active fallback", async () => {
    const { document, notebookId } = await create();
    document.updateCellSource(0, "x".repeat(5000));
    document.cells[0].addOutput({
      output_type: "display_data",
      data: { "image/png": "a".repeat(200000), "text/plain": "text".repeat(1000) },
    });
    assert.equal(control.listNotebooks().notebooks[0].notebookId, notebookId);
    const snapshot = await control.getNotebookSnapshot({ notebookId });
    assert.equal(snapshot.cells[0].source.text.length, 1000);
    assert.equal(snapshot.cells[0].source.truncated, true);
    const cell = await control.getCellSnapshot({
      notebookId,
      cellId: document.cells[0].id,
      sourceOffset: 4900,
      sourceLimit: 200,
    });
    assert.equal(cell.source.text.length, 100);
    assert.deepEqual(cell.outputs[0].representations[0], {
      mimeType: "image/png",
      kind: "binary",
      chars: 200000,
    });
    assert.ok(JSON.stringify(cell).length < 5000);
    await assert.rejects(
      control.getNotebookSnapshot({ notebookId: "unknown" }),
      (error) => error instanceof Error && /closed|unknown/.test(error.message),
    );
    assert.throws(
      () => control.getNotebookRevision(),
      (error) => error instanceof Error && /explicit notebookId/.test(error.message),
    );
  });

  it("keeps CRUD edits undoable and projected into split views", async () => {
    const { editor, document, notebookId } = await create();
    const split = editor.copy();
    editors.push(split);
    await split._sourceEditorSetupPromise;
    const initialId = document.cells[0].id;
    const added = await edit(notebookId, "insert", {
      source: "answer = 42",
      type: "code",
      beforeCellId: initialId,
    });
    assert.equal(document.cells[0].id, added.cellId);
    assert.equal(split.document.cells[0].source, "answer = 42");
    assert.equal(JSON.parse(editor.sourceEditor.getText()).cells[0].source.join(""), "answer = 42");
    await edit(notebookId, "replace", {
      cellId: added.cellId,
      source: "# heading",
      type: "markdown",
    });
    assert.equal(document.cells[0].type, "markdown");
    editor.undoCellOperation();
    assert.equal(document.cells[0].type, "code");
    assert.equal(document.cells[0].source, "answer = 42");
    await edit(notebookId, "move", { cellId: added.cellId, afterCellId: initialId });
    assert.equal(document.cells[1].id, added.cellId);
    await edit(notebookId, "delete", { cellId: added.cellId });
    assert.deepEqual(
      document.cells.map((cell) => cell.id),
      [initialId],
    );
    const cleared = await edit(notebookId, "delete", { cellId: initialId });
    assert.equal(cleared.cleared, true);
    assert.equal(document.cells[0].id, initialId);
  });

  it("replays an identical operation without duplicating cells and rejects ID reuse or stale edits", async () => {
    const { document, notebookId } = await create();
    const request = {
      notebookId,
      operation: "insert",
      source: "value",
      operationId: "same",
      expectedRevision: control.getNotebookRevision(notebookId),
    };
    const [first, retry] = await Promise.all([
      control.editCell(request),
      control.editCell({ ...request }),
    ]);
    assert.equal(first.cellId, retry.cellId);
    assert.equal(retry.replayed, true);
    assert.equal(document.cells.length, 2);
    await assert.rejects(
      control.editCell({ ...request, source: "changed" }),
      (error) => error instanceof Error && /different arguments/.test(error.message),
    );
    await assert.rejects(
      control.editCell({ ...request, operationId: "stale" }),
      (error) => error instanceof Error && /revision/.test(error.message),
    );
    const revision = control.getNotebookRevision(notebookId);
    document.cells[0].addOutput({ output_type: "stream", name: "stdout", text: "runtime" });
    assert.equal(control.getNotebookRevision(notebookId), revision);
  });

  it("flushes pending user source before validating a mutation revision", async () => {
    const { editor, document, notebookId } = await create();
    const revision = control.getNotebookRevision(notebookId);
    const cell = document.cells[0];
    const view = editor.view.cellViews.get(cell.id);
    view.editor.setText("typed by user");
    view._editorIsDirty = true;
    await assert.rejects(
      control.editCell({
        notebookId,
        cellId: cell.id,
        operation: "replace",
        source: "stale replacement",
        operationId: "stale-user",
        expectedRevision: revision,
      }),
      (error) => error instanceof Error && /revision/.test(error.message),
    );
    assert.equal(document.cells[0].source, "typed by user");
  });

  it("saves the live model, preserves newer edits and refuses implicit overwrites", async () => {
    const { document, notebookId } = await create();
    const filePath = path.join(directory, "saved.ipynb");
    await edit(notebookId, "replace", { cellId: document.cells[0].id, source: "saved source" });
    const request = {
      notebookId,
      path: filePath,
      operationId: "save",
      expectedRevision: control.getNotebookRevision(notebookId),
    };
    const saved = await control.saveNotebook(request);
    assert.equal(saved.saved, true);
    assert.equal(
      JSON.parse(fs.readFileSync(filePath, "utf8")).cells[0].source.join(""),
      "saved source",
    );
    assert.equal((await control.saveNotebook(request)).replayed, true);
    const other = path.join(directory, "other.ipynb");
    fs.writeFileSync(other, "existing");
    await assert.rejects(
      control.saveNotebook({ notebookId, path: other, operationId: "overwrite" }),
      (error) => error instanceof Error && /exists/.test(error.message),
    );
    assert.equal(fs.readFileSync(other, "utf8"), "existing");
  });

  it("restores an untitled file binding after failed Save As without discarding source", async () => {
    const { document, editor, notebookId } = await create();
    document.updateCellSource(0, "unsaved source", editor);
    const destination = path.join(directory, "missing-folder", "failed.ipynb");
    await assert.rejects(
      control.saveNotebook({ notebookId, path: destination, operationId: "failed-save" }),
      (error) => error instanceof Error && /could not be saved/.test(error.message),
    );
    assert.equal(document.filePath, null);
    assert.equal(document.file, null);
    assert.equal(editor.sourceEditor.getPath(), undefined);
    assert.equal(registry.getDocument(destination), undefined);
    assert.equal(document.cells[0].source, "unsaved source");
    assert.equal(document.modified, true);
  });

  it("does not roll back a user's path or source change while a failed save is pending", async (t) => {
    const { document, editor, notebookId } = await create();
    let resolveFailure, started;
    const savingStarted = new Promise((resolve) => {
      started = resolve;
    });
    t.mock.method(document, "save", () => {
      started();
      return new Promise((resolve) => {
        resolveFailure = resolve;
      });
    });
    const destination = path.join(directory, "attempt.ipynb");
    const userPath = path.join(directory, "user.ipynb");
    const pending = control.saveNotebook({
      notebookId,
      path: destination,
      operationId: "user-race",
    });
    await savingStarted;
    document.setPath(userPath);
    document.updateCellSource(0, "new human source", editor);
    resolveFailure(false);
    await assert.rejects(
      pending,
      (error) => error instanceof Error && /could not be saved/.test(error.message),
    );
    assert.equal(document.filePath, userPath);
    assert.equal(editor.sourceEditor.getPath(), userPath);
    assert.equal(document.cells[0].source, "new human source");
  });

  it("restores a file-backed notebook's path after a real Save As write failure", async () => {
    const { document, editor, notebookId } = await create();
    const previousPath = path.join(directory, "previous.ipynb");
    await control.saveNotebook({ notebookId, path: previousPath, operationId: "baseline" });
    document.updateCellSource(0, "still unsaved", editor);
    const destination = path.join(directory, "missing-folder", "failed.ipynb");
    await assert.rejects(
      control.saveNotebook({ notebookId, path: destination, operationId: "failed-as" }),
      (error) => error instanceof Error && /could not be saved/.test(error.message),
    );
    assert.equal(document.filePath, previousPath);
    assert.equal(editor.sourceEditor.getPath(), previousPath);
    assert.equal(registry.getDocument(previousPath), document);
    assert.equal(registry.getDocument(destination), undefined);
    assert.equal(document.cells[0].source, "still unsaved");
    assert.equal(document.modified, true);
    assert.equal(JSON.parse(fs.readFileSync(previousPath, "utf8")).cells[0].source.join(""), "");
  });

  it("preserves a user rename away and back to the attempted path by File identity", async (t) => {
    const { document, notebookId } = await create();
    let resolveFailure, started;
    const savingStarted = new Promise((resolve) => {
      started = resolve;
    });
    t.mock.method(document, "save", () => {
      started();
      return new Promise((resolve) => {
        resolveFailure = resolve;
      });
    });
    const destination = path.join(directory, "attempt.ipynb");
    const pending = control.saveNotebook({
      notebookId,
      path: destination,
      operationId: "roundtrip-race",
    });
    await savingStarted;
    const attemptedFile = document.file;
    document.setPath(path.join(directory, "intermediate.ipynb"));
    document.setPath(destination);
    assert.notEqual(document.file, attemptedFile);
    resolveFailure(false);
    await assert.rejects(
      pending,
      (error) => error instanceof Error && /could not be saved/.test(error.message),
    );
    assert.equal(document.filePath, destination);
  });

  it("requires a fresh generation for create retries and rejects closed notebook handles", async () => {
    const request = {
      operationId: "create",
      expectedGeneration: control.listNotebooks().generation,
      language: "julia",
    };
    const first = await control.createNotebook(request);
    const retry = await control.createNotebook(request);
    assert.equal(first.notebookId, retry.notebookId);
    assert.equal(first.language, "julia");
    assert.equal(control.listNotebooks().total, 1);
    await assert.rejects(
      control.createNotebook({ ...request, operationId: "old", expectedGeneration: "old" }),
      (error) => error instanceof Error && /generation/.test(error.message),
    );
    const adapter = control.getExecutionAdapter(first.notebookId);
    assert.equal(adapter.getAdapterId(), `jupyter-view:${first.notebookId}`);
    editors[0].destroy();
    await assert.rejects(
      control.getNotebookSnapshot({ notebookId: first.notebookId }),
      (error) => error instanceof Error && /closed/.test(error.message),
    );
  });

  it("rejects non-boolean overwrite and unexpected fields before changing file binding or contents", async (t) => {
    const { document, notebookId } = await create();
    const destination = path.join(directory, "protected.ipynb");
    fs.writeFileSync(destination, "protected bytes");
    t.mock.method(document, "save");
    for (const overwrite of ["false", "true", 1, null, {}, []]) {
      assert.throws(
        () =>
          control.saveNotebook({
            notebookId,
            operationId: `invalid-${String(overwrite)}`,
            path: destination,
            overwrite,
          }),
        (error) => error instanceof Error && /boolean/.test(error.message),
      );
    }
    assert.equal(document.save.mock.callCount(), 0);
    assert.equal(document.filePath, null);
    assert.equal(fs.readFileSync(destination, "utf8"), "protected bytes");
    assert.throws(
      () =>
        control.saveNotebook({
          notebookId,
          operationId: "unexpected",
          path: destination,
          overwrite: true,
          action: "edit",
        }),
      (error) => error instanceof Error && /Unexpected/.test(error.message),
    );
    assert.throws(
      () =>
        control.editCell({
          notebookId,
          operation: "delete",
          cellId: document.cells[0].id,
          operationId: "unexpected-cell",
          expectedRevision: control.getNotebookRevision(notebookId),
          action: "save",
        }),
      (error) => error instanceof Error && /Unexpected/.test(error.message),
    );
    await assert.rejects(
      control.getCellSnapshot({
        notebookId,
        cellId: document.cells[0].id,
        includeOutputs: "false",
      }),
      (error) => error instanceof Error && /boolean/.test(error.message),
    );
    await assert.rejects(
      control.getNotebookSnapshot({ notebookId, unexpected: true }),
      (error) => error instanceof Error && /Unexpected/.test(error.message),
    );
    const result = await control.saveNotebook({
      notebookId,
      path: destination,
      operationId: "explicit-true",
      overwrite: true,
    });
    assert.equal(result.saved, true);
    assert.equal(document.save.mock.callCount(), 1);
  });

  it("reuses an explicit file notebook and refuses non-notebook or missing paths", async () => {
    const filePath = path.join(directory, "open.ipynb");
    fs.writeFileSync(
      filePath,
      JSON.stringify({
        nbformat: 4,
        nbformat_minor: 5,
        metadata: {},
        cells: [
          {
            id: "stored",
            cell_type: "code",
            source: "1",
            metadata: {},
            execution_count: null,
            outputs: [],
          },
        ],
      }),
    );
    const request = { path: filePath, expectedGeneration: control.generation, operationId: "open" };
    const first = await control.openNotebook(request);
    const second = await control.openNotebook(request);
    assert.equal(first.notebookId, second.notebookId);
    assert.equal(editors.length, 1);
    await assert.rejects(
      control.openNotebook({ ...request, operationId: "relative", path: "relative.ipynb" }),
      (error) => error instanceof Error && /absolute/.test(error.message),
    );
    await assert.rejects(
      control.openNotebook({
        ...request,
        operationId: "missing",
        path: path.join(directory, "missing.ipynb"),
      }),
    );
  });

  it("retains receipts at capacity and retains failed create attempts without running them twice", async (t) => {
    const request = { expectedGeneration: control.generation, operationId: "original" };
    const first = await control.createNotebook(request);
    for (let index = 1; index < 128; index++) {
      control.operations.set(`reserved-${index}`, {
        fingerprint: "{}",
        settled: true,
        promise: Promise.resolve(),
      });
    }
    await assert.rejects(
      control.createNotebook({ ...request, operationId: "overflow" }),
      (error) => error instanceof Error && /128 operation receipts/.test(error.message),
    );
    assert.equal((await control.createNotebook(request)).notebookId, first.notebookId);
    assert.equal(editors.length, 1);
    control.dispose();
    control = new NotebookControl(host);
    t.mock.method(host, "newNotebook", async () => {
      const editor = await registry.buildEditor(null);
      editors.push(editor);
      throw new Error("setup failed after create");
    });
    const failed = { expectedGeneration: control.generation, operationId: "failed" };
    await assert.rejects(
      control.createNotebook(failed),
      (error) => error instanceof Error && /setup failed/.test(error.message),
    );
    await assert.rejects(
      control.createNotebook(failed),
      (error) => error instanceof Error && /setup failed/.test(error.message),
    );
    assert.equal(host.newNotebook.mock.callCount(), 1);
  });

  it("provides complete execution source or rejects bounds rather than running a preview", async () => {
    const { document, notebookId } = await create();
    document.updateCellSource(0, "full source".repeat(500));
    const snapshot = await control.getExecutionSnapshot({ notebookId });
    assert.equal(snapshot.cells[0].source, document.cells[0].source);
    assert.equal(snapshot.cells[0].sourceRevision, document.cells[0].sourceRevision);
    await assert.rejects(
      control.getExecutionSnapshot({ notebookId, maxSourceChars: 1 }),
      (error) => error instanceof Error && /limit/.test(error.message),
    );
  });

  it("budgets only selected execution cells, excluding unrelated or markdown source", async () => {
    const document = await registry.createUntitledDocument();
    const cell = document.cells[0];
    document.updateCellSource(0, "run_me()");
    document.insertCellsFromData(
      1,
      Array.from({ length: 1001 }, () => ({ cell_type: "markdown", source: "m".repeat(2048) })),
    );
    const notebookId = document.id;
    await assert.rejects(
      control.getExecutionSnapshot({ notebookId }),
      (error) => error instanceof Error && /limit/.test(error.message),
    );
    const selected = await control.getExecutionSnapshot({ notebookId, cellIds: [cell.id] });
    assert.deepEqual(selected.cells, [
      {
        cellId: cell.id,
        index: 0,
        type: "code",
        source: "run_me()",
        sourceRevision: cell.sourceRevision,
      },
    ]);
    const code = await control.getExecutionSnapshot({ notebookId, codeOnly: true });
    assert.deepEqual(code.cells, selected.cells);
    await assert.rejects(
      control.getExecutionSnapshot({ notebookId, cellIds: [cell.id, cell.id] }),
      (error) => error instanceof Error && /unique/.test(error.message),
    );
  });

  it("waits for runtime changes, handles cancellation and bounds pending listeners", async () => {
    const { document, notebookId } = await create();
    const snapshot = await control.getNotebookSnapshot({ notebookId });
    const request = { notebookId, afterRevision: snapshot.changeRevision, timeoutMs: 1000 };
    const wait = control.waitForNotebookChange(request);
    document.cells[0].addOutput({ output_type: "stream", name: "stdout", text: "output" });
    const result = await wait;
    assert.equal(result.changed, true);
    assert.equal(result.revision, snapshot.revision);
    assert.notEqual(result.changeRevision, snapshot.changeRevision);
    const current = await control.getNotebookSnapshot({ notebookId });
    const controller = new AbortController();
    const cancelled = control.waitForNotebookChange(
      { ...request, afterRevision: current.changeRevision },
      { signal: controller.signal },
    );
    controller.abort();
    await assert.rejects(
      cancelled,
      (error) => error instanceof Error && /cancelled/.test(error.message),
    );
    assert.equal(control.waits.size, 0);
    const waits = Array.from({ length: 8 }, () =>
      control.waitForNotebookChange({ ...request, afterRevision: current.changeRevision }),
    );
    await assert.rejects(
      control.waitForNotebookChange({ ...request, afterRevision: current.changeRevision }),
      (error) => error instanceof Error && /eight/.test(error.message),
    );
    control.dispose();
    assert.equal(
      (await Promise.allSettled(waits)).every((result) => result.status === "rejected"),
      true,
    );
    assert.equal(control.waits.size, 0);
  });

  it("reports timeout and close and advertises explicit MCP schemas", async () => {
    // Use an idle document for the timeout so deferred editor updates cannot
    // legitimately win the wait before its timer runs.
    const idle = await registry.createUntitledDocument();
    const read = await control.getNotebookSnapshot({ notebookId: idle.id });
    const timeout = await control.waitForNotebookChange({
      notebookId: idle.id,
      afterRevision: read.changeRevision,
      timeoutMs: 0,
    });
    assert.equal(timeout.kind, "timeout");
    assert.equal(timeout.changed, false);
    idle.destroy();

    const { notebookId, editor, document } = await create();
    const current = control
      .listNotebooks()
      .notebooks.find((entry) => entry.notebookId === notebookId);
    const close = control.waitForNotebookChange({
      notebookId,
      afterRevision: current.changeRevision,
    });
    assert.equal(control.waits.size, 1);
    editor.destroy();
    assert.equal(document.isDestroyed(), true);
    assert.equal(control.records.has(notebookId), false);
    assert.equal(control.waits.size, 0);
    assert.equal((await close).kind, "closed");
    const tools = notebookTools(control);
    assert.ok(tools.map((tool) => tool.name).includes("EditJupyterCell"));
    assert.ok(
      tools
        .find((tool) => tool.name === "EditJupyterCell")
        .inputSchema.required.includes("expectedRevision"),
    );
    assert.equal(
      tools.find((tool) => tool.name === "WaitForJupyterNotebookChange").annotations.readOnlyHint,
      true,
    );
  });

  it("keeps each wait on its captured notebook and preserves the first terminal event", async () => {
    const first = await registry.createUntitledDocument();
    const second = await registry.createUntitledDocument();
    const [a, b] = control.listNotebooks().notebooks;
    const request = { notebookId: a.notebookId, afterRevision: a.changeRevision };
    const one = new AbortController();
    const two = new AbortController();
    const firstWait = control.waitForNotebookChange(request, { signal: one.signal });
    request.notebookId = b.notebookId;
    request.afterRevision = b.changeRevision;
    const secondWait = control.waitForNotebookChange(request, { signal: two.signal });

    second.destroy();
    assert.equal(control.waits.size, 1);
    two.abort();
    one.abort();
    assert.equal(control.waits.size, 0);
    first.destroy();
    await assert.rejects(
      firstWait,
      (error) => error instanceof Error && /cancelled/.test(error.message),
    );
    assert.partialDeepStrictEqual(await secondWait, { notebookId: second.id, closed: true });
  });
});
