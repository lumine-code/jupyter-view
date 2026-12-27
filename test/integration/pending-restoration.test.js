const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("pending notebook view ownership", () => {
  let Registry, NotebookEditor, registry;
  const data = {
    nbformat: 4,
    nbformat_minor: 5,
    metadata: {},
    cells: [
      {
        id: "cell",
        cell_type: "code",
        source: ["restored source"],
        metadata: {},
        outputs: [],
        execution_count: null,
      },
    ],
  };

  beforeEach(() => {
    Registry = require("../../lib/document/notebook-document-registry");
    NotebookEditor = require("../../lib/jupyter-notebook-editor");
    registry = new Registry({ document: { filePath: null, notebookData: data } });
  });
  afterEach(() => registry.destroy());

  it("releases a restored document when its only placeholder closes during loading", async () => {
    const editor = NotebookEditor.deserialize(
      { documentId: "document" },
      { documentRegistry: registry },
    );
    const loading = editor._loadingPromise;
    editor.destroy();
    await loading;
    assert.equal(editor.document, null);
    assert.deepEqual(registry.getDocuments(), []);
    assert.equal(registry._pendingViews.size, 0);
  });

  it("publishes the restored document binding without announcing a spurious path change", async (t) => {
    const editor = NotebookEditor.deserialize(
      { documentId: "document", filePath: null },
      { documentRegistry: registry },
    );
    const changedPath = t.mock.fn();
    const bindings = [];
    editor.onDidChangePath(changedPath);
    editor.onDidChangeURI((uri) => bindings.push([uri, editor.getPaneItemDocument()]));
    try {
      await editor._loadingPromise;
      assert.equal(bindings.length, 1);
      assert.equal(bindings[0][0], null);
      assert.equal(bindings[0][1], editor.document);
      assert.equal(changedPath.mock.callCount(), 0);
    } finally {
      editor.destroy();
    }
  });

  it("keeps the shared load for a surviving split when the earlier placeholder closes", async () => {
    const first = NotebookEditor.deserialize(
      { documentId: "document" },
      { documentRegistry: registry },
    );
    const second = NotebookEditor.deserialize(
      { documentId: "document" },
      { documentRegistry: registry },
    );
    const loading = Promise.all([first._loadingPromise, second._loadingPromise]);
    first.destroy();
    try {
      await loading;
      assert.equal(first.document, null);
      assert.notEqual(second.document, undefined);
      assert.equal(second.document.isDestroyed(), false);
      assert.equal(second.document.refCount, 1);
      assert.equal(second.document.getCell(0).source, "restored source");
      assert.deepEqual(registry.getDocuments(), [second.document]);
      assert.equal(registry._pendingViews.size, 0);
    } finally {
      second.destroy();
    }
  });
});
