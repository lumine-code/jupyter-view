const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { Emitter } = require("lumine");

describe("notebook navigation adapter", () => {
  let editor, events, frames, subscription, callback, adapter;

  beforeEach((t) => {
    const JupyterNotebookEditor = require("../../lib/jupyter-notebook-editor");
    adapter = require("../../lib/main").provideNavigationAdapter();
    events = new Emitter();
    frames = new Map();
    editor = Object.create(JupyterNotebookEditor.prototype);
    editor.emitter = new Emitter();
    editor.activeCellIndex = 4;
    editor.document = {
      getCellIndexById: (id) => editor.document.cells.findIndex((cell) => cell.id === id),
      cells: [
        { id: "preamble", type: "markdown", source: "Introduction without a heading." },
        { id: "code", type: "code", source: "print('Introduction')" },
        { id: "first", type: "markdown", source: "# First section" },
        { id: "body", type: "markdown", source: "Section body." },
        { id: "last", type: "markdown", source: "# Last section" },
        { id: "tail", type: "code", source: "print('End')" },
      ],
    };
    const bounds = [0, 900, 1000, 1100, 1800, 1900, 3000];
    editor.view = {
      cellsContainer: {
        scrollTop: 0,
        getBoundingClientRect: () => ({ top: 0, bottom: 100 }),
        children: editor.document.cells.map((cell, index) => ({
          getAttribute: () => cell.id,
          getBoundingClientRect: () => ({
            top: bounds[index] - editor.view.cellsContainer.scrollTop,
            bottom: bounds[index + 1] - editor.view.cellsContainer.scrollTop,
          }),
        })),
      },
      onDidScroll: (listener) => events.on("scroll", listener),
    };
    let frameId = 0;
    t.mock.method(editor, "requestFrame", (listener) => {
      frames.set(++frameId, listener);
      return frameId;
    });
    t.mock.method(editor, "cancelFrame", (frame) => frames.delete(frame));
    callback = t.mock.fn();
    assert.equal(adapter.handlesItem(editor), true);
    subscription = adapter.observeHeaders(editor, callback);
  });

  afterEach(() => {
    subscription.dispose();
    events.dispose();
    editor.emitter.dispose();
  });

  function flush() {
    const pending = [...frames.values()];
    frames.clear();
    for (const listener of pending) listener();
  }

  function scrollTo(top) {
    editor.view.cellsContainer.scrollTop = top;
    events.emit("scroll");
    flush();
  }

  it("reports the preamble from real cell positions despite a later active heading", () => {
    flush();
    const [headers, options] = callback.mock.calls.at(-1).arguments;
    assert.ok(headers[0].startPoint.row === 0);
    assert.equal(headers[0].cellIndex, 2);
    assert.equal(headers[1].currentCount, 1);
    assert.equal(
      headers.every((header) => header.visibility === 0),
      true,
    );
    assert.deepEqual(options, { instant: true, scrollBoundary: "start" });
  });

  it("repeats the start boundary for source scrolling with unchanged outline state", () => {
    flush();
    scrollTo(20);
    scrollTo(40);
    assert.equal(callback.mock.callCount(), 3);
    assert.deepEqual(callback.mock.calls.at(-1).arguments, [
      null,
      { instant: false, scrollBoundary: "start", stateChanges: [] },
    ]);
  });

  it("clears the boundary when the first heading appears and keeps later gaps unbounded", () => {
    flush();
    const headers = callback.mock.calls.at(-1).arguments[0];
    scrollTo(1050);
    assert.equal(callback.mock.calls.at(-1).arguments[1].scrollBoundary, null);
    assert.equal(callback.mock.calls.at(-1).arguments[0], null);
    assert.equal(headers[0].visibility, 1);
    scrollTo(1200);
    assert.equal(callback.mock.calls.at(-1).arguments[1].scrollBoundary, null);
    assert.equal(
      headers.every((header) => header.visibility === 0),
      true,
    );
    scrollTo(2200);
    assert.equal(callback.mock.calls.at(-1).arguments[1].scrollBoundary, null);
    callback.mock.resetCalls();
    scrollTo(2220);
    assert.equal(callback.mock.callCount(), 0);
  });

  it("coalesces source scrolling with an instant navigation update and tears it down", () => {
    events.emit("scroll");
    editor.emitter.emit("did-change-navigation");
    assert.equal(frames.size, 1);
    flush();
    assert.equal(callback.mock.callCount(), 1);
    assert.deepEqual(callback.mock.calls.at(-1).arguments[1], {
      instant: true,
      scrollBoundary: "start",
    });
    events.emit("scroll");
    subscription.dispose();
    assert.ok(frames.size === 0);
    events.emit("scroll");
    editor.emitter.emit("did-change-navigation");
    flush();
    assert.equal(callback.mock.callCount(), 1);
  });

  it("does not infer a boundary without headings or a visible notebook viewport", () => {
    editor.document.cells[2].source = "First section without a heading.";
    editor.document.cells[4].source = "Last section without a heading.";
    flush();
    assert.deepEqual(callback.mock.calls.at(-1).arguments, [
      [],
      { instant: true, scrollBoundary: null },
    ]);
    editor.document.cells[2].source = "# First section";
    editor.view.cellsContainer = null;
    editor.emitter.emit("did-change-navigation");
    flush();
    assert.equal(callback.mock.calls.at(-1).arguments[1].scrollBoundary, null);
  });
});
