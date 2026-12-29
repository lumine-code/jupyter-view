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
      isConnected: true,
      getBoundingClientRect: () => ({ top: 0 }),
      pixelPositionAfterBlocksForScreenRow: (row) => row * 20,
    };
    view = Object.create(NotebookView.prototype);
    view.props = { cells: [{ id: "cell" }] };
    view.refs = { "cell-cell": { editor, editorElement }, cellsContainer: container };
  });

  const reveal = (row, mode, endRow = row, reversed = true) => {
    view.scrollToEditorRange(0, editor, {
      screenRange: new Range([row, 0], [endRow, 0]),
      options: { mode, reversed },
    });
    return lumine.views.getNextUpdatePromise();
  };

  it("measures only the latest requested rows and drops a replaced editor before reading layout", async (t) => {
    const cell = view.getCellView("cell");
    const measure = t.mock.method(cell.editorElement, "pixelPositionAfterBlocksForScreenRow");
    const request = (row) =>
      view.scrollToEditorRange(0, editor, {
        screenRange: new Range([row, 100], [row, 101]),
        options: { mode: [0, 100] },
      });
    request(500);
    request(8);
    assert.equal(measure.mock.callCount(), 0);
    await lumine.views.getNextUpdatePromise();
    assert.deepEqual(globalThis.callArgs(measure), [[8, { viewport: true }]]);
    request(700);
    cell.editor = {};
    await lumine.views.getNextUpdatePromise();
    assert.equal(measure.mock.callCount(), 1);
    assert.equal(container.scrollTo.mock.callCount(), 0);
  });

  it("keeps nearest requests still while the target is visible", async () => {
    await reveal(8, [0, 100]);
    assert.equal(container.scrollTo.mock.callCount(), 0);
    assert.deepEqual(globalThis.callArgs(lumine.scrollbars.reveal), [[container]]);
  });

  it("reports handled previous-cell navigation at the first cell without moving it", (t) => {
    view.props.editor = { setActiveCell: t.mock.fn() };
    view.props.activeCellIndex = 0;
    view.focusPreviousCell();
    assert.deepEqual(globalThis.callArgs(lumine.scrollbars.reveal), [[container]]);
    assert.equal(view.props.editor.setActiveCell.mock.callCount(), 0);
    assert.equal(container.scrollTo.mock.callCount(), 0);
  });

  it("interrupts a pending scroll step before revealing a cursor", async (t) => {
    view.pageScroller = { interrupt: t.mock.fn() };
    await reveal(3, [0, 100]);
    assert.ok(view.pageScroller.interrupt.mock.callCount() > 0);
  });

  it("respects a later explicit scroll while the editor is laying out", async () => {
    const first = reveal(8, [0, 50]);
    container.scrollTop = 500;
    await first;
    assert.equal(container.scrollTo.mock.callCount(), 0);
    assert.equal(container.scrollTop, 500);
  });

  it("lands a downward navigation at the configured lower bound", async () => {
    await reveal(8, [0, 50]);
    assert.deepEqual(globalThis.callArgs(container.scrollTo), [
      [{ top: 170, behavior: "instant" }],
    ]);
  });

  it("keeps a target already inside the navigation zone still", async () => {
    await reveal(3, [0, 50]);
    assert.equal(container.scrollTo.mock.callCount(), 0);
  });

  it("uses the opposite landing edge for an inverted zone", async () => {
    await reveal(8, [50, 0]);
    assert.deepEqual(globalThis.callArgs(container.scrollTo), [
      [{ top: 260, behavior: "instant" }],
    ]);
  });

  it("uses the requested active end for ranges taller than the viewport", async () => {
    await reveal(1, [0, 100], 20, false);
    assert.deepEqual(globalThis.callArgs(container.scrollTo), [
      [{ top: 320, behavior: "instant" }],
    ]);
  });

  it("includes the editor's scroll margin when landing at the top", async () => {
    editor.verticalScrollMargin = 1;
    await reveal(0, [0, 100]);
    assert.deepEqual(globalThis.callArgs(container.scrollTo), [[{ top: 80, behavior: "instant" }]]);
  });

  it("reveals an editor row above an overflowing horizontal overlay", async () => {
    view._scrollEndInset = 10;
    await reveal(9, [0, 100]);
    assert.deepEqual(globalThis.callArgs(container.scrollTo), [
      [{ top: 110, behavior: "instant" }],
    ]);
  });

  it("reveals a whole cell above an overflowing horizontal overlay", () => {
    view._scrollEndInset = 10;
    view.refs["cell-cell"].element = {
      getBoundingClientRect: () => ({ top: 160, bottom: 200 }),
    };
    view.scrollToCell(0);
    assert.deepEqual(globalThis.callArgs(container.scrollTo), [[{ top: 110, behavior: "smooth" }]]);
  });

  it("uses the visible page height without compensating a gutter twice", () => {
    view._scrollEndInset = 10;
    assert.equal(view.scrollViewportHeight(), 190);
    view._scrollEndInset = 0;
    container.clientHeight = 190;
    assert.equal(view.scrollViewportHeight(), 190);
  });
});
