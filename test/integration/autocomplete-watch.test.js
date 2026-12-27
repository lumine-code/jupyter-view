const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  createAutocompleteWatch,
  consumeAutocompleteWatchEditor,
  watchCellEditor,
} = require("../../lib/integrations/autocomplete-watch");

// Cell editors are not workspace pane items, so autocomplete never finds them
// on its own; this watcher hands them over through the
// `autocomplete.watch-editor` service. Editors and the service arrive in either
// order, and each side can go away first.
describe("lib/integrations/autocomplete-watch", () => {
  let watches;
  let serviceDisposable;
  let ownership;

  const watchEditor = (editor, labels) => {
    const entry = { editor, labels, disposed: false };
    watches.push(entry);
    return {
      dispose() {
        entry.disposed = true;
      },
    };
  };

  const buildEditor = () => lumine.workspace.buildTextEditor();

  beforeEach(() => {
    watches = [];
    serviceDisposable = null;
    // The watcher belongs to whoever owns this activation of the package, so
    // each case takes it for itself rather than inheriting whatever cell
    // editors another spec file left open.
    ownership = createAutocompleteWatch();
  });

  afterEach(() => {
    serviceDisposable?.dispose();
    ownership.dispose();
  });

  it("watches an editor added after the service connected", () => {
    serviceDisposable = consumeAutocompleteWatchEditor(watchEditor);
    const editor = buildEditor();

    const watched = watchCellEditor(editor);

    assert.deepEqual(
      watches.map((entry) => entry.editor),
      [editor],
    );
    assert.deepEqual(watches[0].labels, ["default", "workspace-center"]);
    watched.dispose();
    assert.equal(watches[0].disposed, true);
    editor.destroy();
  });

  it("replays an editor added before the service connected", () => {
    const editor = buildEditor();
    const watched = watchCellEditor(editor);
    assert.deepEqual(watches, []);

    serviceDisposable = consumeAutocompleteWatchEditor(watchEditor);

    assert.deepEqual(
      watches.map((entry) => entry.editor),
      [editor],
    );
    watched.dispose();
    editor.destroy();
  });

  it("keeps replacement registrations when a previous provider detaches", () => {
    const previous = consumeAutocompleteWatchEditor(watchEditor);
    const editor = buildEditor();
    const watched = watchCellEditor(editor);
    serviceDisposable = consumeAutocompleteWatchEditor(watchEditor);
    assert.equal(watches[0].disposed, true);
    assert.equal(watches[1].disposed, false);
    previous.dispose();
    assert.equal(watches[1].disposed, false);
    watched.dispose();
    editor.destroy();
  });

  it("does not destroy a newer watcher when its previous owner disposes", () => {
    const previous = ownership;
    ownership = createAutocompleteWatch();
    serviceDisposable = consumeAutocompleteWatchEditor(watchEditor);
    const editor = buildEditor();
    const watched = watchCellEditor(editor);
    previous.dispose();
    assert.equal(watches[0].disposed, false);
    watched.dispose();
    editor.destroy();
  });

  it("drops its watches when the service goes away, and replays on return", () => {
    serviceDisposable = consumeAutocompleteWatchEditor(watchEditor);
    const editor = buildEditor();
    const watched = watchCellEditor(editor);

    serviceDisposable.dispose();
    assert.equal(watches[0].disposed, true);

    serviceDisposable = consumeAutocompleteWatchEditor(watchEditor);
    assert.equal(watches.length, 2);
    assert.equal(watches[1].editor, editor);
    assert.equal(watches[1].disposed, false);

    watched.dispose();
    editor.destroy();
  });

  it("forgets an editor that is destroyed without its watch disposed", () => {
    serviceDisposable = consumeAutocompleteWatchEditor(watchEditor);
    const editor = buildEditor();
    watchCellEditor(editor);

    editor.destroy();

    assert.equal(watches[0].disposed, true);
    serviceDisposable.dispose();
    serviceDisposable = consumeAutocompleteWatchEditor(watchEditor);
    assert.equal(watches.length, 1);
  });

  it("leaves the first watch alone when an editor is watched twice", () => {
    serviceDisposable = consumeAutocompleteWatchEditor(watchEditor);
    const editor = buildEditor();

    const first = watchCellEditor(editor);
    watchCellEditor(editor);

    assert.equal(watches.length, 1);
    assert.equal(watches[0].disposed, false);
    first.dispose();
    editor.destroy();
  });

  it("disposes what it was holding when the package gives the watcher up", () => {
    serviceDisposable = consumeAutocompleteWatchEditor(watchEditor);
    const editor = buildEditor();
    watchCellEditor(editor);
    assert.equal(watches[0].disposed, false);

    ownership.dispose();

    assert.equal(watches[0].disposed, true);
    ownership = createAutocompleteWatch();
    editor.destroy();
  });

  it("hands nothing on to the next owner of the watcher", () => {
    const editor = buildEditor();
    watchCellEditor(editor);

    ownership.dispose();
    ownership = createAutocompleteWatch();
    serviceDisposable = consumeAutocompleteWatchEditor(watchEditor);

    assert.deepEqual(watches, []);
    editor.destroy();
  });
});
