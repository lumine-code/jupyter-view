const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

describe("notebook rendered HTML export", () => {
  let main, editor, directory;

  beforeEach(async () => {
    for (const method of ["openExternal", "openPath", "showItemInFolder", "openApplication"])
      spyOn(lumine.shell, method).and.resolveTo();
    spyOn(lumine.application, "openWindow").and.resolveTo();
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

  async function exportHtml() {
    const destination = path.join(directory, "notebook.html");
    spyOn(lumine.window, "showSaveDialog").and.resolveTo({ filePath: destination });
    await editor.exportToHtml();
    return new DOMParser().parseFromString(fs.readFileSync(destination, "utf8"), "text/html");
  }

  it("renders markdown headings and emphasis in the accepted HTML file", async () => {
    editor.document.changeCellType(0, "markdown");
    editor.document.updateCellSource(0, "# Notebook heading\n\nA **strong** paragraph.", editor);
    const exported = await exportHtml();
    const markdown = exported.querySelector(".cell-markdown");
    expect(markdown.querySelector("h1")?.textContent).toBe("Notebook heading");
    expect(markdown.querySelector("strong")?.textContent).toBe("strong");
    expect(markdown.querySelector("p")?.textContent).toBe("A strong paragraph.");
  });

  it("preserves literal code and stream text while exporting ordinary code cells", async () => {
    const source = "print('<owned>&')";
    editor.document.updateCellSource(0, source, editor);
    editor.document.getCell(0).addOutput({
      output_type: "stream",
      name: "stdout",
      text: "<owned>&\n",
    });
    const exported = await exportHtml();
    expect(exported.querySelector(".cell-code").textContent).toBe(source);
    expect(exported.querySelector(".cell-output pre").textContent).toBe("<owned>&\n");
    expect(exported.querySelector("owned")).toBeNull();
  });

  it("uses rich HTML when present and escapes the plain-text fallback", async () => {
    const cell = editor.document.getCell(0);
    cell.addOutput({
      output_type: "display_data",
      data: { "text/html": "<strong>rich result</strong>", "text/plain": "alternate result" },
    });
    cell.addOutput({
      output_type: "display_data",
      data: { "text/plain": "<literal output>" },
    });

    const exported = await exportHtml();
    const output = exported.querySelector(".cell-output");
    expect(output.querySelector("strong").textContent).toBe("rich result");
    expect(output.querySelector("pre").textContent).toBe("<literal output>");
    expect(output.textContent).not.toContain("alternate result");
  });

  it("exports the original cell sources and stream output when the notebook changes during conversion", async () => {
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
    spyOn(prototype, "mapChunks").and.callFake(async function (...args) {
      if (this === first) {
        started.resolve();
        await release.promise;
      }
      return mapChunks.apply(this, args);
    });

    const exporting = exportHtml();
    try {
      await started.promise;
      cell.addOutput({ output_type: "stream", name: "stdout", text: " changed" });
      notebook.updateCellSource(1, "changed second", editor);
      notebook.insertCell(2, "code");
      notebook.updateCellSource(2, "new third", editor);
      release.resolve();

      const exported = await exporting;
      expect([...exported.querySelectorAll(".cell-code")].map((node) => node.textContent)).toEqual([
        "first",
        "second",
      ]);
      expect(exported.querySelector(".cell-output pre").textContent).toBe("original output");
    } finally {
      release.resolve();
      await Promise.allSettled([exporting]);
    }
  });

  it("keeps the dispatched Python export pending until its detached window accepts a destination", async () => {
    const workspace = lumine.workspace;
    const detached = await workspace.detachItem(editor);
    const destination = path.join(directory, "notebook.py");
    const primaryDialog = spyOn(lumine.window, "showSaveDialog").and.resolveTo({ canceled: true });
    const started = Promise.withResolvers();
    const selected = Promise.withResolvers();
    const sourceDialog = spyOn(detached, "showSaveDialog").and.callFake(() => {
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
      expect(sourceDialog).toHaveBeenCalledTimes(1);
      expect(primaryDialog).not.toHaveBeenCalled();
      expect(completed).toBeFalse();
      selected.resolve({ filePath: destination });
      await command;
      expect(fs.existsSync(destination)).toBeTrue();
      if (fs.existsSync(destination))
        expect(fs.readFileSync(destination, "utf8")).toContain("print('detached')");
    } finally {
      selected.resolve({ canceled: true });
      await Promise.allSettled([command]);
      await workspace.discardEditorWindows();
    }
  });

  it("does not export if the notebook closes before a held dialog responds", async () => {
    const destination = path.join(directory, "closed-notebook.html");
    const started = Promise.withResolvers();
    const selected = Promise.withResolvers();
    spyOn(lumine.window, "showSaveDialog").and.callFake(() => {
      started.resolve();
      return selected.promise;
    });
    const exporting = editor.exportToHtml();
    try {
      await started.promise;
      editor.destroy();
      await expectAsync(exporting).toBeResolvedTo(false);
    } finally {
      selected.resolve({ filePath: destination });
      await Promise.allSettled([exporting]);
    }
    expect(fs.existsSync(destination)).toBeFalse();
  });

  it("reports a failed write and rejects the dispatched command", async () => {
    const destination = path.join(directory, "missing-parent", "notebook.py");
    spyOn(lumine.window, "showSaveDialog").and.resolveTo({ filePath: destination });
    const failed = spyOn(lumine.notifications, "addError");
    const saved = spyOn(lumine.notifications, "addSuccess");

    await expectAsync(
      lumine.commands.dispatch(editor.getElement(), "jupyter-view:export-to-python"),
    ).toBeRejectedWith(jasmine.objectContaining({ code: "ENOENT" }));
    expect(failed).toHaveBeenCalledTimes(1);
    const [title, options] = failed.calls.mostRecent().args;
    expect(title).toBe("Unable to export notebook");
    expect(options.detail).toContain("ENOENT");
    expect(saved).not.toHaveBeenCalled();
  });

  it("keeps cancellation free of destination writes", async () => {
    spyOn(lumine.window, "showSaveDialog").and.resolveTo({ canceled: true });
    await editor.exportToHtml();
    expect(fs.readdirSync(directory)).toEqual([]);
  });
});
