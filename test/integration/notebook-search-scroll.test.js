const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { TextBuffer } = require("lumine");
const NotebookSearchAdapter = require("../../lib/notebook-search");

describe("notebook search scrolling", () => {
  let adapter, editor;

  beforeEach(async (t) => {
    editor = lumine.workspace.buildTextEditor({ buffer: new TextBuffer("abc") });
    const cellView = { editor, focus() {} };
    adapter = new NotebookSearchAdapter({
      document: { cells: [{ id: "cell" }] },
      activeCellIndex: 0,
      setActiveCell() {},
      view: {
        setMode() {},
        scrollToCell() {},
        getCellView: () => cellView,
      },
    });
    await adapter.search({ findPattern: "b", getFindPatternRegex: () => /b/g });
    t.mock.method(editor, "setSelectedBufferRange");
    t.mock.method(editor, "scrollToCursorPosition", () => {});
  });

  afterEach(() => {
    adapter.destroy();
    editor.destroy();
  });

  for (const method of ["selectNext", "selectPrevious", "selectFirstFromCursor", "selectAll"]) {
    it(`uses the caller's nearest mode for ${method}`, async () => {
      assert.equal((await adapter[method]({ mode: "nearest" })).found, true);
      assert.deepEqual(
        editor.scrollToCursorPosition.mock.calls.map((call) => call.arguments),
        [[{ mode: "nearest" }]],
      );
      assert.deepEqual(editor.getSelectedBufferRange().serialize(), [
        [0, 1],
        [0, 2],
      ]);
      assert.equal(editor.setSelectedBufferRange.mock.callCount(), 1);
      assert.deepEqual(editor.setSelectedBufferRange.mock.calls.at(0).arguments[1], {
        flash: true,
        autoscroll: false,
      });
    });
  }

  it("defaults direct result navigation to the shared zone", async () => {
    assert.equal((await adapter.selectNext()).found, true);
    assert.deepEqual(
      editor.scrollToCursorPosition.mock.calls.map((call) => call.arguments),
      [[{ mode: "zone" }]],
    );
  });
});
