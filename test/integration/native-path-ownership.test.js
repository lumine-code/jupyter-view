const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

describe("notebook native path ownership", () => {
  let main, directory, editors;

  beforeEach(async (t) => {
    for (const method of ["openExternal", "openPath", "showItemInFolder", "openApplication"])
      t.mock.method(lumine.shell, method, async () => {});
    t.mock.method(lumine.application, "openWindow", async () => {});
    for (const name of ["language-json", "language-python", "language-text"])
      await (
        await lumine.packages.activatePackage(name)
      ).resourceLoadPromise;
    main = (await lumine.packages.activatePackage("jupyter-view")).mainModule;
    directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "notebook-path-owned-")));
    editors = [];
  });

  afterEach(async () => {
    for (const editor of editors) editor.destroy();
    await lumine.packages.deactivatePackage("jupyter-view");
    await lumine.fileWatchClient.settlePendingTeardown();
    const relative = path.relative(fs.realpathSync(os.tmpdir()), directory);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative))
      throw new Error("Unsafe notebook path scratch");
    fs.rmSync(directory, { recursive: true, force: true });
    main = directory = editors = null;
  });

  function notebook(name, source) {
    const file = path.join(directory, name);
    fs.writeFileSync(
      file,
      JSON.stringify({
        nbformat: 4,
        nbformat_minor: 5,
        metadata: {},
        cells: [
          {
            id: "owned",
            cell_type: "code",
            source: [source],
            metadata: {},
            outputs: [],
            execution_count: null,
          },
        ],
      }),
    );
    return file;
  }

  async function open(file) {
    const editor = await main.openNotebook(file);
    editors.push(editor);
    await lumine.workspace.open(editor);
    await editor._sourceEditorSetupPromise;
    return editor;
  }

  if (process.platform === "linux")
    it("keeps case-distinct native files in separate documents", async () => {
      const upper = notebook("A.ipynb", "upper source");
      const lower = notebook("a.ipynb", "lower source");
      assert.notEqual(fs.statSync(upper).ino, fs.statSync(lower).ino);
      const first = await open(upper);
      const second = await open(lower);
      assert.equal(second.getPath(), lower);
      assert.notEqual(second.document, first.document);
      assert.equal(second.document.getCell(0).source, "lower source");
    });

  it("keeps reopening the same literal path on one shared document", async (t) => {
    const file = notebook("same.ipynb", "owned source");
    const first = await open(file);
    const unrelated = await open(notebook("other.ipynb", "unrelated"));
    const read = t.mock.method(unrelated, "getPath");
    const lookup = t.mock.method(lumine.workspace, "getPaneItemsForURI");
    const second = await main.openNotebook(file);
    editors.push(second);
    assert.equal(second.document, first.document);
    assert.equal(second.document.getCell(0).source, "owned source");
    assert.ok(lookup.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [file])));
    assert.equal(read.mock.callCount(), 0);
  });

  it("reindexes both notebook views on Save As and later file moves", async () => {
    const original = notebook("original.ipynb", "owned source");
    const saved = path.join(directory, "saved.ipynb");
    const moved = path.join(directory, "moved.ipynb");
    const first = await open(original);
    const second = first.copy();
    editors.push(second);
    lumine.workspace.paneForItem(first).splitRight({ items: [second] });
    const registry = main.getDocumentRegistry();
    const uris = [];
    first.onDidChangeURI((value) => uris.push(value));
    const views = (file) => lumine.workspace.getPaneItemsForURI(file);

    assert.equal(await first.saveAs(saved), true);
    assert.deepEqual(views(original), []);
    assert.deepEqual(views(saved), [first, second]);
    assert.equal(registry.getDocument(original), undefined);
    first.document.setPath(moved);
    assert.deepEqual(views(saved), []);
    assert.deepEqual(views(moved), [first, second]);
    assert.equal(registry.getDocument(saved), undefined);
    assert.equal(registry.getDocument(moved), first.document);
    assert.deepEqual(uris, [saved, moved]);
  });

  it("rechecks an opening placeholder when its restored ID belongs to another path", async () => {
    const previous = notebook("previous.ipynb", "previous source");
    const current = notebook("current.ipynb", "current source");
    const notebookEditor = await open(current);
    const placeholder = main.deserializeNotebookEditor({
      filePath: previous,
      documentId: notebookEditor.document.id,
    });
    editors.push(placeholder);
    lumine.workspace.paneForItem(notebookEditor).addItem(placeholder);
    assert.deepEqual(lumine.workspace.getPaneItemsForURI(previous), [placeholder]);
    const opening = main.openNotebook(previous);
    const reopened = await opening;
    editors.push(reopened);
    assert.notEqual(reopened.document, notebookEditor.document);
    assert.equal(reopened.document.getCell(0).source, "previous source");
    assert.deepEqual(lumine.workspace.getPaneItemsForURI(previous), []);
    assert.ok(lumine.workspace.getPaneItemsForURI(current).includes(placeholder));
  });

  it("keeps the native case alias when this filesystem accepts it", async () => {
    const file = notebook("alias.ipynb", "alias source");
    const alias = path.join(directory, "ALIAS.IPYNB");
    const first = await open(file);
    if (!fs.existsSync(alias)) {
      assert.equal(main.getDocumentRegistry().getDocument(file), first.document);
      return;
    }
    assert.equal(fs.statSync(alias).ino, fs.statSync(file).ino);
    const second = await open(alias);
    assert.equal(second.document, first.document);
    assert.equal(second.document.getCell(0).source, "alias source");
  });
});
