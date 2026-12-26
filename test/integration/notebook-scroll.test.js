const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { Range } = require("lumine");
const NotebookView = require("../../lib/notebook-view");

describe("notebook editor scrolling", () => {
  let view, editor, container;

  beforeEach((t) => {
    t.mock.method(lumine.scrollbars, "reveal", () => {});
    container = {
      clientHeight: 200,
      scrollTop: 100,
      getBoundingClientRect: () => ({ top: 0, bottom: 200 }),
      scrollTo: t.mock.fn(),
    };
    editor = { getLineHeightInPixels: () => 20, verticalScrollMargin: 0 };
    const editorElement = {
      getBoundingClientRect: () => ({ top: 0 }),
      pixelPositionForScreenPosition: (point) => ({ top: point.row * 20 }),
    };
    view = Object.create(NotebookView.prototype);
    view.props = { cells: [{ id: "cell" }] };
    view.refs = { "cell-cell": { editorElement }, cellsContainer: container };
  });

  const reveal = (row, mode, endRow = row, reversed = true) =>
    view.scrollToEditorRange(0, editor, {
      screenRange: new Range([row, 0], [endRow, 0]),
      options: { mode, reversed },
    });

  it("keeps nearest requests still while the target is visible", () => {
    reveal(8, [0, 100]);
    assert.equal(container.scrollTo.mock.callCount(), 0);
    assert.deepEqual(
      lumine.scrollbars.reveal.mock.calls.map((call) => call.arguments),
      [[container]],
    );
  });

  it("reports handled previous-cell navigation at the first cell without moving it", (t) => {
    view.props.editor = { setActiveCell: t.mock.fn() };
    view.props.activeCellIndex = 0;
    view.focusPreviousCell();
    assert.deepEqual(
      lumine.scrollbars.reveal.mock.calls.map((call) => call.arguments),
      [[container]],
    );
    assert.equal(view.props.editor.setActiveCell.mock.callCount(), 0);
    assert.equal(container.scrollTo.mock.callCount(), 0);
  });

  it("interrupts a pending scroll step before revealing a cursor", (t) => {
    view.pageScroller = { interrupt: t.mock.fn() };
    reveal(3, [0, 100]);
    assert.ok(view.pageScroller.interrupt.mock.callCount() > 0);
  });

  it("lands a downward navigation at the configured lower bound", () => {
    reveal(8, [0, 50]);
    assert.deepEqual(
      container.scrollTo.mock.calls.map((call) => call.arguments),
      [[{ top: 170, behavior: "instant" }]],
    );
  });

  it("keeps a target already inside the navigation zone still", () => {
    reveal(3, [0, 50]);
    assert.equal(container.scrollTo.mock.callCount(), 0);
  });

  it("uses the opposite landing edge for an inverted zone", () => {
    reveal(8, [50, 0]);
    assert.deepEqual(
      container.scrollTo.mock.calls.map((call) => call.arguments),
      [[{ top: 260, behavior: "instant" }]],
    );
  });

  it("uses the requested active end for ranges taller than the viewport", () => {
    reveal(1, [0, 100], 20, false);
    assert.deepEqual(
      container.scrollTo.mock.calls.map((call) => call.arguments),
      [[{ top: 320, behavior: "instant" }]],
    );
  });

  it("includes the editor's scroll margin when landing at the top", () => {
    editor.verticalScrollMargin = 1;
    reveal(0, [0, 100]);
    assert.deepEqual(
      container.scrollTo.mock.calls.map((call) => call.arguments),
      [[{ top: 80, behavior: "instant" }]],
    );
  });

  it("reveals an editor row above an overflowing horizontal overlay", () => {
    view._scrollEndInset = 10;
    reveal(9, [0, 100]);
    assert.deepEqual(
      container.scrollTo.mock.calls.map((call) => call.arguments),
      [[{ top: 110, behavior: "instant" }]],
    );
  });

  it("reveals a whole cell above an overflowing horizontal overlay", () => {
    view._scrollEndInset = 10;
    view.refs["cell-cell"].element = {
      getBoundingClientRect: () => ({ top: 160, bottom: 200 }),
    };
    view.scrollToCell(0);
    assert.deepEqual(
      container.scrollTo.mock.calls.map((call) => call.arguments),
      [[{ top: 110, behavior: "smooth" }]],
    );
  });

  it("uses the visible page height without compensating a gutter twice", () => {
    view._scrollEndInset = 10;
    assert.equal(view.scrollViewportHeight(), 190);
    view._scrollEndInset = 0;
    container.clientHeight = 190;
    assert.equal(view.scrollViewportHeight(), 190);
  });
});
