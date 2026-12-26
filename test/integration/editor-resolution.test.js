const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const NotebookDocument = require("../../lib/notebook-document");
const JupyterNotebookEditor = require("../../lib/jupyter-notebook-editor");

// The workspace resolves the status bar's editors through this item protocol
// (Workspace#getActiveFileTextEditor / #getActiveEmbeddedTextEditor): the
// backing source editor answers for the file — encoding and line endings —
// and the active cell's editor for what is being edited.
describe("JupyterNotebookEditor text-editor resolution", () => {
  let document_;
  let editor;

  beforeEach(async () => {
    document_ = new NotebookDocument(null);
    await document_.initialize();
    document_.insertCell(1, "markdown");
    document_.insertCell(2, "code");
    editor = new JupyterNotebookEditor(document_);
    await editor._sourceEditorSetupPromise;
  });

  afterEach(() => {
    if (!editor._destroyed) editor.destroy();
    if (document_.refCount <= 0) document_.destroy();
  });

  it("names the backing source editor as the file text editor", () => {
    assert.notEqual(editor.getFileTextEditor(), null);
    assert.equal(editor.getFileTextEditor(), editor.getSourceEditor());
  });

  it("names the active cell's editor only in edit mode and signals mode and cell changes", () => {
    const signals = [];
    editor.onDidChangeActiveTextEditors(() => signals.push(true));

    editor.setActiveCell(0);
    assert.equal(editor.getActiveEmbeddedTextEditor(), null);
    editor.view.setMode("edit");
    const first = editor.getActiveEmbeddedTextEditor();
    assert.notEqual(first, null);
    assert.equal(first, editor.getCellEditor(1));

    editor.setActiveCell(2);
    assert.ok(signals.length > 0);
    const third = editor.getActiveEmbeddedTextEditor();
    assert.equal(third, editor.getCellEditor(3));
    assert.notEqual(third, first);

    const signalCount = signals.length;
    editor.view.setMode("command");
    assert.equal(signals.length, signalCount + 1);
    assert.equal(editor.getActiveEmbeddedTextEditor(), null);
    editor.view.setMode("command");
    assert.equal(signals.length, signalCount + 1);
  });

  it("resolves no embedded editor for a rendered markdown cell", () => {
    editor.setActiveCell(1);
    assert.equal(editor.getActiveEmbeddedTextEditor(), null);
  });

  it("resolves raw and editable markdown editors in edit mode", async () => {
    document_.insertCell(3, "raw");
    editor.setActiveCell(3);
    editor.view.setMode("edit");
    assert.equal(
      editor.getActiveEmbeddedTextEditor(),
      editor.getCellEditorById(document_.cells[3].id),
    );

    editor.setActiveCell(1);
    await Promise.resolve();
    assert.equal(
      editor.getActiveEmbeddedTextEditor(),
      editor.getCellEditorById(document_.cells[1].id),
    );
  });
});
