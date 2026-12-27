const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { buildCellUri, parseCellUri, CELL_SCHEME } = require("../../lib/cells/cell-uri");

// This vocabulary must stay byte-identical to ide's: the hub mints the
// URIs, this package's opener resolves them, and the two never compare notes.
describe("cell URIs", () => {
  it("round trips a notebook path and cell id", () => {
    const notebookPath = path.resolve("a folder", "note book #1.ipynb");
    const uri = buildCellUri(notebookPath, "1f3a-b2");
    assert.equal(uri.startsWith(`${CELL_SCHEME}:`), true);
    assert.deepEqual(parseCellUri(uri), { notebookPath, cellId: "1f3a-b2" });
  });

  it("declines anything that is not a cell URI", () => {
    assert.equal(parseCellUri("file:///C:/x.ipynb"), null);
    assert.equal(parseCellUri(`${CELL_SCHEME}:///C:/x.ipynb`), null);
    assert.equal(parseCellUri(undefined), null);
  });

  it("keeps the notebook's own path component", () => {
    const notebookPath = path.resolve("proj", "nb.ipynb");
    const fileHalf = require("url").pathToFileURL(notebookPath).href.slice("file:".length);
    assert.equal(buildCellUri(notebookPath, "c1"), `${CELL_SCHEME}:${fileHalf}#c1`);
  });
});
