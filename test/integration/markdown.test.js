const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { renderMarkdown } = require("../../lib/presentation/markdown");

// Notebook markdown cells and `text/markdown` outputs go through Lumine's
// bundled markdown-it renderer on `lumine.tools.markdown`, so these specs pin the
// contract this package depends on: real markdown, sanitized, and no rewriting
// of the notebook's own links.
describe("markdown rendering", () => {
  describe("renderMarkdown", () => {
    it("renders block markdown rather than escaping it", async () => {
      const html = await renderMarkdown("# Title\n\nSome **bold** text.");
      assert.ok(html.includes("Title"));
      assert.ok(html.includes("<strong>bold</strong>"));
      assert.ok(!html.includes("&lt;strong&gt;"));
    });

    it("renders constructs the old regex fallback could not", async () => {
      const html = await renderMarkdown("- one\n- two\n");
      assert.ok(html.includes("<ul>"));
      assert.ok(html.includes("<li>"));
    });

    it("renders fenced code blocks", async () => {
      const html = await renderMarkdown("```\nprint(1)\n```");
      assert.ok(html.includes("<code"));
      assert.ok(html.includes("print(1)"));
    });

    it("sanitizes script tags out of untrusted notebook content", async () => {
      const html = await renderMarkdown("text <script>window.pwned = true</script> more");
      assert.ok(!html.includes("<script"));
      assert.ok(html.includes("text"));
    });

    it("sanitizes inline event handlers", async () => {
      const html = await renderMarkdown('<img src="x" onerror="window.pwned = true">');
      assert.ok(!html.includes("onerror"));
    });

    it("treats a single newline as a line break", async () => {
      const html = await renderMarkdown("one\ntwo");
      assert.ok(html.includes("<br"));
    });

    it("returns an empty string for empty or nullish source", async () => {
      assert.equal(await renderMarkdown(""), "");
      assert.equal(await renderMarkdown(null), "");
      assert.equal(await renderMarkdown(undefined), "");
    });

    it("leaves front matter alone instead of consuming it as metadata", async () => {
      const html = await renderMarkdown("---\ntitle: x\n---\n\nbody");
      assert.ok(html.includes("body"));
    });
  });
});
