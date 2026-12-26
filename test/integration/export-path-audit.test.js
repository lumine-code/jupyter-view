const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

describe("notebook export destinations", () => {
  let main, directory, editors;
  beforeEach(async (t) => {
    for (const method of ["openPath", "openExternal", "openApplication", "showItemInFolder"])
      t.mock.method(lumine.shell, method, async () => {});
    t.mock.method(lumine.application, "openWindow", async () => {});
    for (const name of ["language-json", "language-python", "language-gfm", "language-text"])
      await (
        await lumine.packages.activatePackage(name)
      ).resourceLoadPromise;
    main = (await lumine.packages.activatePackage("jupyter-view")).mainModule;
    directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "notebook-export-owned-")));
    editors = [];
  });
  afterEach(async () => {
    for (const editor of editors) editor.destroy();
    await lumine.packages.deactivatePackage("jupyter-view");
    await lumine.fileWatchClient.settlePendingTeardown();
    const relative = path.relative(fs.realpathSync(os.tmpdir()), directory);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative))
      throw new Error("Unsafe notebook export scratch");
    fs.rmSync(directory, { recursive: true, force: true });
  });
  async function open(file) {
    const source = JSON.stringify({
      nbformat: 4,
      nbformat_minor: 0,
      metadata: {},
      cells: [
        {
          id: "owned",
          cell_type: "code",
          source: ["print('owned')"],
          outputs: [],
          metadata: {},
          execution_count: null,
        },
      ],
    });
    fs.writeFileSync(file, source);
    const editor = await main.openNotebook(file);
    editors.push(editor);
    await editor._sourceEditorSetupPromise;
    return { editor, source };
  }
  const formats = [
    ["exportToPython", ".py"],
    ["exportToHtml", ".html"],
  ];
  it("suggests a different sibling output for an uppercase notebook extension", async (t) => {
    const file = path.join(directory, "notebook.IPYNB");
    const { editor, source } = await open(file);
    const defaults = [];
    let index = 0;
    t.mock.method(lumine.window, "showSaveDialog", (options) => {
      defaults.push(options.defaultPath);
      // Always choose the safe sibling, even when the original suggestion is
      // wrong. This proves the default without overwriting the source fixture.
      return Promise.resolve({ filePath: path.join(directory, "notebook" + formats[index++][1]) });
    });
    for (const [method, extension] of formats) {
      await editor[method]();
      assert.equal(defaults.at(-1), path.join(directory, "notebook" + extension));
      assert.equal(fs.existsSync(path.join(directory, "notebook" + extension)), true);
      assert.equal(fs.readFileSync(file, "utf8"), source);
    }
  });
  it("replaces only the filename suffix when a parent directory contains ipynb", async (t) => {
    const folder = path.join(directory, "catalog.ipynb.examples");
    fs.mkdirSync(folder);
    const file = path.join(folder, "notebook.ipynb");
    const { editor, source } = await open(file);
    let index = 0;
    const defaults = [];
    t.mock.method(lumine.window, "showSaveDialog", (options) => {
      defaults.push(options.defaultPath);
      return Promise.resolve({ filePath: path.join(folder, "notebook" + formats[index++][1]) });
    });
    for (const [method, extension] of formats) {
      await editor[method]();
      assert.equal(defaults.at(-1), path.join(folder, "notebook" + extension));
      assert.equal(fs.readFileSync(file, "utf8"), source);
    }
  });
  it("exports the literal notebook filename in HTML title and heading", async (t) => {
    const file = path.join(directory, "notes&copy;.ipynb");
    const { editor } = await open(file);
    const output = path.join(directory, "literal.html");
    t.mock.method(
      lumine.window,
      "showSaveDialog",
      (
        (value) => () =>
          Promise.resolve(value)
      )({ filePath: output }),
    );
    await editor.exportToHtml();
    const exported = new DOMParser().parseFromString(fs.readFileSync(output, "utf8"), "text/html");
    assert.equal(exported.querySelector("title").textContent, path.basename(file));
    assert.equal(exported.querySelector("h1").textContent, path.basename(file));
  });
});
