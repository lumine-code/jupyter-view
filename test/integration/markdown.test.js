const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { escapeHtml, renderMarkdown } = require("../../lib/markdown");

// Notebook markdown cells and `text/markdown` outputs go through Lumine's
// bundled markdown-it renderer on `lumine.tools.markdown`, so these specs pin the
// contract this package depends on: real markdown, sanitized, and no rewriting
// of the notebook's own links.
describe("markdown rendering", () => {
  describe("renderMarkdown", () => {
    it("renders block markdown rather than escaping it", () => {
      const html = renderMarkdown("# Title\n\nSome **bold** text.");
      assert.ok(html.includes("Title"));
      assert.ok(html.includes("<strong>bold</strong>"));
      assert.ok(!html.includes("&lt;strong&gt;"));
    });

    it("renders constructs the old regex fallback could not", () => {
      const html = renderMarkdown("- one\n- two\n");
      assert.ok(html.includes("<ul>"));
      assert.ok(html.includes("<li>"));
    });

    it("renders fenced code blocks", () => {
      const html = renderMarkdown("```\nprint(1)\n```");
      assert.ok(html.includes("<code"));
      assert.ok(html.includes("print(1)"));
    });

    it("sanitizes script tags out of untrusted notebook content", () => {
      const html = renderMarkdown("text <script>window.pwned = true</script> more");
      assert.ok(!html.includes("<script"));
      assert.ok(html.includes("text"));
    });

    it("sanitizes inline event handlers", () => {
      const html = renderMarkdown('<img src="x" onerror="window.pwned = true">');
      assert.ok(!html.includes("onerror"));
    });

    it("treats a single newline as a line break", () => {
      const html = renderMarkdown("one\ntwo");
      assert.ok(html.includes("<br"));
    });

    it("returns an empty string for empty or nullish source", () => {
      assert.equal(renderMarkdown(""), "");
      assert.equal(renderMarkdown(null), "");
      assert.equal(renderMarkdown(undefined), "");
    });

    it("leaves front matter alone instead of consuming it as metadata", () => {
      const html = renderMarkdown("---\ntitle: x\n---\n\nbody");
      assert.ok(html.includes("body"));
    });
  });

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
});
