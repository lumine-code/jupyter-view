const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { TextBuffer } = require("lumine");

describe("source-backed notebook headings", () => {
  it("uses bounded title previews while preserving exact cell positions", () => {
    const buffer = new TextBuffer("# " + "x".repeat(200000) + "\n## Small title\n");
    const source = buffer.getTextSnapshot();
    buffer.destroy();
    const cell = {
      type: "markdown",
      getSourceSnapshot: () => source,
      get source() {
        throw new Error("Whole source read");
      },
    };
    const headings = require("../../lib/document/notebook-headings").collectHeadings([cell], {
      budgetMs: Infinity,
    });
    assert.equal(headings.length, 2);
    assert.equal(headings[0].text.length, 257);
    assert.equal(headings[0].preview, true);
    assert.equal(headings[1].text, "Small title");
    assert.equal(headings[1].cellRow, 1);
  });

  it("marks an incomplete outline explicitly instead of silently omitting the remainder", () => {
    const buffer = new TextBuffer("# One\n# Two\n# Three\n");
    const source = buffer.getTextSnapshot();
    buffer.destroy();
    const headings = require("../../lib/document/notebook-headings").collectHeadings(
      [{ type: "markdown", getSourceSnapshot: () => source }],
      { maxHeadings: 2, budgetMs: Infinity },
    );
    assert.equal(headings.length, 3);
    assert.equal(headings[2].incomplete, true);
    assert.ok(headings[2].text.includes("incomplete"));
  });
});
