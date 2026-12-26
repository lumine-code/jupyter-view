const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));

describe("notebook pane copies", () => {
  let editor, items, main;

  beforeEach(async () => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    for (const name of ["language-json", "language-python", "language-gfm", "language-text"])
      await (
        await lumine.packages.activatePackage(name)
      ).resourceLoadPromise;
    main = (await lumine.packages.activatePackage("jupyter-view")).mainModule;
    editor = await main.newNotebook();
    await editor._sourceEditorSetupPromise;
    items = [editor];
  });

  afterEach(() => {
    for (const item of items) if (!item._destroyed) item.destroy();
  });

  it("copies current cell edits and selection without deferred focus changes", async () => {
    const document = editor.document;
    document.insertCell(1);
    await frame();
    editor.activeCellIndex = 1;
    editor.updateView();
    await frame();
    editor.view.selectedCells = new Set([0, 1]);
    const source = editor.view.cellViews.get(document.cells[1].id).editor;
    source.setText("current unsaved text");
    source.setCursorBufferPosition([0, 4]);
    editor.view.setMode("command");
    const copy = editor.copy();
    items.push(copy);
    const other = window.document.createElement("button");
    globalThis.attachToDOM(other);
    other.focus();
    await copy._sourceEditorSetupPromise;
    for (let index = 0; index < 5; index++) await frame();
    assert.equal(window.document.activeElement, other);
    assert.equal(copy.document, document);
    assert.notEqual(copy.getElement(), editor.getElement());
    assert.equal(copy.activeCellIndex, 1);
    assert.deepEqual([...copy.view.selectedCells], [0, 1]);
    const copiedSource = copy.view.cellViews.get(document.cells[1].id).editor;
    assert.notEqual(copiedSource, source);
    assert.equal(copiedSource.getText(), "current unsaved text");
    assert.equal(copiedSource.getCursorBufferPosition().column, 4);
    editor.destroy();
    assert.equal(document.isDestroyed(), false);
    assert.equal(copy.document, document);
  });

  it("cancels a copy waiting for document hydration without creating another editor", async () => {
    const Editor = require("../../lib/jupyter-notebook-editor");
    let resolveDocument;
    const loading = new Promise((resolve) => {
      resolveDocument = resolve;
    });
    const placeholder = Editor.deserialize(
      { documentId: "pending-copy" },
      {
        documentRegistry: {
          reserveDocumentView: () => ({ dispose() {} }),
          getOrCreateDocumentById: () => loading,
        },
      },
    );
    items.push(placeholder);
    const controller = new AbortController();
    const copying = placeholder.copy({ signal: controller.signal });
    controller.abort();
    await assert.rejects(copying);
    resolveDocument(editor.document);
    await placeholder._loadingPromise;
    assert.equal(placeholder.document, editor.document);
  });
});
