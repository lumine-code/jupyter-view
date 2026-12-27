const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const NotebookDocument = require("../../lib/notebook-document");
const JupyterNotebookEditor = require("../../lib/jupyter-notebook-editor");
const JupyterAdapterService = require("../../lib/integrations/jupyter-adapter");

describe("jupyter adapter kernel language", () => {
  let document_;
  let editor;
  let adapter;

  beforeEach(async () => {
    await lumine.packages.activatePackage("language-python");
    await lumine.packages.activatePackage("language-ipython");
    await lumine.packages.activatePackage("language-json");
    await lumine.packages.activatePackage("language-text");
    document_ = new NotebookDocument(null);
    await document_.initialize();
    editor = new JupyterNotebookEditor(document_);
    await editor._sourceEditorSetupPromise;
    adapter = new JupyterAdapterService().getAdapterForItem(editor);
  });

  afterEach(() => {
    if (!editor._destroyed) editor.destroy();
    if (document_.refCount <= 0) document_.destroy();
  });

  it("uses the shared document as the stable kernel owner", () => {
    assert.equal(adapter.getPaneItem(), editor);
    assert.equal(adapter.getKernelOwner(), document_);
    assert.equal(adapter.getAdapterId(), `jupyter-view:${document_.id}`);

    const split = editor.copy();
    const splitAdapter = new JupyterAdapterService().getAdapterForItem(split);
    assert.equal(splitAdapter.getKernelOwner(), document_);
    assert.equal(splitAdapter.getAdapterId(), adapter.getAdapterId());
    split.destroy();
  });

  it("keeps a cell syntax override separate from the notebook kernel grammar", () => {
    editor.setCellLanguage(0, "json");
    const target = adapter.getRunTarget(document_.getCell(0).id);
    assert.equal(target.grammar.scopeName, "source.json");
    assert.equal(adapter.getKernelLanguage(), "python");
    assert.equal(adapter.getKernelGrammar().scopeName, "source.python");
  });

  it("does not read source for a None cell and resumes after restoring its grammar", () => {
    const cell = document_.getCell(0);
    document_.updateCellSource(0, "original()");
    editor.setCellLanguage(0, lumine.grammars.nullGrammar.scopeName);
    const source = Object.getOwnPropertyDescriptor(cell, "source");
    Object.defineProperty(cell, "source", {
      configurable: true,
      get() {
        throw new Error("None cell source must not be read");
      },
    });
    try {
      const target = adapter.getRunTarget(cell.id);
      assert.equal(target.grammar, lumine.grammars.nullGrammar);
      assert.equal(target.executable, false);
      assert.equal(target.source, "");
    } finally {
      if (source) Object.defineProperty(cell, "source", source);
      else delete cell.source;
    }
    assert.equal(cell.source, "original()");
    assert.equal(editor.getCellEditorById(cell.id).getText(), "original()");
    const serialized = document_.toJSON().cells[0];
    assert.equal(serialized.source.join(""), "original()");
    assert.equal(serialized.metadata.vscode.languageId, lumine.grammars.nullGrammar.scopeName);
    editor.setCellLanguage(0, "python");
    const target = adapter.getRunTarget(cell.id);
    assert.equal(target.executable, true);
    assert.equal(target.source, "original()");
  });

  it("pauses and resumes magic analysis across notebook splits without losing source", async (t) => {
    const cell = document_.getCell(0);
    document_.updateCellSource(0, "%%time\noriginal()\n");
    const split = editor.copy();
    await split._sourceEditorSetupPromise;
    const views = [editor, split].map((item) => item.view.cellViews.get(cell.id));
    const prefixes = views.map((view) => t.mock.method(view._magicPrefix, "get"));
    try {
      editor.setCellLanguage(0, lumine.grammars.nullGrammar.scopeName);
      for (const view of views) {
        assert.equal(view.editor.getGrammar(), lumine.grammars.nullGrammar);
        assert.equal(view._magicDecoration, null);
        assert.equal(view.rootRangesDisposable, null);
      }
      const source = "\n%%time\nchanged()\n";
      document_.updateCellSource(0, source);
      prefixes.forEach((prefix) => assert.equal(prefix.mock.callCount(), 0));
      editor.setCellLanguage(0, "python");
      for (const view of views) {
        assert.equal(view.editor.getGrammar().scopeName, "source.python");
        assert.notEqual(view._magicDecoration, null);
        assert.equal(view.editor.getText(), source);
      }
      prefixes.forEach((prefix) => assert.ok(prefix.mock.callCount() > 0));
    } finally {
      split.destroy();
    }
  });

  it("derives an explicit kernel's language without consulting a cell grammar", () => {
    editor.setCellLanguage(0, "json");
    assert.equal(
      adapter.getKernelLanguage({ name: "julia-1.11", display_name: "Julia 1.11" }),
      "julia",
    );
    assert.equal(adapter.getKernelLanguage({ name: "ir", language: "R" }), "r");
    assert.equal(
      adapter.getKernelGrammar({ name: "no-grammar", language: "unobtainium" }).scopeName,
      "text.plain",
    );
  });

  it("atomically replaces kernelspec and language_info after a successful binding", (t) => {
    document_.metadata = {
      custom: { keep: true },
      kernelspec: { name: "python3", display_name: "Python 3", language: "python" },
      language_info: { name: "python", version: "3.10", stale: true },
    };
    const changes = [];
    document_.onDidChange((event) => changes.push(event));
    const update = t.mock.method(editor.view, "update");

    const languageInfo = { name: "C++", version: "17", mimetype: "text/x-c++src" };
    assert.equal(
      adapter.setKernelSpec(
        { name: "xeus-cpp17", display_name: "C++ 17", language: "cpp" },
        languageInfo,
      ),
      true,
    );

    assert.deepEqual(document_.metadata, {
      custom: { keep: true },
      kernelspec: { name: "xeus-cpp17", display_name: "C++ 17", language: "C++" },
      language_info: languageInfo,
    });
    assert.equal(changes.length, 1);
    assert.equal(changes[0].reason, "notebook-metadata");
    assert.ok(update.mock.callCount() > 0);
    assert.equal(adapter.getKernelLanguage(), "cpp");
  });

  it("does not alter metadata for an invalid kernelspec", () => {
    const metadata = structuredClone(document_.metadata);
    assert.equal(adapter.setKernelSpec(null, { name: "R" }), false);
    assert.deepEqual(document_.metadata, metadata);
  });

  it("fully refreshes every cell when source JSON changes metadata and one source", async (t) => {
    document_.insertCell(1, "code");
    editor.commitSourceEditorSnapshot("test-setup");
    const otherCell = document_.getCell(1);
    await globalThis.conditionPromise(() => editor.getCellEditorById(otherCell.id));
    const otherView = editor.view.cellViews.get(otherCell.id);
    const update = t.mock.method(otherView, "update");
    const sourceEditor = editor.getFileTextEditor();
    const source = JSON.parse(sourceEditor.getText());
    source.cells[0].source = ["changed"];
    source.metadata.kernelspec = {
      name: "unobtainium",
      display_name: "Unobtainium",
      language: "unobtainium",
    };
    source.metadata.language_info = { name: "unobtainium", version: "1" };

    sourceEditor.setText(JSON.stringify(source, null, 2));
    await globalThis.conditionPromise(() => adapter.getKernelLanguage() === "unobtainium");
    await globalThis.conditionPromise(
      () => editor.getCellEditorById(otherCell.id)?.getGrammar()?.scopeName === "text.plain",
    );

    assert.ok(update.mock.callCount() > 0);
    assert.equal(document_.getCell(0).source, "changed");
    assert.deepEqual(document_.metadata.language_info, { name: "unobtainium", version: "1" });
  });

  it("updates a cell grammar when the same source edit changes another cell", async () => {
    document_.insertCell(1, "code");
    editor.commitSourceEditorSnapshot("test-setup");
    const firstCell = document_.getCell(0);
    const secondCell = document_.getCell(1);
    await globalThis.conditionPromise(() => editor.getCellEditorById(secondCell.id));
    const sourceEditor = editor.getFileTextEditor();
    const source = JSON.parse(sourceEditor.getText());
    source.cells[0].metadata = { vscode: { languageId: "json" } };
    source.cells[1].source = ["changed"];

    sourceEditor.setText(JSON.stringify(source, null, 2));
    await globalThis.conditionPromise(
      () => editor.getCellEditorById(firstCell.id)?.getGrammar()?.scopeName === "source.json",
    );

    assert.equal(document_.getCell(0).metadata.vscode.languageId, "json");
    assert.equal(document_.getCell(1).source, "changed");
  });

  it("uses stable cell ids for active, selected, and run targets", async () => {
    const first = document_.getCell(0);
    const second = document_.insertCell(1, "code");
    await globalThis.conditionPromise(() => editor.getCellEditorById(second.id));
    editor.setActiveCell(1);
    editor.view.selectedCells = new Set([0, 1]);

    assert.equal(adapter.getActiveTargetId(), second.id);
    assert.deepEqual(adapter.getSelectedTargetIds(), [first.id, second.id]);
    assert.deepEqual(adapter.getRunTargetIds("all"), [first.id, second.id]);
    assert.partialDeepStrictEqual(adapter.getRunTarget(second.id), { id: second.id, index: 1 });
    assert.equal(adapter.getRunTarget(1), null);

    adapter.setActiveTargetId(first.id);
    assert.equal(editor.activeCellIndex, 0);
  });

  it("resolves delayed execution callbacks by cell id after structural edits", (t) => {
    const original = document_.getCell(0);
    original.source = "original";
    const neighbor = document_.insertCell(1, "code");
    neighbor.source = "neighbor";
    const target = adapter.getRunTarget(original.id);
    assert.equal(target.index, 0);

    const inserted = document_.insertCell(0, "code");
    inserted.source = "inserted";
    document_.moveCell(1, 2);
    assert.equal(document_.getCell(2), original);
    assert.equal(adapter.getRunTarget(original.id).index, 2);

    adapter.beginTargetExecution(target);
    adapter.appendTargetOutput(target, { output_type: "stream", name: "stdout", text: "right" });
    adapter.setTargetExecutionCount(target, 17);
    adapter.finishTargetExecution(target, { lastExecutionTime: "0.1s" });

    assert.deepEqual(original.outputs, [{ output_type: "stream", name: "stdout", text: "right" }]);
    assert.equal(original.executionCount, 17);
    assert.equal(original.status, null);
    assert.equal(original.lastRunTimeText, "0.1s");
    assert.deepEqual(inserted.outputs, []);
    assert.deepEqual(neighbor.outputs, []);

    document_.deleteCell(2);
    editor.setActiveCell(0);
    const setActiveCell = t.mock.method(editor, "setActiveCell");
    adapter.beginTargetExecution(target);
    adapter.appendTargetOutput(target, { output_type: "stream", name: "stdout", text: "wrong" });
    adapter.setTargetExecutionCount(target, 99);
    adapter.finishTargetExecution(target, { lastExecutionTime: "9s" });
    adapter.focusTarget(target);
    adapter.focusTargetEditor(target);

    assert.deepEqual(inserted.outputs, []);
    assert.equal(inserted.executionCount, null);
    assert.deepEqual(neighbor.outputs, []);
    assert.equal(neighbor.executionCount, null);
    assert.equal(setActiveCell.mock.callCount(), 0);
    assert.equal(editor.activeCellIndex, 0);
  });

  it("tracks parallel executions of one cell independently", (t) => {
    const cell = document_.getCell(0);
    const firstRun = adapter.getRunTarget(cell.id);
    const secondRun = adapter.getRunTarget(cell.id);
    const setRunning = t.mock.method(cell, "setRunning");
    const clearRunning = t.mock.method(cell, "clearRunning");

    adapter.clearTargetOutputs(firstRun);
    adapter.clearTargetOutputs(secondRun);
    adapter.beginTargetExecution(firstRun);
    adapter.beginTargetExecution(secondRun);
    assert.notEqual(adapter._executionStartTimes.get(firstRun), undefined);
    assert.notEqual(adapter._executionStartTimes.get(secondRun), undefined);
    assert.equal(setRunning.mock.callCount(), 1);

    adapter.cancelTargetExecution(firstRun);
    adapter.finishTargetExecution(firstRun, { lastExecutionTime: "first" });
    assert.equal(clearRunning.mock.callCount(), 0);
    assert.equal(adapter._executionStartTimes.has(firstRun), false);
    assert.equal(adapter._executionStartTimes.has(secondRun), true);

    adapter.finishTargetExecution(secondRun, { lastExecutionTime: "second" });
    assert.equal(clearRunning.mock.callCount(), 1);
    assert.equal(adapter._executionStartTimes.has(secondRun), false);
    assert.equal(cell.lastRunTimeText, "second");
  });

  it("retires a finished job once before its lease is disposed", (t) => {
    const cell = document_.getCell(0);
    const target = adapter.getRunTarget(cell.id);
    const clear = t.mock.method(cell, "clearRunning");
    const lease = adapter.beginTargetExecution(target);
    adapter.finishTargetExecution(target, { lastExecutionTime: "done" });
    lease.dispose();
    lease.dispose();
    adapter.finishTargetExecution(target, { lastExecutionTime: "late" });
    assert.equal(clear.mock.callCount(), 1);
    assert.equal(cell.lastRunTimeText, "done");
    assert.equal(adapter._executionStartTimes.has(target), false);
  });

  it("retires only a cancelled lease while another job keeps the cell running", (t) => {
    const cell = document_.getCell(0);
    const first = adapter.getRunTarget(cell.id);
    const second = adapter.getRunTarget(cell.id);
    const clear = t.mock.method(cell, "clearRunning");
    const previous = adapter.beginTargetExecution(first);
    const current = adapter.beginTargetExecution(second);
    previous.dispose();
    previous.dispose();
    assert.equal(adapter._executionStartTimes.has(first), false);
    assert.equal(adapter._executionStartTimes.has(second), true);
    assert.equal(clear.mock.callCount(), 0);
    assert.notEqual(cell.startTime, null);
    adapter.finishTargetExecution(second, { lastExecutionTime: "current" });
    current.dispose();
    assert.equal(clear.mock.callCount(), 1);
    assert.equal(cell.lastRunTimeText, "current");
  });

  it("keeps a replacement job when an older lease used the same target object", () => {
    const cell = document_.getCell(0);
    const target = adapter.getRunTarget(cell.id);
    const previous = adapter.beginTargetExecution(target);
    const current = adapter.beginTargetExecution(target);
    previous.dispose();
    assert.equal(adapter._executionStartTimes.has(target), true);
    assert.notEqual(cell.startTime, null);
    adapter.finishTargetExecution(target, { lastExecutionTime: "replacement" });
    current.dispose();
    assert.equal(cell.startTime, null);
    assert.equal(cell.lastRunTimeText, "replacement");
  });

  it("does not mutate destroyed document models when its lease is disposed late", (t) => {
    const cell = document_.getCell(0);
    const clear = t.mock.method(cell, "clearRunning");
    const lease = adapter.beginTargetExecution(adapter.getRunTarget(cell.id));
    editor.destroy();
    assert.equal(document_.isDestroyed(), true);
    assert.doesNotThrow(() => lease.dispose());
    assert.equal(clear.mock.callCount(), 0);
  });

  it("rolls back partially subscribed begin state and permits a healthy retry", (t) => {
    const { Disposable } = require("lumine");
    const disposed = t.mock.fn();
    const session = {
      onDidChangeExecutionState: () => new Disposable(disposed),
      onDidChangeGeneration() {
        throw new Error("observer rejected");
      },
    };
    const cell = document_.getCell(0);
    const target = adapter.getRunTarget(cell.id);
    const running = t.mock.method(cell, "setRunning");
    assert.throws(
      () => adapter.beginTargetExecution(target, { kernel: session }),
      (error) => error instanceof Error && error.message === "observer rejected",
    );
    assert.equal(disposed.mock.callCount(), 1);
    assert.equal(running.mock.callCount(), 0);
    assert.equal(adapter._executionStartTimes.has(target), false);
    session.onDidChangeGeneration = () => new Disposable();
    const lease = adapter.beginTargetExecution(target, { kernel: session });
    lease.dispose();
    assert.equal(running.mock.callCount(), 1);
    assert.equal(cell.startTime, null);
  });

  it("releases a timer installed before a running-state hook rejects begin", (t) => {
    const cell = document_.getCell(0);
    const target = adapter.getRunTarget(cell.id);
    const setRunning = cell.setRunning;
    t.mock.method(cell, "setRunning", () => {
      setRunning.call(cell);
      throw new Error("running hook rejected");
    });
    assert.throws(
      () => adapter.beginTargetExecution(target),
      (error) => error instanceof Error && error.message === "running hook rejected",
    );
    assert.equal(cell.startTime, null);
    assert.equal(cell._runningTimer, null);
    assert.equal(adapter._executionStartTimes.has(target), false);
  });

  it("rolls back both observer groups when provenance subscription rejects begin", (t) => {
    const { Emitter } = require("lumine");
    const events = new Emitter();
    let generations = 0;
    const session = {
      generation: 1,
      onDidChangeExecutionState: (callback) => events.on("state", callback),
      onDidChangeGeneration(callback) {
        if (++generations === 2) throw new Error("provenance observer rejected");
        return events.on("generation", callback);
      },
    };
    const cell = document_.getCell(0);
    const target = adapter.getRunTarget(cell.id);
    const running = t.mock.method(cell, "setRunning");
    assert.throws(
      () => adapter.beginTargetExecution(target, { kernel: session }),
      (error) => error instanceof Error && error.message === "provenance observer rejected",
    );
    assert.equal(events.handlersByEventName.state, undefined);
    assert.equal(events.handlersByEventName.generation, undefined);
    assert.equal(running.mock.callCount(), 0);
    assert.equal(adapter._executionStartTimes.has(target), false);
    events.dispose();
  });

  it("returns a safely disposable lease after the document closes reentrantly during begin", (t) => {
    const cell = document_.getCell(0);
    const target = adapter.getRunTarget(cell.id);
    const setRunning = cell.setRunning;
    t.mock.method(cell, "setRunning", () => {
      setRunning.call(cell);
      document_.destroy();
    });
    const clear = t.mock.method(cell, "clearRunning");
    const lease = adapter.beginTargetExecution(target);
    assert.equal(typeof lease.dispose, "function");
    assert.doesNotThrow(() => lease.dispose());
    assert.equal(clear.mock.callCount(), 0);
    assert.equal(cell._runningTimer, null);
  });

  it("clears shared document timers for session shutdown through any API", (t) => {
    const { Emitter } = require("lumine");
    const events = new Emitter();
    const session = {
      generation: 1,
      onDidChangeExecutionState: (callback) => events.on("state", callback),
      onDidChangeGeneration: (callback) => events.on("generation", callback),
    };
    const target = adapter.getRunTarget(document_.getCell(0).id);
    const clear = t.mock.method(document_, "clearAllCellTimers");
    adapter.beginTargetExecution(target, { kernel: session });
    adapter.beginTargetExecution(adapter.getRunTarget(target.id), { kernel: session });
    assert.equal(events.handlersByEventName.state.length, 2);
    events.emit("state", "shutting-down");
    assert.equal(clear.mock.callCount(), 1);
    assert.equal(adapter._executionStartTimes.has(target), false);
    events.dispose();
  });

  it("releases retired session observers while the notebook document stays open", () => {
    const { Emitter } = require("lumine");
    const events = new Emitter();
    const session = {
      generation: 1,
      onDidChangeExecutionState: (callback) => events.on("state", callback),
      onDidChangeGeneration: (callback) => events.on("generation", callback),
      onDidDestroy: (callback) => events.on("destroy", callback),
    };
    adapter.beginTargetExecution(adapter.getRunTarget(document_.getCell(0).id), {
      kernel: session,
    });
    assert.equal(events.handlersByEventName.state.length, 2);
    events.emit("destroy");
    assert.equal(events.handlersByEventName.state, undefined);
    assert.equal(events.handlersByEventName.generation, undefined);
    assert.equal(document_.isDestroyed(), false);
    events.dispose();
  });

  it("keeps a replacement session's timers when the previous session finishes shutting down", (t) => {
    const { Emitter } = require("lumine");
    const previousEvents = new Emitter();
    const previous = {
      generation: 1,
      onDidChangeExecutionState: (callback) => previousEvents.on("state", callback),
      onDidDestroy: (callback) => previousEvents.on("destroy", callback),
    };
    const first = adapter.getRunTarget(document_.getCell(0).id);
    adapter.beginTargetExecution(first, { kernel: previous });
    adapter.finishTargetExecution(first, { lastExecutionTime: "first" });
    const current = adapter.getRunTarget(first.id);
    adapter.beginTargetExecution(current, { kernel: { generation: 1 } });
    const clear = t.mock.method(document_, "clearAllCellTimers");
    previousEvents.emit("state", "shutting-down");
    previousEvents.emit("destroy");
    assert.equal(clear.mock.callCount(), 0);
    assert.equal(adapter._executionStartTimes.has(current), true);
    adapter.finishTargetExecution(current, { lastExecutionTime: "current" });
    assert.equal(document_.getCell(0).lastRunTimeText, "current");
    previousEvents.dispose();
  });
});
