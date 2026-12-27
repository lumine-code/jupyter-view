const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

async function waitFor(predicate, message, timeout = 5000) {
  const started = performance.now();
  while (!predicate()) {
    if (performance.now() - started > timeout) throw new Error(`Timed out waiting for ${message}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

describe("notebook navigation-panel integration", () => {
  let editor, notebook, navigation;

  beforeEach(async () => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    for (const name of ["language-json", "language-python", "language-gfm", "language-text"]) {
      const grammarPackage = await lumine.packages.activatePackage(name);
      await grammarPackage.resourceLoadPromise;
    }
    await lumine.packages.deactivatePackage("navigation-panel");
    navigation = (await lumine.packages.activatePackage("navigation-panel")).mainModule;
    await lumine.packages.activatePackage(path.resolve(__dirname, "../.."));
    const NotebookDocument = require("../../lib/notebook-document");
    const JupyterNotebookEditor = require("../../lib/jupyter-notebook-editor");
    notebook = new NotebookDocument();
    await notebook.initializeFromData({
      nbformat: 4,
      nbformat_minor: 5,
      metadata: {},
      cells: [
        { id: "chapter", cell_type: "markdown", source: "# Chapter", metadata: {} },
        { id: "detail", cell_type: "markdown", source: "## Detail", metadata: {} },
        {
          id: "body",
          cell_type: "markdown",
          source: Array.from({ length: 40 }, (_, index) => `Paragraph ${index + 1}.`).join("\n\n"),
          metadata: {},
        },
        { id: "last", cell_type: "markdown", source: "# Last section", metadata: {} },
      ],
    });
    editor = new JupyterNotebookEditor(notebook);
    editor.getElement().style.cssText = "position:absolute;width:800px;height:400px;top:0;left:0";
    await editor._sourceEditorSetupPromise;
    await lumine.workspace.open(editor);
    lumine.commands.dispatch(editor.getElement(), "navigation-panel:open");
    await waitFor(
      () =>
        navigation.provideNavigationHeaders().getEditor() === editor &&
        navigation.navigationTree?.element.querySelectorAll(".navigation-text").length === 3,
      "notebook outline in navigation-panel",
      10000,
    );
    await lumine.views.getNextUpdatePromise();
    await new Promise((resolve) => setImmediate(resolve));
  });

  afterEach(async () => {
    await lumine.packages.deactivatePackage("navigation-panel");
    editor?.destroy();
    notebook?.destroy();
    editor = null;
    notebook = null;
    await lumine.fileWatchClient.settlePendingTeardown();
  });

  it(
    "tracks the active and visible sections without rescanning or replacing panel rows",
    { timeout: 15000 },
    async (t) => {
      const service = navigation.provideNavigationHeaders();
      const tree = navigation.navigationTree;
      const headers = navigation.headers;
      const rows = [...tree.element.querySelectorAll(".navigation-block")];
      const scan = t.mock.method(
        require("../../lib/document/notebook-headings"),
        "collectHeadings",
      );
      const build = t.mock.method(navigation.adapterManager, "buildHeaders");
      const update = t.mock.method(tree, "update");

      editor.setActiveCell(1);
      await waitFor(
        () =>
          service.getFlattenHeaders().find((header) => header.text === "Detail")?.currentCount ===
          1,
        "active notebook detail",
      );
      assert.equal(navigation.headers[0].currentCount, 0);
      assert.equal(navigation.headers[0].stackCount, 1);

      const container = editor.view.cellsContainer;
      container.scrollTop = container.scrollHeight;
      container.dispatchEvent(new Event("scroll"));
      await waitFor(
        () =>
          service.getFlattenHeaders().find((header) => header.text === "Last section")
            ?.visibility === 1,
        "visible final notebook section",
      );
      assert.equal(scan.mock.callCount(), 0);
      assert.equal(build.mock.callCount(), 0);
      assert.equal(update.mock.callCount(), 0);
      assert.equal(navigation.headers, headers);
      assert.deepEqual([...tree.element.querySelectorAll(".navigation-block")], rows);
    },
  );

  it(
    "replaces a changed outline completely and tracks the new nested paths",
    { timeout: 15000 },
    async (t) => {
      const service = navigation.provideNavigationHeaders();
      const previous = navigation.headers;
      notebook.updateCellSource(0, "# Renamed chapter\n## New detail");
      await waitFor(
        () =>
          service
            .getFlattenHeaders()
            .map((header) => header.text)
            .join("|") === "Renamed chapter|New detail|Detail|Last section",
        "updated notebook outline",
      );
      await waitFor(
        () => navigation.navigationTree.element.querySelectorAll(".navigation-text").length === 4,
        "updated notebook outline rows",
      );
      assert.notEqual(navigation.headers, previous);
      const headers = navigation.headers;
      const build = t.mock.method(navigation.adapterManager, "buildHeaders");
      editor.setActiveCell(1);
      await waitFor(
        () =>
          service.getFlattenHeaders().find((header) => header.text === "Detail")?.currentCount ===
          1,
        "active heading at the updated path",
      );
      assert.equal(navigation.headers, headers);
      assert.equal(headers[0].children[0].currentCount, 0);
      assert.equal(headers[0].children[1].currentCount, 1);
      assert.equal(headers[0].stackCount, 1);
      assert.equal(build.mock.callCount(), 0);
    },
  );
});
