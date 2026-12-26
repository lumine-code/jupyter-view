const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const etch = require("@lumine-code/etch");

describe("notebook cell magic syntax", () => {
  let view;
  let CellView;

  const mount = (source, overrides = {}) => {
    view = new CellView({
      cell: { id: "magic-cell", type: "code", source, outputs: [], metadata: {}, ...overrides },
      index: 0,
      active: true,
      selected: false,
      mode: "edit",
      notebookLanguage: "python",
      cellSourceRevision: 0,
    });
    etch.updateSync(view);
    return view.editor;
  };

  const inspect = (editor) =>
    editor.analyzeSyntax(require.resolve("../helpers/cell-syntax"), "inspect");

  const settle = async (editor) => {
    const mode = editor.getBuffer().getLanguageMode();
    await mode.ready;
    await mode.atGrammarSettlement();
    return mode;
  };

  beforeEach(async () => {
    for (const name of [
      "language-python",
      "language-ipython",
      "language-html",
      "language-shellscript",
      "language-gfm",
      "language-text",
    ]) {
      await lumine.packages.activatePackage(name);
    }
    CellView = require("../../lib/cell-view");
  });

  afterEach(() => view?.destroy());

  it("parses only Bash body and keeps percent comments inside the notebook cell", async () => {
    const source = "%%bash -e\nprintf 'ok'\n# %% [markdown]\nprintf 'later'\n";
    const editor = mount(source);
    await settle(editor);
    assert.equal(editor.getGrammar().scopeName, "source.shell");
    assert.equal((await inspect(editor)).hasError, false);
    assert.equal((await inspect(editor)).start.row, 1);
    assert.equal(editor.getText(), source);
    assert.equal(view.props.cell.type, "code");
    assert.ok((await inspect(editor)).comments.includes("# %% [markdown]"));
  });

  it("keeps Python markers as comments and line magics as Python syntax errors", async () => {
    const editor = mount("# %% [markdown]\nvalue = 1\n");
    const mode = await settle(editor);
    assert.equal(editor.getGrammar().scopeName, "source.python");
    assert.equal((await inspect(editor)).hasError, false);
    assert.equal((await inspect(editor)).assignments, 1);
    editor.setText("%pwd\n");
    await mode.atGrammarSettlement();
    assert.equal((await inspect(editor)).hasError, true);
  });

  it("preserves the parser, range policy and header decoration on ordinary body edits", async (t) => {
    const editor = mount("\n%%html --isolated\n<b>one</b>\n");
    const mode = await settle(editor);
    const root = mode.rootLanguageLayer;
    const token = editor.getBuffer().getSyntaxSnapshotToken();
    assert.notEqual(token, null);
    const policy = view.rootRangesDisposable;
    const prefix = view._magicPrefix.marker;
    const decoration = view._magicDecoration;
    const assign = t.mock.method(lumine.grammars, "assignLanguageMode");
    editor.setTextInBufferRange(
      [
        [2, 3],
        [2, 6],
      ],
      "two",
    );
    await mode.atGrammarSettlement();
    assert.equal(editor.getBuffer().getLanguageMode(), mode);
    if (root) assert.equal(mode.rootLanguageLayer, root);
    // Reuse the syntax owner while retiring caches bound to the previous text.
    assert.notEqual(editor.getBuffer().getSyntaxSnapshotToken(), null);
    assert.notEqual(editor.getBuffer().getSyntaxSnapshotToken(), token);
    assert.equal(view.rootRangesDisposable, policy);
    assert.equal(view._magicPrefix.marker, prefix);
    assert.equal(view._magicDecoration, decoration);
    assert.equal(assign.mock.callCount(), 0);
    assert.equal(editor.getText(), "\n%%html --isolated\n<b>two</b>\n");
    assert.equal((await inspect(editor)).hasError, false);
    assert.equal((await inspect(editor)).start.row, 2);
  });

  it("keeps Markdown injections through source echoes and external body edits", async (t) => {
    const editor = mount("%%markdown\n# Title\nparagraph text\n");
    const mode = await settle(editor);
    const layers = (await inspect(editor)).layers;
    const inlineLayers = mode.getAllInjectionLayers?.();
    assert.ok(layers.length > 1);
    editor.setTextInBufferRange(
      [
        [2, 10],
        [2, 11],
      ],
      "T",
    );
    await settle(editor);
    const parse = mode.parse ? t.mock.method(mode, "parse") : null;
    const token = editor.getBuffer().getSyntaxSnapshotToken();

    view.update({ cell: { ...view.props.cell, source: editor.getText() }, cellSourceRevision: 1 });
    await settle(editor);
    if (parse) assert.ok(parse.mock.callCount() === 0);
    assert.equal(editor.getBuffer().getSyntaxSnapshotToken(), token);

    view.update({
      cell: { ...view.props.cell, source: "%%markdown\n# Title\nparagraph Test\n" },
      cellSourceRevision: 2,
    });
    await settle(editor);
    assert.equal(editor.getBuffer().getLanguageMode(), mode);
    const current = (await inspect(editor)).layers;
    assert.deepEqual(current, layers);
    assert.notEqual(editor.getBuffer().getSyntaxSnapshotToken(), token);
    if (inlineLayers)
      mode
        .getAllInjectionLayers()
        .forEach((layer, index) => assert.equal(layer, inlineLayers[index]));
    if (parse) {
      assert.ok(parse.mock.callCount() > 0);
      parse.mock.calls.map((call) => call.arguments).forEach((args) => assert.ok(args[1]));
    }
    assert.equal(editor.getText(), "%%markdown\n# Title\nparagraph Test\n");
  });

  it("changes body grammar immediately when a header is edited or removed", async () => {
    const editor = mount("%%html\n<b>one</b>\n");
    await settle(editor);
    editor.setText("%%bash\nprintf 'ok'\n");
    await settle(editor);
    assert.equal(editor.getGrammar().scopeName, "source.shell");
    assert.equal((await inspect(editor)).hasError, false);
    editor.setText("value = 1\n");
    await settle(editor);
    assert.equal(editor.getGrammar().scopeName, "source.python");
    assert.ok((await inspect(editor)).start.row === 0);
    assert.equal(view._magicDecoration, null);
  });

  it("recomputes header syntax on undo and redo without restoring obsolete prefix markers", async () => {
    const editor = mount("%%html\n<b>one</b>\n");
    await settle(editor);
    editor.setText("%%bash\nprintf 'ok'\n");
    await settle(editor);
    editor.undo();
    await settle(editor);
    assert.equal(editor.getGrammar().scopeName, "text.html.basic");
    assert.equal(view.cellMagic().name, "html");
    editor.redo();
    await settle(editor);
    assert.equal(editor.getGrammar().scopeName, "source.shell");
    assert.equal(view.cellMagic().name, "bash");
  });

  it("handles a header without body, unknown magics and explicit body languages", async () => {
    const editor = mount("%%bash");
    await settle(editor);
    assert.equal((await inspect(editor)).hasError, false);
    assert.ok((await inspect(editor)).children === 0);
    editor.setText("%%custom\nopaque content\n");
    await settle(editor);
    assert.equal(editor.getGrammar().scopeName, "text.plain");
    view.props.cell.metadata = { vscode: { languageId: "html" } };
    view.update({ cell: view.props.cell });
    await settle(editor);
    assert.equal(editor.getGrammar().scopeName, "text.html.basic");
    assert.equal((await inspect(editor)).start.row, 1);
  });

  it("does not scan magic prefixes for a cell restored with None", (t) => {
    const { CellMagicPrefix } = require("../../lib/cell-magic");
    const prefix = t.mock.method(CellMagicPrefix.prototype, "get");
    const editor = mount("\n\n%%html\n<b>source</b>\n", {
      metadata: { vscode: { languageId: lumine.grammars.nullGrammar.scopeName } },
    });
    assert.equal(editor.getGrammar(), lumine.grammars.nullGrammar);
    assert.equal(prefix.mock.callCount(), 0);
    assert.equal(view.rootRangesDisposable, null);
    assert.equal(view._magicDecoration, null);
    assert.equal(editor.getText(), "\n\n%%html\n<b>source</b>\n");
  });

  it("pauses magic analysis and decorations for None and resumes with the source intact", async (t) => {
    const editor = mount("%%html\n<b>source</b>\n");
    await settle(editor);
    const grammar = editor.getGrammar();
    view.props.onLanguageChange = (languageId) => {
      view.props.cell.metadata = languageId ? { vscode: { languageId } } : {};
    };
    const prefix = t.mock.method(view._magicPrefix, "get");
    lumine.grammars.assignGrammar(editor, lumine.grammars.nullGrammar);
    assert.equal(view._magicDecoration, null);
    assert.equal(view.rootRangesDisposable, null);
    const source = "\n\n%%html\n<b>changed</b>\n";
    editor.setText(source);
    view.refreshCellMagic();
    assert.equal(prefix.mock.callCount(), 0);
    assert.equal(editor.getGrammar(), lumine.grammars.nullGrammar);

    lumine.grammars.assignGrammar(editor, grammar);
    await settle(editor);
    assert.ok(prefix.mock.callCount() > 0);
    assert.notEqual(view._magicDecoration, null);
    assert.notEqual(view.rootRangesDisposable, null);
    assert.equal(editor.getText(), source);
  });

  it("does not interpret a later magic or a magic in a non-Python notebook", async () => {
    const editor = mount("# comment\n%%bash\nprintf 'ok'\n");
    await settle(editor);
    assert.equal(editor.getGrammar().scopeName, "source.python");
    assert.equal(view.cellMagic(), null);
    view.props.notebookLanguage = "shell";
    editor.setText("%%bash\nprintf 'ok'\n");
    view.update({ cell: view.props.cell });
    await settle(editor);
    assert.equal(view.cellMagic(), null);
    assert.ok((await inspect(editor)).start.row === 0);
  });
});
