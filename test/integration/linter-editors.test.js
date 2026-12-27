const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  createLinterEditors,
  consumeLinterEditors,
  addLinterEditor,
} = require("../../lib/integrations/linter-editors");

// The notebook's source editor is not a pane item, so the linter never
// discovers it on its own; this holder hands it over through the
// `linter.editors` service. Editors and the service arrive in either order,
// and each side can go away first.
describe("lib/integrations/linter-editors", () => {
  let registrations;
  let serviceDisposable;
  let ownership;

  const register = (editor) => {
    const entry = { editor, disposed: false };
    registrations.push(entry);
    return {
      dispose() {
        entry.disposed = true;
      },
    };
  };

  const buildEditor = () => lumine.workspace.buildTextEditor();

  beforeEach(() => {
    registrations = [];
    serviceDisposable = null;
    // The registry belongs to whoever owns this activation of the package, so
    // each case takes it for itself. Without that, a notebook another spec file
    // left open replays into the first expectation here.
    ownership = createLinterEditors();
  });

  afterEach(() => {
    serviceDisposable?.dispose();
    ownership.dispose();
  });

  it("registers an editor added after the service connected", () => {
    serviceDisposable = consumeLinterEditors(register);
    const editor = buildEditor();

    const added = addLinterEditor(editor);

    assert.deepEqual(
      registrations.map((entry) => entry.editor),
      [editor],
    );
    added.dispose();
    assert.equal(registrations[0].disposed, true);
    editor.destroy();
  });

  it("replays an editor added before the service connected", () => {
    const editor = buildEditor();
    const added = addLinterEditor(editor);
    assert.deepEqual(registrations, []);

    serviceDisposable = consumeLinterEditors(register);

    assert.deepEqual(
      registrations.map((entry) => entry.editor),
      [editor],
    );
    added.dispose();
    editor.destroy();
  });

  it("drops its registrations when the service goes away, and replays on return", () => {
    serviceDisposable = consumeLinterEditors(register);
    const editor = buildEditor();
    const added = addLinterEditor(editor);

    serviceDisposable.dispose();
    assert.equal(registrations[0].disposed, true);

    serviceDisposable = consumeLinterEditors(register);
    assert.equal(registrations.length, 2);
    assert.equal(registrations[1].editor, editor);
    assert.equal(registrations[1].disposed, false);

    added.dispose();
    editor.destroy();
  });

  it("keeps an editor's registration options across a service reconnect", () => {
    const options = [];
    const registerWithOptions = (editor, opts) => {
      options.push(opts);
      return { dispose() {} };
    };

    const editor = buildEditor();
    const added = addLinterEditor(editor, { lint: false });

    serviceDisposable = consumeLinterEditors(registerWithOptions);
    assert.deepEqual(options, [{ lint: false }]);

    serviceDisposable.dispose();
    serviceDisposable = consumeLinterEditors(registerWithOptions);
    assert.deepEqual(options, [{ lint: false }, { lint: false }]);

    added.dispose();
    editor.destroy();
  });

  it("forgets an editor that is destroyed without its registration disposed", () => {
    serviceDisposable = consumeLinterEditors(register);
    const editor = buildEditor();
    addLinterEditor(editor);

    editor.destroy();

    assert.equal(registrations[0].disposed, true);
    serviceDisposable.dispose();
    serviceDisposable = consumeLinterEditors(register);
    assert.equal(registrations.length, 1);
  });

  it("disposes the previous registration when an editor is added twice", () => {
    serviceDisposable = consumeLinterEditors(register);
    const editor = buildEditor();

    addLinterEditor(editor);
    const second = addLinterEditor(editor, { lint: false });

    assert.equal(registrations.length, 2);
    assert.equal(registrations[0].disposed, true);
    assert.equal(registrations[1].disposed, false);
    second.dispose();
    editor.destroy();
  });

  it("disposes what it was holding when the package gives the registry up", () => {
    serviceDisposable = consumeLinterEditors(register);
    const editor = buildEditor();
    addLinterEditor(editor);
    assert.equal(registrations[0].disposed, false);

    ownership.dispose();

    assert.equal(registrations[0].disposed, true);
    ownership = createLinterEditors();
    editor.destroy();
  });

  it("hands nothing on to the next owner of the registry", () => {
    const editor = buildEditor();
    addLinterEditor(editor);

    ownership.dispose();
    ownership = createLinterEditors();
    serviceDisposable = consumeLinterEditors(register);

    assert.deepEqual(registrations, []);
    editor.destroy();
  });

  it("moves registrations to a replacement and ignores the older detach", () => {
    const editor = buildEditor();
    const added = addLinterEditor(editor);
    const first = consumeLinterEditors(register);
    serviceDisposable = consumeLinterEditors(register);
    assert.equal(registrations.length, 2);
    assert.equal(registrations[0].disposed, true);
    first.dispose();
    assert.equal(registrations[1].disposed, false);
    added.dispose();
    editor.destroy();
  });

  it("keeps a new registry when an older owner disposes after replacement", () => {
    const previous = ownership;
    ownership = createLinterEditors();
    const editor = buildEditor();
    const added = addLinterEditor(editor);
    serviceDisposable = consumeLinterEditors(register);
    previous.dispose();
    assert.equal(registrations[0].disposed, false);
    added.dispose();
    editor.destroy();
  });

  it("ignores an old provider lease after its registry is destroyed and reused", () => {
    const { LinterEditors } = require("../../lib/integrations/linter-editors");
    const registry = new LinterEditors();
    const editor = buildEditor();
    registry.add(editor);
    const first = registry.consume(register);
    registry.destroy();
    registry.add(editor);
    const replacement = registry.consume(register);
    first.dispose();
    assert.equal(registrations[1].disposed, false);
    replacement.dispose();
    registry.destroy();
    editor.destroy();
  });
});
