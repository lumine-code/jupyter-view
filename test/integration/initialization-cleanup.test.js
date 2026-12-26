const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Jupyter View initialization cleanup", () => {
  it("releases bootstrap registries when unloaded before activation", async (t) => {
    const pack = lumine.packages.loadPackage("jupyter-view");
    pack.requireMainModule();
    pack.initializeForExternalUse("document restoration");
    const { documentRegistry, linterEditors, autocompleteWatch } = pack.mainModule;
    assert.equal(pack.mainInitialized, true);
    assert.equal(pack.mainActivated, false);
    t.mock.method(console, "error", () => {});

    await lumine.packages.unloadPackage("jupyter-view", { serialize: false });

    assert.equal(documentRegistry._destroyed, true);
    assert.equal(linterEditors.disposed, true);
    assert.equal(autocompleteWatch.disposed, true);
    assert.equal(console.error.mock.callCount(), 0);
  });
});
