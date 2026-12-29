const { isDeepStrictEqual: isMatchingItem } = require("node:util");
const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { CompositeDisposable, Emitter } = require("lumine");

describe("notebook navigation snapshots and state changes", () => {
  let editor, notebook, events, frames, subscriptions, scan, visible, publish;

  beforeEach(async (t) => {
    const NotebookDocument = require("../../lib/notebook-document");
    const NotebookEditor = require("../../lib/jupyter-notebook-editor");
    notebook = new NotebookDocument(null);
    await notebook.initializeFromData({
      nbformat: 4,
      nbformat_minor: 5,
      metadata: {},
      cells: [
        { id: "parent", cell_type: "markdown", source: "# Parent", metadata: {} },
        { id: "child", cell_type: "markdown", source: "## Child", metadata: {} },
        { id: "code", cell_type: "code", source: "print(1)", metadata: {}, outputs: [] },
        { id: "last", cell_type: "markdown", source: "# Last", metadata: {} },
      ],
    });
    events = new Emitter();
    frames = new Map();
    subscriptions = new CompositeDisposable();
    editor = Object.create(NotebookEditor.prototype);
    editor.document = notebook;
    editor.emitter = new Emitter();
    editor.disposables = new CompositeDisposable();
    editor.deferredCellCursors = new Map();
    editor.activeCellIndex = 1;
    editor.view = {
      selectedCells: new Set(),
      setActiveCellIndex() {},
      onDidScroll: (callback) => events.on("scroll", callback),
    };
    let frameId = 0;
    t.mock.method(editor, "requestFrame", (callback) => {
      frames.set(++frameId, callback);
      return frameId;
    });
    t.mock.method(editor, "cancelFrame", (frame) => frames.delete(frame));
    t.mock.method(editor, "updateView", () => {});
    t.mock.method(editor, "updateSourceEditorFromNotebook", () => {});
    visible = [0, 1];
    t.mock.method(editor, "getVisibleNavigationCellIndexes", () => visible);
    editor.subscribeToDocument();
    scan = t.mock.method(require("../../lib/document/notebook-headings"), "collectHeadings");
    publish = t.mock.fn();
    subscriptions.add(editor.observeNavigationHeaders(publish));
    flush();
  });

  afterEach(() => {
    subscriptions.dispose();
    editor.disposables.dispose();
    editor.emitter.dispose();
    events.dispose();
    notebook.destroy();
  });

  function flush() {
    const pending = [...frames.values()];
    frames.clear();
    for (const callback of pending) callback();
  }

  it("keeps the first tree and emits current, ancestor and visible deltas without rescanning", () => {
    const initial = publish.mock.calls.at(-1).arguments[0];
    const child = initial[0].children[0];
    assert.equal(scan.mock.callCount(), 1);
    editor.setActiveCell(3);
    visible = [3];
    events.emit("scroll");
    assert.equal(frames.size, 1);
    flush();
    assert.equal(scan.mock.callCount(), 1);
    const [headers, options] = publish.mock.calls.at(-1).arguments;
    assert.equal(headers, null);
    assert.equal(options.instant, true);
    for (const expected of [
      { path: [0], currentCount: 0, stackCount: 0, visibility: 0 },
      { path: [0, 0], currentCount: 0, stackCount: 0, visibility: 0 },
      { path: [1], currentCount: 1, stackCount: 1, visibility: 1 },
    ]) {
      const values = options.stateChanges;
      assert.equal(
        values.some((value) => isMatchingItem(value, expected)),
        true,
      );
    }
    assert.equal(initial[0].children[0], child);
    assert.equal(child.currentCount, 0);
    assert.equal(initial[1].currentCount, 1);

    visible = [1];
    events.emit("scroll");
    flush();
    assert.equal(scan.mock.callCount(), 1);
    assert.equal(publish.mock.calls.at(-1).arguments[0], null);
    assert.equal(publish.mock.calls.at(-1).arguments[1].instant, false);
    assert.equal(child.visibility, 1);
  });

  it("retains independent trees and deltas for simultaneous panel and scrollmap observers", (t) => {
    const other = t.mock.fn();
    subscriptions.add(editor.observeNavigationHeaders(other));
    flush();
    const firstTree = publish.mock.calls.at(-1).arguments[0];
    const secondTree = other.mock.calls.at(-1).arguments[0];
    assert.notEqual(firstTree, secondTree);
    assert.notEqual(firstTree[0].children[0], secondTree[0].children[0]);
    assert.equal(scan.mock.callCount(), 1);
    editor.setActiveCell(3);
    visible = [3];
    flush();
    assert.deepEqual(publish.mock.calls.at(-1).arguments, other.mock.calls.at(-1).arguments);
    assert.equal(publish.mock.calls.at(-1).arguments[0], null);
    assert.equal(firstTree[1].currentCount, 1);
    assert.equal(secondTree[1].currentCount, 1);
    assert.equal(scan.mock.callCount(), 1);
  });

  it("rebuilds after source edits, cell moves and cell type changes", () => {
    notebook.updateCellSource(1, "## Renamed child");
    flush();
    assert.equal(scan.mock.callCount(), 2);
    assert.equal(publish.mock.calls.at(-1).arguments[0][0].children[0].text, "Renamed child");
    assert.equal(publish.mock.calls.at(-1).arguments[1].stateChanges, undefined);

    notebook.moveCell(3, 0);
    flush();
    assert.equal(scan.mock.callCount(), 3);
    assert.deepEqual(
      publish.mock.calls.at(-1).arguments[0].map((header) => header.text),
      ["Last", "Parent"],
    );
    assert.equal(publish.mock.calls.at(-1).arguments[0][1].children[0].cellIndex, 2);

    notebook.getCell(2).setType("code");
    flush();
    assert.equal(scan.mock.callCount(), 4);
    assert.deepEqual(publish.mock.calls.at(-1).arguments[0][1].children, []);
    editor.setActiveCell(0);
    flush();
    assert.equal(scan.mock.callCount(), 4);
    assert.equal(publish.mock.calls.at(-1).arguments[0], null);
    for (const expected of [{ path: [0], currentCount: 1, stackCount: 1, visibility: 1 }]) {
      const values = publish.mock.calls.at(-1).arguments[1].stateChanges;
      assert.equal(
        values.some((value) => isMatchingItem(value, expected)),
        true,
      );
    }
  });

  it("keeps cached headings through output, language and notebook metadata changes", () => {
    notebook.getCell(2).addOutput({ output_type: "stream", name: "stdout", text: "result" });
    notebook.getCell(2).setLanguage("javascript");
    notebook.updateMetadata({ title: "Notebook title" });
    flush();
    assert.equal(scan.mock.callCount(), 1);
    assert.equal(globalThis.callArgs(publish).filter(([headers]) => headers !== null).length, 1);
    editor.setActiveCell(3);
    flush();
    assert.equal(scan.mock.callCount(), 1);
  });

  it("reuses headings for code edits and refreshes mixed replacements", () => {
    const first = publish.mock.calls.at(-1).arguments[0];
    notebook.updateCellSource(2, "print(2)");
    flush();
    notebook.updateCellSources([{ index: 2, source: "print(3)" }]);
    flush();
    assert.equal(scan.mock.callCount(), 1);
    assert.equal(publish.mock.calls.at(-1).arguments[0], null);
    notebook.updateCellSources([
      { index: 2, source: "print(4)" },
      { index: 1, source: "## Changed" },
    ]);
    flush();
    assert.equal(scan.mock.callCount(), 2);
    const next = publish.mock.calls.at(-1).arguments[0];
    assert.notEqual(next, first);
    assert.equal(next[0].children[0].text, "Changed");
  });

  it("keeps the next instant request when a navigation callback changes the selection", () => {
    let first = true;
    const changes = [];
    subscriptions.add(
      editor.observeNavigationHeaders((headers, options) => {
        changes.push(options.instant);
        if (first) {
          first = false;
          editor.setActiveCell(2);
        }
      }),
    );
    flush();
    flush();
    assert.deepEqual(changes, [true, true]);
  });

  it("publishes the new outline to synchronous change readers without a second scan", () => {
    let title;
    subscriptions.add(
      editor.onDidChange(() => {
        title = editor.getNavigationHeaders([])[0].text;
      }),
    );
    notebook.updateCellSource(0, "# Changed parent");
    assert.equal(title, "Changed parent");
    flush();
    assert.equal(scan.mock.callCount(), 2);
  });

  it("finds the visible heading above a hidden scroll-past-end spacer", (t) => {
    editor.getVisibleNavigationCellIndexes.mock.restore();
    const container = (editor.view.cellsContainer = document.createElement("div"));
    const first = document.createElement("div");
    first.dataset.cellId = "parent";
    const scrollTail = document.createElement("div");
    scrollTail.hidden = true;
    container.append(first, scrollTail);
    editor.view.refs = { scrollTail };
    t.mock.method(container, "getBoundingClientRect", () => ({ top: 50, bottom: 450 }));
    t.mock.method(first, "getBoundingClientRect", () => ({ top: 50, bottom: 120 }));
    const measure = t.mock.method(scrollTail, "getBoundingClientRect");
    assert.deepEqual(editor.getVisibleNavigationCellIndexes(), [0]);
    assert.equal(measure.mock.callCount(), 0);
  });

  it("keeps scrollmap entries and marker indexes alive across state-only notifications", (t) => {
    const NotebookScrollmap = require("../../lib/integrations/scrollmap-integration");
    t.mock.method(NotebookScrollmap.prototype, "insertScrollmap", () => {});
    t.mock.method(NotebookScrollmap.prototype, "attachSelectionListener", () => {});
    t.mock.method(NotebookScrollmap.prototype, "scheduleUpdateAfterLoad", () => {});
    t.mock.method(NotebookScrollmap.prototype, "scheduleUpdate", () => {});
    const scrollmap = new NotebookScrollmap(editor, class {});
    try {
      flush();
      const headers = scrollmap.headers;
      const indexes = scrollmap.headerIndexes;
      editor.setActiveCell(3);
      visible = [3];
      flush();
      assert.equal(scrollmap.headers, headers);
      assert.equal(scrollmap.headerIndexes, indexes);
      assert.equal(headers.find((header) => header.cellIndex === 3).currentCount, 1);
      assert.equal(headers.find((header) => header.cellIndex === 3).visibility, 1);
      assert.equal(headers.find((header) => header.cellIndex === 1).currentCount, 0);
      assert.equal(scan.mock.callCount(), 1);

      notebook.updateCellSource(1, "## New marker caption");
      flush();
      assert.notEqual(scrollmap.headers, headers);
      assert.notEqual(scrollmap.headerIndexes, indexes);
      assert.equal(
        scrollmap.headers.some((header) => header.text === "New marker caption"),
        true,
      );
    } finally {
      scrollmap.destroy();
    }
  });

  it("uses an empty state patch to repeat the preamble boundary without rebuilding", () => {
    notebook.updateCellSource(0, "Preamble without a heading");
    visible = [0];
    flush();
    assert.equal(publish.mock.calls.at(-1).arguments[1].scrollBoundary, "start");
    publish.mock.resetCalls();
    scan.mock.resetCalls();
    events.emit("scroll");
    flush();
    assert.deepEqual(globalThis.callArgs(publish), [
      [
        null,
        {
          instant: false,
          scrollBoundary: "start",
          stateChanges: [],
        },
      ],
    ]);
    assert.equal(scan.mock.callCount(), 0);
  });

  it("cancels queued updates and releases listeners after observer disposal and item teardown", () => {
    publish.mock.resetCalls();
    scan.mock.resetCalls();
    events.emit("scroll");
    assert.equal(frames.size, 1);
    subscriptions.dispose();
    assert.equal(frames.size, 0);
    notebook.updateCellSource(0, "# Changed while unobserved");
    events.emit("scroll");
    flush();
    assert.equal(publish.mock.callCount(), 0);
    assert.equal(scan.mock.callCount(), 0);

    const observation = editor.observeNavigationHeaders(publish);
    editor.emitter.emit("did-destroy");
    assert.equal(frames.size, 0);
    flush();
    assert.equal(publish.mock.callCount(), 0);
    observation.dispose();
  });
});
