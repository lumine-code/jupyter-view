const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

describe("notebook rendered HTML export", () => {
  let main, editor, directory;

  beforeEach(async (t) => {
    for (const method of ["openExternal", "openPath", "showItemInFolder", "openApplication"])
      t.mock.method(lumine.shell, method, async () => {});
    t.mock.method(lumine.application, "openWindow", async () => {});
    for (const name of ["language-json", "language-python", "language-gfm", "language-text"])
      await (
        await lumine.packages.activatePackage(name)
      ).resourceLoadPromise;
    const pack = await lumine.packages.activatePackage("jupyter-view");
    main = pack.mainModule;
    directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "notebook-rendered-owned-")));
    editor = await main.newNotebook();
    await editor._sourceEditorSetupPromise;
  });

  afterEach(async () => {
    editor?.destroy();
    await lumine.packages.deactivatePackage("jupyter-view");
    await lumine.fileWatchClient.settlePendingTeardown();
    const relative = path.relative(fs.realpathSync(os.tmpdir()), directory);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative))
      throw new Error("Unsafe notebook HTML export scratch");
    fs.rmSync(directory, { recursive: true, force: true });
    main = editor = directory = null;
  });

  async function exportHtml(t) {
    const destination = path.join(directory, "notebook.html");
    t.mock.method(
      lumine.window,
      "showSaveDialog",
      globalThis.mockResult.resolve({ filePath: destination }),
    );
    await editor.exportToHtml();
    return new DOMParser().parseFromString(fs.readFileSync(destination, "utf8"), "text/html");
  }

  it("renders markdown headings and emphasis in the accepted HTML file", async (t) => {
    editor.document.changeCellType(0, "markdown");
    editor.document.updateCellSource(0, "# Notebook heading\n\nA **strong** paragraph.", editor);
    const exported = await exportHtml(t);
    const markdown = exported.querySelector(".cell-markdown");
    assert.equal(markdown.querySelector("h1")?.textContent, "Notebook heading");
    assert.equal(markdown.querySelector("strong")?.textContent, "strong");
    assert.equal(markdown.querySelector("p")?.textContent, "A strong paragraph.");
  });

  it("embeds offline inline and display math in Markdown cells and leaves code literal", async (t) => {
    editor.document.changeCellType(0, "markdown");
    editor.document.updateCellSource(
      0,
      "Area $\\pi r^2$ and `$code$`\n\n$$\n\\frac{a}{b}\n$$",
      editor,
    );
    const exported = await exportHtml(t);
    const cell = exported.querySelector(".cell-markdown");
    assert.ok(cell.querySelector(".lumine-math-inline svg path"));
    assert.ok(cell.querySelector(".lumine-math-display svg path"));
    assert.equal(cell.querySelector("code").textContent, "$code$");
    assert.equal(exported.querySelector("script, [data-mjx-error], link[rel=stylesheet]"), null);
  });

  it("selects HTML, Markdown and LaTeX in order from saved MIME bundles", async (t) => {
    const cell = editor.document.getCell(0);
    for (const data of [
      { "text/html": "<strong>HTML</strong>", "text/markdown": "ignored markdown" },
      {
        "text/markdown": ["**Markdown** $x", "^2$ <script>bad()</script>"],
        "text/latex": "$ignored$",
      },
      { "text/latex": ["<label> $\\mathbb{", "R}$"], "text/plain": "ignored text" },
    ]) {
      cell.addOutput({ output_type: "display_data", data });
    }

    const exported = await exportHtml(t);
    const output = exported.querySelector(".cell-output");
    assert.deepEqual(
      [...output.querySelectorAll("strong")].map((node) => node.textContent),
      ["HTML", "Markdown"],
    );
    assert.equal(output.querySelectorAll("svg").length, 2);
    const labels = Array.from(output.querySelectorAll('[role="math"]'), (el) =>
      el.getAttribute("aria-label"),
    );
    assert.deepEqual(labels, ["x^2", "\\mathbb{R}"]);
    for (const svg of output.querySelectorAll("svg")) assert.ok(svg.querySelector("path"));
    assert.equal(output.querySelector("script, label, [data-mjx-error]"), null);
    assert.ok(output.textContent.includes("<label>"));
    assert.ok(!output.textContent.includes("ignored"));
  });

  it("escapes oversized LaTeX output without flattening it into a math request", async (t) => {
    const source = ["$<tag>", "x".repeat(1024 * 1024), "$"];
    editor.document.getCell(0).addOutput({
      output_type: "display_data",
      data: { "text/latex": source },
    });
    const exported = await exportHtml(t);
    const output = exported.querySelector(".cell-output pre");
    assert.equal(output.textContent, source.join(""));
    assert.equal(output.querySelector("tag, svg"), null);
  });

  it("shares the markup expansion budget across Markdown cells and stored outputs", async (t) => {
    const { captureNotebook, renderHtml } = require("../../lib/document/notebook-export");
    const { snapshot } = require("../../lib/cells/cell-source");
    const conversions = [];
    t.mock.method(lumine.tools.markdown, "renderAsync", async (source) => {
      conversions.push(source);
      return `<p>${source}</p>`;
    });
    const cells = [
      { type: "markdown", getSourceSnapshot: () => snapshot("$x$") },
      {
        type: "code",
        getSourceSnapshot: () => snapshot("print()"),
        outputs: ["$y$", "<tag>$z$"].map((source) => ({
          output_type: "display_data",
          data: { "text/markdown": source },
        })),
      },
    ];
    const captured = captureNotebook({ cells }, "Test", true);
    // Two pairs of paragraph tags exceed the ten-unit budget.
    const html = await renderHtml(captured, new AbortController().signal, 10);
    const exported = new DOMParser().parseFromString(html.toString(), "text/html");
    assert.deepEqual(conversions, ["$x$", "$y$"]);
    assert.equal(exported.querySelector(".cell-markdown p").textContent, "$x$");
    assert.deepEqual(
      [...exported.querySelectorAll(".cell-output pre")].map((node) => node.textContent),
      ["$y$", "<tag>$z$"],
    );
    assert.equal(exported.querySelector("tag"), null);
  });

  it("cancels the last Markdown conversion before assembling the HTML document", async (t) => {
    const { renderHtml } = require("../../lib/document/notebook-export");
    const { snapshot } = require("../../lib/cells/cell-source");
    const controller = new AbortController();
    let received;
    t.mock.method(lumine.tools.markdown, "renderAsync", async (_source, { signal }) => {
      received = signal;
      controller.abort();
      return "late result";
    });
    const cells = [{ type: "markdown", source: snapshot("$x$") }];
    await assert.rejects(renderHtml({ title: "Test", cells }, controller.signal), {
      name: "AbortError",
    });
    assert.equal(received, controller.signal);
  });

  it("preserves literal code and stream text while exporting ordinary code cells", async (t) => {
    const source = "print('<owned>&')";
    editor.document.updateCellSource(0, source, editor);
    editor.document.getCell(0).addOutput({
      output_type: "stream",
      name: "stdout",
      text: "<owned>&\n",
    });
    const exported = await exportHtml(t);
    assert.equal(exported.querySelector(".cell-code").textContent, source);
    assert.equal(exported.querySelector(".cell-output pre").textContent, "<owned>&\n");
    assert.equal(exported.querySelector("owned"), null);
  });

  it("uses rich HTML when present and escapes the plain-text fallback", async (t) => {
    const cell = editor.document.getCell(0);
    cell.addOutput({
      output_type: "display_data",
      data: { "text/html": "<strong>rich result</strong>", "text/plain": "alternate result" },
    });
    cell.addOutput({
      output_type: "display_data",
      data: { "text/plain": "<literal output>" },
    });

    const exported = await exportHtml(t);
    const output = exported.querySelector(".cell-output");
    assert.equal(output.querySelector("strong").textContent, "rich result");
    assert.equal(output.querySelector("pre").textContent, "<literal output>");
    assert.ok(!output.textContent.includes("alternate result"));
  });

  it("exports the original cell sources and stream output when the notebook changes during conversion", async (t) => {
    const notebook = editor.document;
    notebook.insertCell(1, "code");
    notebook.updateCellSource(0, "first", editor);
    notebook.updateCellSource(1, "second", editor);
    const cell = notebook.getCell(0);
    cell.addOutput({ output_type: "stream", name: "stdout", text: "original output" });
    const first = cell.getSourceSnapshot();
    const prototype = Object.getPrototypeOf(first);
    const mapChunks = prototype.mapChunks;
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    t.mock.method(prototype, "mapChunks", async function (...args) {
      if (this === first) {
        started.resolve();
        await release.promise;
      }
      return mapChunks.apply(this, args);
    });

    const exporting = exportHtml(t);
    try {
      await started.promise;
      cell.addOutput({ output_type: "stream", name: "stdout", text: " changed" });
      notebook.updateCellSource(1, "changed second", editor);
      notebook.insertCell(2, "code");
      notebook.updateCellSource(2, "new third", editor);
      release.resolve();

      const exported = await exporting;
      assert.deepEqual(
        [...exported.querySelectorAll(".cell-code")].map((node) => node.textContent),
        ["first", "second"],
      );
      assert.equal(exported.querySelector(".cell-output pre").textContent, "original output");
    } finally {
      release.resolve();
      await Promise.allSettled([exporting]);
    }
  });

  it("keeps the dispatched Python export pending until its detached window accepts a destination", async (t) => {
    const workspace = lumine.workspace;
    const detached = await workspace.detachItem(editor);
    const destination = path.join(directory, "notebook.py");
    const primaryDialog = t.mock.method(
      lumine.window,
      "showSaveDialog",
      globalThis.mockResult.resolve({ canceled: true }),
    );
    const started = Promise.withResolvers();
    const selected = Promise.withResolvers();
    const sourceDialog = t.mock.method(detached, "showSaveDialog", () => {
      started.resolve();
      return selected.promise;
    });
    editor.document.updateCellSource(0, "print('detached')", editor);
    let completed = false;
    const command = lumine.commands
      .dispatch(editor.getElement(), "jupyter-view:export-to-python")
      .then(() => (completed = true));
    try {
      await Promise.race([started.promise, command]);
      assert.equal(sourceDialog.mock.callCount(), 1);
      assert.equal(primaryDialog.mock.callCount(), 0);
      assert.equal(completed, false);
      selected.resolve({ filePath: destination });
      await command;
      assert.equal(fs.existsSync(destination), true);
      if (fs.existsSync(destination))
        assert.ok(fs.readFileSync(destination, "utf8").includes("print('detached')"));
    } finally {
      selected.resolve({ canceled: true });
      await Promise.allSettled([command]);
      await workspace.discardEditorWindows();
    }
  });

  it("does not export if the notebook closes before a held dialog responds", async (t) => {
    const destination = path.join(directory, "closed-notebook.html");
    const started = Promise.withResolvers();
    const selected = Promise.withResolvers();
    t.mock.method(lumine.window, "showSaveDialog", () => {
      started.resolve();
      return selected.promise;
    });
    const exporting = editor.exportToHtml();
    try {
      await started.promise;
      editor.destroy();
      await assert.deepEqual(await exporting, false);
    } finally {
      selected.resolve({ filePath: destination });
      await Promise.allSettled([exporting]);
    }
    assert.equal(fs.existsSync(destination), false);
  });

  it("reports a failed write and rejects the dispatched command", async (t) => {
    const destination = path.join(directory, "missing-parent", "notebook.py");
    t.mock.method(
      lumine.window,
      "showSaveDialog",
      globalThis.mockResult.resolve({ filePath: destination }),
    );
    const failed = t.mock.method(lumine.notifications, "addError", () => {});
    const saved = t.mock.method(lumine.notifications, "addSuccess", () => {});

    await assert.rejects(
      lumine.commands.dispatch(editor.getElement(), "jupyter-view:export-to-python"),
      { code: "ENOENT" },
    );
    assert.equal(failed.mock.callCount(), 1);
    const [title, options] = failed.mock.calls.at(-1).arguments;
    assert.equal(title, "Unable to export notebook");
    assert.ok(options.detail.includes("ENOENT"));
    assert.equal(saved.mock.callCount(), 0);
  });

  it("keeps cancellation free of destination writes", async (t) => {
    t.mock.method(
      lumine.window,
      "showSaveDialog",
      globalThis.mockResult.resolve({ canceled: true }),
    );
    await editor.exportToHtml();
    assert.deepEqual(fs.readdirSync(directory), []);
  });
});
