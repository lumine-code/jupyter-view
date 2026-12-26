const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

describe("notebook source and structural operations", () => {
  let main, editor, editors, document, etch;

  beforeEach(async (t) => {
    for (const name of ["openPath", "openExternal", "openApplication", "showItemInFolder"])
      t.mock.method(lumine.shell, name, async () => {});
    for (const name of ["language-json", "language-python", "language-gfm", "language-text"])
      await (
        await lumine.packages.activatePackage(name)
      ).resourceLoadPromise;
    await lumine.packages.deactivatePackage("jupyter-view");
    if (lumine.packages.getLoadedPackage("jupyter-view"))
      await lumine.packages.unloadPackage("jupyter-view");
    const pack = await lumine.packages.activatePackage("jupyter-view");
    main = pack.mainModule;
    etch = require(path.join(pack.path, "node_modules/@lumine-code/etch"));
    editor = await main.newNotebook();
    editors = [editor];
    document = editor.document;
    await editor._sourceEditorSetupPromise;
    etch.updateSync(editor.view);
  });

  afterEach(async () => {
    for (const item of editors) item.destroy();
    await lumine.packages.deactivatePackage("jupyter-view");
    await lumine.fileWatchClient.settlePendingTeardown();
  });

  async function splitWithThreeCells() {
    document.insertCell(1);
    document.insertCell(2);
    const split = editor.copy();
    editors.push(split);
    await split._sourceEditorSetupPromise;
    etch.updateSync(split.view);
    split.activeCellIndex = 2;
    split.view.selectedCells = new Set([2]);
    return split;
  }

  it("copies the latest native cell-buffer edit before debounce and preserves paste undo", () => {
    const cell = document.cells[0];
    const input = editor.view.cellViews.get(cell.id).editor;
    input.setText("latest owned source");
    assert.notEqual(cell.source, input.getText());
    editor.copyCell();
    editor.pasteCellBelow();
    assert.equal(document.cells[0].source, "latest owned source");
    assert.equal(document.cells[1].source, "latest owned source");
    editor.undoCellOperation();
    assert.equal(document.cells.length, 1);
    assert.equal(document.cells[0].source, "latest owned source");
  });

  it("keeps a split's active and selected cell when copied data is inserted before it", async (t) => {
    const split = await splitWithThreeCells();
    const id = document.cells[2].id;
    const removed = t.mock.fn();
    const lease = document.onDidDeleteCell(removed);
    try {
      document.insertCellsFromData(0, [document.cells[0].toJSON()], editor);
      assert.equal(removed.mock.callCount(), 0);
      assert.equal(document.cells[split.activeCellIndex].id, id);
      assert.deepEqual([...split.view.selectedCells], [3]);
    } finally {
      lease.dispose();
    }
  });

  it("adjusts surviving splits for an actual deletion without double-adjusting its origin", async () => {
    const split = await splitWithThreeCells();
    editor.activeCellIndex = 2;
    const id = document.cells[2].id;
    editor.deleteCellAt(0);
    assert.equal(document.cells[editor.activeCellIndex].id, id);
    assert.equal(document.cells[split.activeCellIndex].id, id);
    assert.deepEqual([...split.view.selectedCells], [1]);
    document.deleteCell(0);
    assert.equal(split.activeCellIndex, 0);
    assert.deepEqual([...split.view.selectedCells], [0]);
  });

  it("terminates a zero-width Unicode search across a surrogate pair", (t) => {
    document.updateCellSource(0, "😀");
    etch.updateSync(editor.view);
    const adapter = main.provideSearchAdapter().getAdapterForItem(editor);
    const execute = RegExp.prototype.exec;
    let attempts = 0;
    t.mock.method(RegExp.prototype, "exec", function (text) {
      if (this.source === "(?=)" && this.flags === "gu" && ++attempts > 20) {
        throw new Error("Owned Unicode search exceeded its bounded execution budget");
      }
      return execute.call(this, text);
    });
    assert.doesNotThrow(() =>
      adapter.search({
        findPattern: "(?=)",
        useRegex: true,
        getFindPatternRegex: () => /(?=)/u,
      }),
    );
    assert.ok(attempts < 20);
    assert.equal(adapter.getResultCount(), 0);
  });

  it("preserves full-cell regex context and capture substitutions while replacing", async () => {
    const adapter = main.provideSearchAdapter().getAdapterForItem(editor);
    const input = editor.view.cellViews.get(document.cells[0].id).editor;
    for (const [source, regex, replacement] of [
      ["foobar foobar", /(?<=foo)bar/g, "qux"],
      ["foo bar baz", /bar/g, "$`"],
      ["foo bar baz", /bar/g, "$'"],
      ["one=1 two=2", /(?<key>\w+)=(\d+)/g, "$<key>:$2"],
    ]) {
      input.setText(source);
      await editor.flushPendingCellSourceChanges();
      await adapter.search({
        findPattern: regex.source,
        useRegex: true,
        getFindPatternRegex: () => regex,
      });
      await adapter.replaceAll(replacement);
      assert.equal(input.getText(), source.replace(regex, replacement));
    }
  });

  it("recomputes matches against a visible cell edit before the delayed rescan", async () => {
    const adapter = main.provideSearchAdapter().getAdapterForItem(editor);
    const input = editor.view.cellViews.get(document.cells[0].id).editor;
    input.setText("one target two");
    await editor.flushPendingCellSourceChanges();
    await adapter.search({
      findPattern: "target",
      useRegex: false,
      getFindPatternRegex: () => /target/g,
    });
    input.setText("prefix one target two");
    await adapter.replaceAll("changed");
    assert.equal(input.getText(), "prefix one changed two");
  });
});
