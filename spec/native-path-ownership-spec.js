const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

describe("notebook native path ownership", () => {
  let main, directory, editors;

  beforeEach(async () => {
    for (const method of ["openExternal", "openPath", "showItemInFolder", "openApplication"])
      spyOn(lumine.shell, method).and.resolveTo();
    spyOn(lumine.application, "openWindow").and.resolveTo();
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
      expect(fs.statSync(upper).ino).not.toBe(fs.statSync(lower).ino);
      const first = await open(upper);
      const second = await open(lower);
      expect(second.getPath()).toBe(lower);
      expect(second.document).not.toBe(first.document);
      expect(second.document.getCell(0).source).toBe("lower source");
    });

  it("keeps reopening the same literal path on one shared document", async () => {
    const file = notebook("same.ipynb", "owned source");
    const first = await open(file);
    const unrelated = await open(notebook("other.ipynb", "unrelated"));
    const read = spyOn(unrelated, "getPath").and.callThrough();
    const lookup = spyOn(lumine.workspace, "getPaneItemsForURI").and.callThrough();
    const second = await main.openNotebook(file);
    editors.push(second);
    expect(second.document).toBe(first.document);
    expect(second.document.getCell(0).source).toBe("owned source");
    expect(lookup).toHaveBeenCalledWith(file);
    expect(read).not.toHaveBeenCalled();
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

    expect(await first.saveAs(saved)).toBe(true);
    expect(views(original)).toEqual([]);
    expect(views(saved)).toEqual([first, second]);
    expect(registry.getDocument(original)).toBeUndefined();
    first.document.setPath(moved);
    expect(views(saved)).toEqual([]);
    expect(views(moved)).toEqual([first, second]);
    expect(registry.getDocument(saved)).toBeUndefined();
    expect(registry.getDocument(moved)).toBe(first.document);
    expect(uris).toEqual([saved, moved]);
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
    expect(lumine.workspace.getPaneItemsForURI(previous)).toEqual([placeholder]);
    const opening = main.openNotebook(previous);
    const reopened = await opening;
    editors.push(reopened);
    expect(reopened.document).not.toBe(notebookEditor.document);
    expect(reopened.document.getCell(0).source).toBe("previous source");
    expect(lumine.workspace.getPaneItemsForURI(previous)).toEqual([]);
    expect(lumine.workspace.getPaneItemsForURI(current)).toContain(placeholder);
  });

  it("keeps the native case alias when this filesystem accepts it", async () => {
    const file = notebook("alias.ipynb", "alias source");
    const alias = path.join(directory, "ALIAS.IPYNB");
    const first = await open(file);
    if (!fs.existsSync(alias)) {
      expect(main.getDocumentRegistry().getDocument(file)).toBe(first.document);
      return;
    }
    expect(fs.statSync(alias).ino).toBe(fs.statSync(file).ino);
    const second = await open(alias);
    expect(second.document).toBe(first.document);
    expect(second.document.getCell(0).source).toBe("alias source");
  });
});
