const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const etch = require("@lumine-code/etch");

describe("Notebook cell syntax in the worker", () => {
  let view, execution;
  beforeEach(async () => {
    execution = lumine.grammars.syntaxExecution;
    lumine.grammars.syntaxExecution = "worker";
    for (const name of [
      "language-python",
      "language-html",
      "language-shellscript",
      "language-gfm",
      "language-text",
    ])
      await lumine.packages.activatePackage(name);
  });
  afterEach(() => {
    view?.destroy();
    lumine.grammars.syntaxWorkerService?.dispose();
    lumine.grammars.syntaxWorkerService = null;
    lumine.grammars.syntaxExecution = execution;
  });
  function mount(source) {
    const CellView = require("../../lib/cells/cell-view");
    view = new CellView({
      cell: { id: "worker-magic", type: "code", source, outputs: [], metadata: {} },
      index: 0,
      active: true,
      selected: false,
      mode: "edit",
      notebookLanguage: "python",
      cellSourceRevision: 0,
    });
    etch.updateSync(view);
    return view.editor;
  }
  async function inspect() {
    assert.equal(view.editor.getBuffer().getLanguageMode().asynchronousSyntax, true);
    await view.editor.whenGrammarSettled();
    return view.editor.analyzeSyntax(require.resolve("../helpers/cell-syntax"), "inspect");
  }
  it("keeps CRLF and Unicode source while excluding the magic header and retaining body-edit ownership", async () => {
    const source = "\r\n%%html --isolated\r\n<b>😀</b>\r\n";
    const editor = mount(source);
    const first = await inspect();
    assert.equal(first.start.row, 2);
    assert.equal(first.hasError, false);
    assert.equal(first.source, source);
    const mode = editor.getBuffer().getLanguageMode(),
      policy = view.rootRangesDisposable;
    const marker = view._magicPrefix.marker;
    editor.setTextInBufferRange(
      [
        [2, 3],
        [2, 5],
      ],
      "text",
    );
    assert.equal((await inspect()).hasError, false);
    assert.equal(editor.getBuffer().getLanguageMode(), mode);
    assert.equal(view.rootRangesDisposable, policy);
    assert.equal(view._magicPrefix.marker, marker);
    editor.setText("%%bash\nprintf 'ok'\n");
    assert.equal((await inspect()).start.row, 1);
    assert.equal(editor.getGrammar().scopeName, "source.shell");
    editor.undo();
    await inspect();
    assert.equal(editor.getGrammar().scopeName, "text.html.basic");
    editor.redo();
    await inspect();
    assert.equal(editor.getGrammar().scopeName, "source.shell");
  });
  it("updates the range policy when the notebook language changes but the body grammar stays the same", async () => {
    const editor = mount("%%bash\nprintf 'ok'\n");
    assert.equal((await inspect()).start.row, 1);
    const mode = editor.getBuffer().getLanguageMode();
    await view.update({ ...view.props, notebookLanguage: "shell" });
    assert.equal((await inspect()).start.row, 0);
    assert.equal(editor.getBuffer().getLanguageMode(), mode);
    assert.equal(view.cellMagic(), null);
    await view.update({ ...view.props, notebookLanguage: "python" });
    assert.equal((await inspect()).start.row, 1);
    assert.equal(editor.getBuffer().getLanguageMode(), mode);
  });
  it("reinstalls a portable policy after rebuilding the cell editor", async () => {
    const editor = mount("%%html\n<b>text</b>\n");
    await inspect();
    await view.update({ cell: { ...view.props.cell, type: "markdown" } });
    assert.equal((await inspect()).start.row, 0);
    assert.equal(editor.isDestroyed(), true);
    await view.update({ cell: { ...view.props.cell, type: "code" } });
    assert.equal((await inspect()).start.row, 1);
    view.editor.setText("%%html");
    assert.equal((await inspect()).children, 0);
  });
});
