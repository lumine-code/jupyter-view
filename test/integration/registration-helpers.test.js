const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { createRequire } = require("node:module");
const { Disposable } = require("lumine");

describe("Notebook registration helper ownership", () => {
  afterEach(async () => {
    if (lumine.packages.isPackageLoaded("jupyter-view"))
      await lumine.packages.unloadPackage("jupyter-view");
  });

  it("shares cold helper objects with synchronous initialization and replaces them on reload", async (t) => {
    const packagePath = lumine.packages.resolvePackagePath("jupyter-view");
    if (lumine.packages.isPackageLoaded("jupyter-view"))
      await lumine.packages.unloadPackage("jupyter-view");
    const firstRequire = createRequire(path.join(packagePath, "package.json"));
    const linter = firstRequire("./lib/integrations/linter-editors");
    const autocomplete = firstRequire("./lib/integrations/autocomplete-watch");
    const Registry = firstRequire("./lib/document/notebook-document-registry");
    assert.equal(linter, Registry.linterEditors);
    assert.equal(autocomplete, Registry.autocompleteWatch);
    assert.deepEqual(Object.keys(Registry), []);
    const createLinter = t.mock.method(linter, "createLinterEditors");
    const createWatch = t.mock.method(autocomplete, "createAutocompleteWatch");
    const pack = await lumine.packages.activatePackage("jupyter-view");
    assert.equal(createLinter.mock.callCount(), 1);
    assert.equal(createWatch.mock.callCount(), 1);
    const editor = { onDidDestroy: () => new Disposable() };
    const register = t.mock.fn(globalThis.mockResult.value(new Disposable()));
    const watch = t.mock.fn(globalThis.mockResult.value(new Disposable()));
    const linterEdge = pack.mainModule.consumeLinterEditors(register);
    const watchEdge = pack.mainModule.consumeAutocompleteWatchEditor(watch);
    const added = linter.addLinterEditor(editor, { lint: false });
    const watched = autocomplete.watchCellEditor(editor);
    assert.deepEqual(globalThis.callArgs(register), [[editor, { lint: false }]]);
    assert.deepEqual(globalThis.callArgs(watch), [[editor, ["default", "workspace-center"]]]);
    added.dispose();
    watched.dispose();
    linterEdge.dispose();
    watchEdge.dispose();
    await lumine.packages.unloadPackage("jupyter-view");
    const current = await lumine.packages.activatePackage("jupyter-view");
    const currentRequire = createRequire(path.join(current.path, "package.json"));
    const CurrentRegistry = currentRequire("./lib/document/notebook-document-registry");
    assert.equal(
      currentRequire("./lib/integrations/linter-editors"),
      CurrentRegistry.linterEditors,
    );
    assert.equal(
      currentRequire("./lib/integrations/autocomplete-watch"),
      CurrentRegistry.autocompleteWatch,
    );
    assert.notEqual(CurrentRegistry, Registry);
    assert.notEqual(CurrentRegistry.linterEditors.LinterEditors, linter.LinterEditors);
    assert.notEqual(
      CurrentRegistry.autocompleteWatch.AutocompleteWatch,
      autocomplete.AutocompleteWatch,
    );
  });
});
