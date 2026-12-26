const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

describe("jupyter-view workspace opening", () => {
  let main;

  beforeEach(async () => {
    main = (await lumine.packages.activatePackage("jupyter-view")).mainModule;
  });

  it("keeps notebook viewing available when automatic opening is disabled", async () => {
    lumine.config.set("jupyter-view.notebook.useOpener", false);
    const choice = lumine.workspace
      .getAvailablePathOpeners("C:/project/notebook.ipynb")
      .find(({ id }) => id === "jupyter-view");
    assert.notEqual(choice, undefined);
    assert.equal(choice.label, "Jupyter View");
    assert.equal(choice.isDefault, false);
    lumine.config.set("jupyter-view.notebook.useOpener", true);
    assert.equal(
      lumine.workspace
        .getAvailablePathOpeners("C:/project/notebook.ipynb")
        .find(({ id }) => id === "jupyter-view").isDefault,
      true,
    );
  });

  it("opens notebooks by default and keeps an explicitly chosen source editor separate", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "jupyter-launcher-"));
    const filePath = path.join(directory, "notebook.ipynb");
    fs.writeFileSync(
      filePath,
      JSON.stringify({ nbformat: 4, nbformat_minor: 5, metadata: {}, cells: [] }),
    );
    try {
      const notebook = await lumine.workspace.open(filePath);
      assert.equal(notebook.constructor.name, "JupyterNotebookEditor");
      assert.partialDeepStrictEqual(lumine.workspace.getAvailablePathOpeners(filePath)[0], {
        id: "jupyter-view",
        isDefault: true,
      });
      const editor = await lumine.workspace.open(filePath, { opener: "text-editor" });
      assert.equal(lumine.workspace.isTextEditor(editor), true);
      assert.equal(await lumine.workspace.open(filePath, { opener: "text-editor" }), editor);
      lumine.config.set("jupyter-view.notebook.useOpener", false);
      assert.equal(await lumine.workspace.open(filePath), editor);
      assert.equal(await lumine.workspace.open(filePath, { opener: "jupyter-view" }), notebook);
    } finally {
      for (const item of lumine.workspace.getPaneItems()) {
        if (item.getPath?.() === filePath)
          await lumine.workspace.paneForItem(item).destroyItem(item, true);
      }
      await lumine.fileWatchClient.settlePendingTeardown();
      fs.unlinkSync(filePath);
      fs.rmdirSync(directory);
    }
  });

  it("opens a new notebook through the workspace", async (t) => {
    const editor = {};
    t.mock.method(
      main,
      "getDocumentRegistry",
      (
        (value) => () =>
          value
      )({
        buildEditor: t.mock.fn(
          ((value) => () => {
            return Promise.resolve(value);
          })(editor),
        ),
      }),
    );
    t.mock.method(main, "trackNotebookEditor", () => {});
    const open = t.mock.method(
      lumine.workspace,
      "open",
      (
        (value) => () =>
          Promise.resolve(value)
      )(editor),
    );

    assert.equal(await main.newNotebook(), editor);
    assert.ok(open.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [editor])));
  });
});
