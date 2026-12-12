const { TextBuffer } = require("lumine");

describe("snapshot notebook search", () => {
  let adapter, document, editors;
  function setup(sources, mounted = true) {
    const CellModel = require("../lib/cell-model"),
      Document = require("../lib/notebook-document");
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
    adapter = new (require("../lib/notebook-search"))(notebook);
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

  it("counts dense sources exactly without retaining one match per occurrence", async () => {
    setup(["x ".repeat(100000)]);
    spyOn(editors[0], "getText").and.throwError("Whole cell string");
    spyOnProperty(document.cells[0], "source", "get").and.throwError("Whole model string");
    await adapter.search(query(/x/g));
    expect(adapter.getResultCount()).toBe(100000);
    expect(adapter.currentResult).toBeNull();
    expect(adapter.states[0].session.checkpoints.length).toBeLessThan(100000);
    editors[0].setCursorBufferPosition([0, 199990]);
    expect((await adapter.selectNext()).found).toBe(true);
    expect(adapter.getCurrentResultIndex()).toBe(99996);
  });

  it("only touches the previous result and preserves unrelated cell highlights", async () => {
    setup(["a x", "other", "b x"]);
    const unrelated = editors[1].markBufferRange([
      [0, 0],
      [0, 2],
    ]);
    const decoration = editors[1].decorateMarker(unrelated, {
      type: "highlight",
      class: "find-result",
    });
    const inspect = spyOn(editors[1], "getDecorations").and.callThrough();
    const readSelection = spyOn(editors[1], "getSelectedBufferRange").and.callThrough();
    await adapter.search(query(/x/g));
    expect((await adapter.selectFirstFromCursor()).found).toBeTrue();
    expect(adapter.hasSelectionMatchingResult()).toBeTrue();
    const firstLayer = adapter.presentation.layer;
    expect((await adapter.selectNext()).found).toBeTrue();
    expect(firstLayer.isDestroyed()).toBeTrue();
    expect(editors[0].getSelectedBufferRange().isEmpty()).toBeTrue();
    expect(editors[2].getSelectedText()).toBe("x");
    const lastLayer = adapter.presentation.layer;
    adapter.deactivate();
    expect(lastLayer.isDestroyed()).toBeTrue();
    expect(inspect).not.toHaveBeenCalled();
    expect(readSelection).not.toHaveBeenCalled();
    expect(decoration.isDestroyed()).toBeFalse();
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
      expect(adapter.hasSelectionMatchingResult()).toBeFalse();
      adapter.deactivate();
      expect(editor.getSelectedText()).toBe(change === "editing" ? "xyz" : "abc");
    });
  }

  it("clears the previous result when the next query belongs to another cell", async () => {
    setup(["alpha", "beta"]);
    await adapter.search(query(/alpha/g));
    await adapter.selectFirstFromCursor();
    await adapter.search(query(/beta/g));
    await adapter.selectFirstFromCursor();
    expect(editors.map((editor) => editor.getSelectedText())).toEqual(["", "beta"]);
    adapter.deactivate();
    expect(editors.map((editor) => editor.getSelectedText())).toEqual(["", ""]);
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
    expect(adapter.getResultCount()).toBe(2);
    expect(adapter.global.source).toBe("a");
    expect((await adapter.selectNext()).found).toBeTrue();
    expect(editors[0].getSelectedText()).toBe("a");
  });

  it("recounts only the edited buffer and keeps navigation checkpoints in other cells", async () => {
    jasmine.useRealClock();
    const notebook = setup(["x x", "none", "tail x"]);
    await adapter.search(query(/x/g));
    const scans = editors.map((editor) =>
      spyOn(editor.getBuffer(), "createSearch").and.callThrough(),
    );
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
    expect(scans.map((scan) => scan.calls.count())).toEqual([0, 1, 0]);
    expect(adapter.states[2].session).toBe(last);
    expect(adapter.getResultCount()).toBe(6);
    notebook.activeCellIndex = 2;
    expect((await adapter.selectFirstFromCursor()).found).toBeTrue();
    expect(adapter.getCurrentResultIndex()).toBe(5);
  });

  it("keeps unchanged private buffers, invalidates the query flags and releases them on deactivation", async () => {
    setup(["x X", "none"], false);
    await adapter.search(query(/x/g));
    const [first, second] = adapter.states;
    const original = first.session;
    document.updateCellSource(1, "x");
    await adapter.dataChanged();
    expect(adapter.states[0].session).toBe(original);
    expect(second.buffer.isDestroyed()).toBeTrue();
    expect(adapter.getResultCount()).toBe(2);
    await adapter.search(query(/x/gi));
    expect(adapter.states[0].buffer).toBe(first.buffer);
    expect(adapter.getResultCount()).toBe(3);
    const buffers = adapter.states.map((state) => state.buffer);
    adapter.deactivate();
    expect(buffers.every((buffer) => buffer.isDestroyed())).toBeTrue();
    expect(adapter.getResultCount()).toBe(0);
    expect(adapter.states).toEqual([]);
  });

  it("switches between a mounted buffer and the model even when their revisions coincide", async () => {
    const notebook = setup(["x"]);
    const cell = document.cells[0];
    const view = notebook.view.cellViews.get(cell.id);
    editors[0].setText("x x");
    await adapter.search(query(/x/g));
    expect(adapter.getResultCount()).toBe(2);
    notebook.view.cellViews.delete(cell.id);
    await adapter.dataChanged();
    expect(adapter.getResultCount()).toBe(1);
    const privateBuffer = adapter.states[0].buffer;
    notebook.view.cellViews.set(cell.id, view);
    await adapter.dataChanged();
    expect(privateBuffer.isDestroyed()).toBeTrue();
    expect(editors[0].isDestroyed()).toBeFalse();
    expect(adapter.getResultCount()).toBe(2);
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
    expect(adapter.scanPromise).toBe(newer);
    expect(adapter.getResultCount()).toBe(2);
    expect((await adapter.selectFirstFromCursor()).found).toBeTrue();
    expect(adapter.currentResult.start).toBe(2);
  });

  it("drops late navigation when the notebook is deactivated and searched again", async () => {
    const notebook = setup(["x y y"], false);
    await adapter.search(query(/x/g));
    const result = Promise.withResolvers();
    const session = adapter.states[0].session;
    spyOn(session, "withSignal").and.returnValue({ findNear: () => result.promise });
    spyOn(notebook, "setActiveCell");
    const pending = adapter.selectNext();
    adapter.deactivate();
    await adapter.search(query(/y/g));
    result.resolve({ index: 0, start: 0, end: 1 });
    expect(await pending).toEqual({ found: false, wrapped: null });
    expect(notebook.setActiveCell).not.toHaveBeenCalled();
    expect(adapter.getCurrentResultIndex()).toBe(-1);
    expect(adapter.getResultCount()).toBe(2);
  });

  it("stops revealing a cell when activating it synchronously changes the search target", async () => {
    const notebook = setup(["x"]);
    await adapter.search(query(/x/g));
    spyOn(notebook, "setActiveCell").and.callFake(() => adapter.deactivate());
    spyOn(notebook.view, "setMode");
    spyOn(editors[0], "setSelectedBufferRange");
    expect((await adapter.selectFirstFromCursor()).found).toBeFalse();
    expect(notebook.view.setMode).not.toHaveBeenCalled();
    expect(editors[0].setSelectedBufferRange).not.toHaveBeenCalled();
    expect(adapter.getResultCount()).toBe(0);
  });

  it("can navigate back to a Markdown cell whose editor was retired during reveal", async () => {
    const notebook = setup(["x", "x"]);
    await adapter.search(query(/x/g));
    const first = document.cells[0];
    const activate = notebook.setActiveCell.bind(notebook);
    spyOn(notebook, "setActiveCell").and.callFake((index) => {
      activate(index);
      if (index === 1) {
        notebook.view.cellViews.delete(first.id);
        editors[0].destroy();
      }
    });
    expect((await adapter.selectNext()).found).toBeTrue();
    expect(notebook.activeCellIndex).toBe(1);
    expect((await adapter.selectPrevious()).found).toBeTrue();
    expect(notebook.activeCellIndex).toBe(0);
    await adapter.scanPromise;
    expect(adapter.getResultCount()).toBe(2);
  });

  it("ignores an obsolete counter's late progress after a partial result", async () => {
    setup(["x y y"]);
    const buffer = editors[0].getBuffer();
    const search = buffer.createSearch.bind(buffer);
    const pending = Promise.withResolvers();
    let progress, signal;
    spyOn(buffer, "createSearch").and.callFake((regex, options) => {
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
    expect(adapter.getResultCount()).toBe(1);
    await adapter.search(query(/y/g));
    expect(signal.aborted).toBeTrue();
    progress({ count: 100, complete: true });
    pending.reject(new Error("late failure"));
    await older;
    expect(adapter.getResultCount()).toBe(2);
    expect(adapter.isPending()).toBeFalse();
    expect(adapter.queryError).toBeNull();
  });

  it("never turns a single replacement into replace-all when navigation changes the query", async () => {
    setup(["x y y"], false);
    await adapter.search(query(/x/g));
    adapter.onDidChangeCurrentResult(() => adapter.search(query(/y/g)));
    expect(await adapter.replaceCurrentMatch("other")).toBe(0);
    await adapter.scanPromise;
    expect(document.cells[0].source).toBe("x y y");
    expect(adapter.getResultCount()).toBe(2);
  });

  it("searches unmounted cells larger than a runtime string without materialization", async () => {
    jasmine.useRealClock();
    const buffer = new TextBuffer("x".repeat(32768));
    let source = buffer.getTextSnapshot();
    while (source.length <= require("node:buffer").constants.MAX_STRING_LENGTH)
      source = source.replace(source.length, source.length, source);
    source = source.replace(source.length, source.length, "\nneedle");
    buffer.destroy();
    setup([source], false);
    spyOnProperty(document.cells[0], "source", "get").and.throwError("Whole model string");
    await adapter.search(query(/needle/g));
    expect(adapter.getResultCount()).toBe(1);
    expect((await adapter.selectFirstFromCursor()).found).toBe(true);
    expect(adapter.currentResult.start).toBe(source.length - 6);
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
    expect(await adapter.replaceAll("long")).toBe(3);
    expect(tracked).toEqual(["long gap x", "long gap long"]);
    expect(seen).toEqual([["long gap long", "long tail"]]);
    expect(marker.getRange().serialize()).toEqual([
      [0, 5],
      [0, 8],
    ]);
    expect(editors[1].getBuffer().getText()).toBe("long tail");
    await adapter.scanPromise;
    expect(adapter.getResultCount()).toBe(0);
  });

  it("preserves full regex replacement context and zero-width matches", async () => {
    setup(["abc\nabc"]);
    await adapter.search(query(/(?<=a)(b)(?=c)/g));
    expect(await adapter.replaceAll("[$1]")).toBe(2);
    expect(document.cells[0].getSourceSnapshot().toString()).toBe("a[b]c\na[b]c");
    await adapter.search(query(/^/gm));
    expect(adapter.getResultCount()).toBe(2);
    expect(await adapter.replaceAll("_")).toBe(2);
    expect(document.cells[0].getSourceSnapshot().toString()).toBe("_a[b]c\n_a[b]c");
  });

  it("drops an obsolete query while keeping the new exact count", async () => {
    setup(["x ".repeat(100000)]);
    const first = adapter.search(query(/x/g));
    const second = adapter.search(query(/absent/g));
    await Promise.all([first, second]);
    expect(adapter.getResultCount()).toBe(0);
    expect(adapter.isPending()).toBe(false);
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
    expect(failure?.name).toBe("AbortError");
    expect(document.cells.map((cell) => cell.getSourceSnapshot().toString())).toEqual([
      "x first",
      "x second",
    ]);
    expect(editors.map((editor) => editor.getBuffer().getText())).toEqual(["x first", "x second"]);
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
    expect(failure?.committed).toBe(true);
    expect(document.cells.map((cell) => cell.getSourceSnapshot().toString())).toEqual([
      "long first",
      "long second",
    ]);
    expect(editors.map((editor) => editor.getBuffer().getText())).toEqual([
      "long first",
      "long second",
    ]);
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
    expect(events.at(-1)).toBe("error");
    expect(adapter.getResultCount()).toBe(0);
    expect(adapter.isPending()).toBe(false);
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
    expect(await adapter.replaceAll("long")).toBe(2);
    subscription.dispose();
    expect(blocked).toBe(attempts.length);
    expect(document.isDestroyed()).toBe(false);
    expect(document.cells.map((cell) => cell.getSourceSnapshot().toString())).toEqual([
      "long first",
      "long second",
    ]);
    expect(editors.map((editor) => editor.getBuffer().getText())).toEqual([
      "long first",
      "long second",
    ]);
    await adapter.scanPromise;
  });
});
