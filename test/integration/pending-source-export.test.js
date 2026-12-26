const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

describe("notebook exports with pending native input", () => {
  let notebook, main, directory, input;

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
    directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "notebook-export-")));
    globalThis.attachToDOM(lumine.workspace.getElement());
    notebook = await main.newNotebook();
    await notebook._sourceEditorSetupPromise;
    require(path.join(pack.path, "node_modules/@lumine-code/etch")).updateSync(notebook.view);
    input = notebook.view.cellViews.get(notebook.document.cells[0].id).editor;
    assert.notEqual(input, undefined);
  });

  afterEach(async () => {
    notebook?.destroy();
    if (lumine.packages.isPackageActive("jupyter-view"))
      await lumine.packages.deactivatePackage("jupyter-view");
    if (lumine.packages.isPackageLoaded("jupyter-view"))
      await lumine.packages.unloadPackage("jupyter-view");
    await lumine.fileWatchClient.settlePendingTeardown();
    if (directory) {
      const temporary = fs.realpathSync.native(os.tmpdir());
      const target = fs.realpathSync.native(directory);
      const relative = path.relative(temporary, target);
      if (
        !relative ||
        path.isAbsolute(relative) ||
        relative === ".." ||
        relative.startsWith(`..${path.sep}`)
      )
        throw new Error("Notebook export cleanup escaped its private temporary directory.");
      fs.rmSync(target, { recursive: true, force: true });
    }
    notebook = main = input = directory = null;
  });

  async function exportCommand(t, kind) {
    const method = kind === "python" ? "exportToPython" : "exportToHtml";
    const destination = path.join(directory, kind === "python" ? "owned.py" : "owned.html");
    t.mock.method(
      lumine.window,
      "showSaveDialog",
      (
        (value) => () =>
          Promise.resolve(value)
      )({ filePath: destination }),
    );
    t.mock.method(notebook, method);
    lumine.commands.dispatch(notebook.getElement(), `jupyter-view:export-to-${kind}`);
    assert.equal(notebook[method].mock.callCount(), 1);
    await notebook[method].mock.calls.at(-1).result;
    return fs.readFileSync(destination, "utf8");
  }

  it("exports the current native input to Python before the source debounce settles", async (t) => {
    input.setText("print('latest python input')");
    assert.equal(notebook.document.cells[0].source, "");
    assert.ok((await exportCommand(t, "python")).includes("print('latest python input')"));
  });

  it("exports the current native input to HTML before the source debounce settles", async (t) => {
    input.setText("print('<latest>&')");
    assert.equal(notebook.document.cells[0].source, "");
    const document = new DOMParser().parseFromString(await exportCommand(t, "html"), "text/html");
    assert.equal(document.querySelector(".cell-code").textContent, "print('<latest>&')");
  });

  it("preserves an ordinary already-synchronized Python export", async (t) => {
    input.setText("print('synchronized input')");
    notebook.flushPendingCellSourceChanges();
    assert.equal(notebook.document.cells[0].source, "print('synchronized input')");
    assert.ok((await exportCommand(t, "python")).includes("print('synchronized input')"));
  });
});
