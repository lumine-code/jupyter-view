const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { TextBuffer } = require("lumine");

describe("snapshot notebook search", () => {
  let adapter, document, editors;
  function setup(sources, mounted = true) {
    const CellModel = require("../../lib/cell-model"),
      Document = require("../../lib/notebook-document");
    document = new Document();
    document.cells = sources.map(
      (source, index) => new CellModel({ id: `search-${index}`, type: "code", source }),
    );
    editors = [];
    const cellViews = new Map();
    if (mounted)
      document.cells.forEach((cell) => {
        const buffer = new TextBuffer();
        buffer.setTextInRange(buffer.getRange(), cell.getSourceSnapshot(), {
          normalizeLineEndings: false,
        });
        buffer.clearUndoStack();
        const editor = lumine.workspace.buildTextEditor({ buffer, autoHeight: false });
        editors.push(editor);
        cellViews.set(cell.id, { editor, focus() {} });
      });
    const notebook = {
      document,
      activeCellIndex: 0,
      setActiveCell(index) {
        this.activeCellIndex = index;
      },
      view: { cellViews, getCellView: (id) => cellViews.get(id), setMode() {}, scrollToCell() {} },
    };
    adapter = new (require("../../lib/notebook-search"))(notebook);
    return notebook;
  }
  const query = (regex) => ({
    findPattern: regex.source,
    useRegex: true,
    getFindPatternRegex: () => regex,
  });
  afterEach(() => {
    adapter?.destroy();
    for (const editor of editors ?? []) editor.destroy();
    document?.destroy();
  });

  it("counts dense sources exactly without retaining one match per occurrence", async (t) => {
    setup(["x ".repeat(100000)]);
    t.mock.method(editors[0], "getText", () => {
      throw new Error("Whole cell string");
    });
    t.mock.getter(document.cells[0], "source", () => {
      throw new Error("Whole model string");
    });
    await adapter.search(query(/x/g));
    assert.equal(adapter.getResultCount(), 100000);
    assert.equal(adapter.currentResult, null);
    assert.ok(adapter.states[0].session.checkpoints.length < 100000);
    editors[0].setCursorBufferPosition([0, 199990]);
    assert.equal((await adapter.selectNext()).found, true);
    assert.equal(adapter.getCurrentResultIndex(), 99996);
  });

  it("only touches the previous result and preserves unrelated cell highlights", async (t) => {
    setup(["a x", "other", "b x"]);
    const unrelated = editors[1].markBufferRange([
      [0, 0],
      [0, 2],
    ]);
    const decoration = editors[1].decorateMarker(unrelated, {
      type: "highlight",
      class: "find-result",
    });
    const inspect = t.mock.method(editors[1], "getDecorations");
    const readSelection = t.mock.method(editors[1], "getSelectedBufferRange");
    await adapter.search(query(/x/g));
    assert.equal((await adapter.selectFirstFromCursor()).found, true);
    assert.equal(adapter.hasSelectionMatchingResult(), true);
    const firstLayer = adapter.presentation.layer;
    assert.equal((await adapter.selectNext()).found, true);
    assert.equal(firstLayer.isDestroyed(), true);
    assert.equal(editors[0].getSelectedBufferRange().isEmpty(), true);
    assert.equal(editors[2].getSelectedText(), "x");
    const lastLayer = adapter.presentation.layer;
    adapter.deactivate();
    assert.equal(lastLayer.isDestroyed(), true);
    assert.equal(inspect.mock.callCount(), 0);
    assert.equal(readSelection.mock.callCount(), 0);
    assert.equal(decoration.isDestroyed(), false);
  });

  for (const change of ["editing", "remounting"]) {
    it(`leaves a same-range selection owned by the user after ${change}`, async () => {
      const notebook = setup(["abc"]);
      await adapter.search(query(/abc/g));
      await adapter.selectFirstFromCursor();
      let editor = editors[0];
      if (change === "editing") editor.setText("xyz");
      else {
        editor = editor.copy();
        editors.push(editor);
        notebook.view.getCellView(document.cells[0].id).editor = editor;
      }
      editor.setSelectedBufferRange([
        [0, 0],
        [0, 3],
      ]);
      assert.equal(adapter.hasSelectionMatchingResult(), false);
      adapter.deactivate();
      assert.equal(editor.getSelectedText(), change === "editing" ? "xyz" : "abc");
    });
  }

  it("clears the previous result when the next query belongs to another cell", async () => {
    setup(["alpha", "beta"]);
    await adapter.search(query(/alpha/g));
    await adapter.selectFirstFromCursor();
    await adapter.search(query(/beta/g));
    await adapter.selectFirstFromCursor();
    assert.deepEqual(
      editors.map((editor) => editor.getSelectedText()),
      ["", "beta"],
    );
    adapter.deactivate();
    assert.deepEqual(
      editors.map((editor) => editor.getSelectedText()),
      ["", ""],
    );
  });

  it("keeps a query started by the previous selection's cleanup", async () => {
    setup(["abc abc"]);
    await adapter.search(query(/abc/g));
    await adapter.selectFirstFromCursor();
    let replacement;
    const change = editors[0].onDidChangeSelectionBufferRange(() => {
      change.dispose();
      replacement = adapter.search(query(/a/g));
    });
    adapter.deactivate();
    await replacement;
    assert.equal(adapter.getResultCount(), 2);
    assert.equal(adapter.global.source, "a");
    assert.equal((await adapter.selectNext()).found, true);
    assert.equal(editors[0].getSelectedText(), "a");
  });

  it("recounts only the edited buffer and keeps navigation checkpoints in other cells", async (t) => {
    const notebook = setup(["x x", "none", "tail x"]);
    await adapter.search(query(/x/g));
    const scans = editors.map((editor) => t.mock.method(editor.getBuffer(), "createSearch"));
    const last = adapter.states[2].session;
    const refreshed = new Promise((resolve) => {
      const updates = adapter.onDidUpdate(() => {
        if (adapter.isPending()) return;
        updates.dispose();
        resolve();
      });
    });
    editors[1].setText("x x x");
    await refreshed;
    assert.deepEqual(
      scans.map((scan) => scan.mock.callCount()),
      [0, 1, 0],
    );
    assert.equal(adapter.states[2].session, last);
    assert.equal(adapter.getResultCount(), 6);
    notebook.activeCellIndex = 2;
    assert.equal((await adapter.selectFirstFromCursor()).found, true);
    assert.equal(adapter.getCurrentResultIndex(), 5);
  });

  it("keeps unchanged private buffers, invalidates the query flags and releases them on deactivation", async () => {
    setup(["x X", "none"], false);
    await adapter.search(query(/x/g));
    const [first, second] = adapter.states;
    const original = first.session;
    document.updateCellSource(1, "x");
    await adapter.dataChanged();
    assert.equal(adapter.states[0].session, original);
    assert.equal(second.buffer.isDestroyed(), true);
    assert.equal(adapter.getResultCount(), 2);
    await adapter.search(query(/x/gi));
    assert.equal(adapter.states[0].buffer, first.buffer);
    assert.equal(adapter.getResultCount(), 3);
    const buffers = adapter.states.map((state) => state.buffer);
    adapter.deactivate();
    assert.equal(
      buffers.every((buffer) => buffer.isDestroyed()),
      true,
    );
    assert.ok(adapter.getResultCount() === 0);
    assert.deepEqual(adapter.states, []);
  });

  it("switches between a mounted buffer and the model even when their revisions coincide", async () => {
    const notebook = setup(["x"]);
    const cell = document.cells[0];
    const view = notebook.view.cellViews.get(cell.id);
    editors[0].setText("x x");
    await adapter.search(query(/x/g));
    assert.equal(adapter.getResultCount(), 2);
    notebook.view.cellViews.delete(cell.id);
    await adapter.dataChanged();
    assert.equal(adapter.getResultCount(), 1);
    const privateBuffer = adapter.states[0].buffer;
    notebook.view.cellViews.set(cell.id, view);
    await adapter.dataChanged();
    assert.equal(privateBuffer.isDestroyed(), true);
    assert.equal(editors[0].isDestroyed(), false);
    assert.equal(adapter.getResultCount(), 2);
  });

  it("keeps the query installed by a synchronous update listener", async () => {
    setup(["x y y"], false);
    let newer;
    const subscription = adapter.onDidUpdate(() => {
      subscription.dispose();
      newer = adapter.search(query(/y/g));
    });
    const older = adapter.search(query(/x/g));
    await Promise.all([older, newer]);
    assert.equal(adapter.scanPromise, newer);
    assert.equal(adapter.getResultCount(), 2);
    assert.equal((await adapter.selectFirstFromCursor()).found, true);
    assert.equal(adapter.currentResult.start, 2);
  });

  it("drops late navigation when the notebook is deactivated and searched again", async (t) => {
    const notebook = setup(["x y y"], false);
    await adapter.search(query(/x/g));
    const result = Promise.withResolvers();
    const session = adapter.states[0].session;
    t.mock.method(
      session,
      "withSignal",
      (
        (value) => () =>
          value
      )({ findNear: () => result.promise }),
    );
    t.mock.method(notebook, "setActiveCell", () => {});
    const pending = adapter.selectNext();
    adapter.deactivate();
    await adapter.search(query(/y/g));
    result.resolve({ index: 0, start: 0, end: 1 });
    assert.deepEqual(await pending, { found: false, wrapped: null });
    assert.equal(notebook.setActiveCell.mock.callCount(), 0);
    assert.equal(adapter.getCurrentResultIndex(), -1);
    assert.equal(adapter.getResultCount(), 2);
  });

  it("stops revealing a cell when activating it synchronously changes the search target", async (t) => {
    const notebook = setup(["x"]);
    await adapter.search(query(/x/g));
    t.mock.method(notebook, "setActiveCell", () => adapter.deactivate());
    t.mock.method(notebook.view, "setMode", () => {});
    t.mock.method(editors[0], "setSelectedBufferRange", () => {});
    assert.equal((await adapter.selectFirstFromCursor()).found, false);
    assert.equal(notebook.view.setMode.mock.callCount(), 0);
    assert.equal(editors[0].setSelectedBufferRange.mock.callCount(), 0);
    assert.ok(adapter.getResultCount() === 0);
  });

  it("can navigate back to a Markdown cell whose editor was retired during reveal", async (t) => {
    const notebook = setup(["x", "x"]);
    await adapter.search(query(/x/g));
    const first = document.cells[0];
    const activate = notebook.setActiveCell.bind(notebook);
    t.mock.method(notebook, "setActiveCell", (index) => {
      activate(index);
      if (index === 1) {
        notebook.view.cellViews.delete(first.id);
        editors[0].destroy();
      }
    });
    assert.equal((await adapter.selectNext()).found, true);
    assert.equal(notebook.activeCellIndex, 1);
    assert.equal((await adapter.selectPrevious()).found, true);
    assert.ok(notebook.activeCellIndex === 0);
    await adapter.scanPromise;
    assert.equal(adapter.getResultCount(), 2);
  });

  it("ignores an obsolete counter's late progress after a partial result", async (t) => {
    setup(["x y y"]);
    const buffer = editors[0].getBuffer();
    const search = buffer.createSearch.bind(buffer);
    const pending = Promise.withResolvers();
    let progress, signal;
    t.mock.method(buffer, "createSearch", (regex, options) => {
      const session = search(regex, options);
      if (regex.source === "x") {
        signal = options.signal;
        session.collect = ({ onProgress }) => {
          progress = onProgress;
          progress({ count: 1, complete: false });
          return pending.promise;
        };
      }
      return session;
    });
    const older = adapter.search(query(/x/g));
    assert.equal(adapter.getResultCount(), 1);
    await adapter.search(query(/y/g));
    assert.equal(signal.aborted, true);
    progress({ count: 100, complete: true });
    pending.reject(new Error("late failure"));
    await older;
    assert.equal(adapter.getResultCount(), 2);
    assert.equal(adapter.isPending(), false);
    assert.equal(adapter.queryError, null);
  });

  it("never turns a single replacement into replace-all when navigation changes the query", async () => {
    setup(["x y y"], false);
    await adapter.search(query(/x/g));
    adapter.onDidChangeCurrentResult(() => adapter.search(query(/y/g)));
    assert.ok((await adapter.replaceCurrentMatch("other")) === 0);
    await adapter.scanPromise;
    assert.equal(document.cells[0].source, "x y y");
    assert.equal(adapter.getResultCount(), 2);
  });

  it("searches unmounted cells larger than a runtime string without materialization", async (t) => {
    const buffer = new TextBuffer("x".repeat(32768));
    let source = buffer.getTextSnapshot();
    while (source.length <= require("node:buffer").constants.MAX_STRING_LENGTH)
      source = source.replace(source.length, source.length, source);
    source = source.replace(source.length, source.length, "\nneedle");
    buffer.destroy();
    setup([source], false);
    t.mock.getter(document.cells[0], "source", () => {
      throw new Error("Whole model string");
    });
    await adapter.search(query(/needle/g));
    assert.equal(adapter.getResultCount(), 1);
    assert.equal((await adapter.selectFirstFromCursor()).found, true);
    assert.equal(adapter.currentResult.start, source.length - 6);
  });

  it("atomically replaces every cell with exact mounted markers and coherent model events", async () => {
    setup(["x gap x", "x tail"]);
    const firstBuffer = editors[0].getBuffer();
    const tracked = [];
    const layer = firstBuffer.addMarkerLayer({
      trackRanges(entries) {
        tracked.push(firstBuffer.getText());
        return entries.map(({ id }) => ({ id, range: firstBuffer.getRange() }));
      },
    });
    layer.markRange(firstBuffer.getRange(), { invalidate: "never" });
    const marker = editors[0].getBuffer().markRange(
      [
        [0, 2],
        [0, 5],
      ],
      { invalidate: "never" },
    );
    const seen = [];
    editors[0]
      .getBuffer()
      .onDidChangeText(() =>
        seen.push(document.cells.map((cell) => cell.getSourceSnapshot().toString())),
      );
    await adapter.search(query(/x/g));
    assert.equal(await adapter.replaceAll("long"), 3);
    assert.deepEqual(tracked, ["long gap x", "long gap long"]);
    assert.deepEqual(seen, [["long gap long", "long tail"]]);
    assert.deepEqual(marker.getRange().serialize(), [
      [0, 5],
      [0, 8],
    ]);
    assert.equal(editors[1].getBuffer().getText(), "long tail");
    await adapter.scanPromise;
    assert.ok(adapter.getResultCount() === 0);
  });

  it("preserves full regex replacement context and zero-width matches", async () => {
    setup(["abc\nabc"]);
    await adapter.search(query(/(?<=a)(b)(?=c)/g));
    assert.equal(await adapter.replaceAll("[$1]"), 2);
    assert.equal(document.cells[0].getSourceSnapshot().toString(), "a[b]c\na[b]c");
    await adapter.search(query(/^/gm));
    assert.equal(adapter.getResultCount(), 2);
    assert.equal(await adapter.replaceAll("_"), 2);
    assert.equal(document.cells[0].getSourceSnapshot().toString(), "_a[b]c\n_a[b]c");
  });

  it("drops an obsolete query while keeping the new exact count", async () => {
    setup(["x ".repeat(100000)]);
    const first = adapter.search(query(/x/g));
    const second = adapter.search(query(/absent/g));
    await Promise.all([first, second]);
    assert.ok(adapter.getResultCount() === 0);
    assert.equal(adapter.isPending(), false);
  });
  it("cancels at the last cell before publication without partially updating models or buffers", async () => {
    setup(["x first", "x second"]);
    await adapter.search(query(/x/g));
    editors[1].getBuffer().onWillChange(() => adapter.replacementController.abort());
    let failure;
    try {
      await adapter.replaceAll("long");
    } catch (error) {
      failure = error;
    }
    assert.equal(failure?.name, "AbortError");
    assert.deepEqual(
      document.cells.map((cell) => cell.getSourceSnapshot().toString()),
      ["x first", "x second"],
    );
    assert.deepEqual(
      editors.map((editor) => editor.getBuffer().getText()),
      ["x first", "x second"],
    );
    await adapter.scanPromise;
  });

  it("reports committed model observer failures after all cells and buffers have changed", async () => {
    setup(["x first", "x second"]);
    await adapter.search(query(/x/g));
    const subscription = document.onDidChange(() => {
      throw new Error("observer failed");
    });
    let failure;
    try {
      await adapter.replaceAll("long");
    } catch (error) {
      failure = error;
    }
    subscription.dispose();
    assert.equal(failure?.committed, true);
    assert.deepEqual(
      document.cells.map((cell) => cell.getSourceSnapshot().toString()),
      ["long first", "long second"],
    );
    assert.deepEqual(
      editors.map((editor) => editor.getBuffer().getText()),
      ["long first", "long second"],
    );
    await adapter.scanPromise;
  });

  it("publishes cleared query state before a syntax error, so a later update does not erase the error", () => {
    setup(["text"]);
    const events = [];
    adapter.onDidUpdate(() => events.push("update"));
    adapter.onDidError(() => events.push("error"));
    adapter.search({
      findPattern: "[",
      getFindPatternRegex() {
        throw new SyntaxError("bad regex");
      },
    });
    assert.equal(events.at(-1), "error");
    assert.ok(adapter.getResultCount() === 0);
    assert.equal(adapter.isPending(), false);
  });
  it("denies model and structure mutation by observers throughout coordinated publication", async () => {
    setup(["x first", "x second"]);
    await adapter.search(query(/x/g));
    const attempts = [
      () => document.cells[1].setSource("corrupted"),
      () => {
        document.cells[1].source = "corrupted";
      },
      () => document.cells.splice(0, 1),
      () => {
        document.cells = [];
      },
      () => document.destroy(),
    ];
    let blocked = 0;
    const subscription = document.onDidChange(() => {
      for (const mutate of attempts) {
        try {
          mutate();
        } catch {
          blocked++;
        }
      }
    });
    assert.equal(await adapter.replaceAll("long"), 2);
    subscription.dispose();
    assert.equal(blocked, attempts.length);
    assert.equal(document.isDestroyed(), false);
    assert.deepEqual(
      document.cells.map((cell) => cell.getSourceSnapshot().toString()),
      ["long first", "long second"],
    );
    assert.deepEqual(
      editors.map((editor) => editor.getBuffer().getText()),
      ["long first", "long second"],
    );
    await adapter.scanPromise;
  });
});
