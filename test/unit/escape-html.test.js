const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { escapeHtml } = require("../../lib/presentation/markdown");

describe("escapeHtml", () => {
  it("escapes the HTML-significant characters", () => {
    assert.equal(escapeHtml('<a href="x">&</a>'), '&lt;a href="x"&gt;&amp;&lt;/a&gt;');
  });

  it("coerces nullish input to an empty string", () => {
    assert.equal(escapeHtml(null), "");
    assert.equal(escapeHtml(undefined), "");
  });

  it("escapes ampersands before angle brackets so entities are not doubled", () => {
    assert.equal(escapeHtml("&lt;"), "&amp;lt;");
  });
});
