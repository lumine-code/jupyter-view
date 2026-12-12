const { TextBuffer } = require("lumine");
const NotebookSearchAdapter = require("../lib/notebook-search");

describe("notebook search scrolling", () => {
  let adapter, editor;

  beforeEach(async () => {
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
    spyOn(editor, "setSelectedBufferRange").and.callThrough();
    spyOn(editor, "scrollToCursorPosition");
  });

  afterEach(() => {
    adapter.destroy();
    editor.destroy();
  });

  for (const method of ["selectNext", "selectPrevious", "selectFirstFromCursor", "selectAll"]) {
    it(`uses the caller's nearest mode for ${method}`, async () => {
      expect((await adapter[method]({ mode: "nearest" })).found).toBeTrue();
      expect(editor.scrollToCursorPosition).toHaveBeenCalledOnceWith({ mode: "nearest" });
      expect(editor.getSelectedBufferRange()).toEqual([
        [0, 1],
        [0, 2],
      ]);
      expect(editor.setSelectedBufferRange).toHaveBeenCalledTimes(1);
      expect(editor.setSelectedBufferRange.calls.first().args[1]).toEqual({
        flash: true,
        autoscroll: false,
      });
    });
  }

  it("defaults direct result navigation to the shared zone", async () => {
    expect((await adapter.selectNext()).found).toBeTrue();
    expect(editor.scrollToCursorPosition).toHaveBeenCalledOnceWith({ mode: "zone" });
  });
});
