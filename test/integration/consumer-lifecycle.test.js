const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
describe("notebook service consumer retirement", () => {
  it("only receives newly published providers after reactivation once serialization begins", async (t) => {
    const packages = lumine.packages;
    await packages.deactivatePackage("jupyter-view", { serialize: false });
    const pack = packages.loadPackage("jupyter-view");
    pack.requireMainModule();
    const main = pack.mainModule;
    const consume = t.mock.method(main, "consumeJupyterExecution");
    const previous = { execute: t.mock.fn() };
    const replacement = { execute: t.mock.fn() };
    const previousLease = packages.serviceHub.provide("jupyter.execution", "1.0.0", previous);
    const preparing = Promise.withResolvers();
    const release = Promise.withResolvers();
    let notebook, stopping, replacementLease;

    try {
      await packages.activatePackage(pack.name);
      assert.equal(main.executionService, previous);
      assert.equal(consume.mock.callCount(), 1);
      notebook = await main.newNotebook();
      await notebook._sourceEditorSetupPromise;
      const source = notebook.sourceController;
      const flush = source.flush.bind(source);
      t.mock.method(source, "flush", async () => {
        preparing.resolve();
        await release.promise;
        return flush();
      });

      stopping = packages.deactivatePackage(pack.name);
      await Promise.race([
        preparing.promise,
        stopping.then(() => {
          throw new Error("Notebook deactivation did not prepare its source for serialization");
        }),
      ]);
      assert.equal(packages.getPackageLifecycleState(pack.name), "deactivating");

      replacementLease = packages.serviceHub.provide("jupyter.execution", "1.0.0", replacement);
      assert.equal(consume.mock.callCount(), 1);
      assert.equal(main.executionService, previous);

      release.resolve();
      await stopping;
      assert.equal(main.executionService, null);
      previousLease.dispose();

      const reactivated = await packages.activatePackage(pack.name);
      assert.equal(reactivated.mainModule.executionService, replacement);
    } finally {
      release.resolve();
      await Promise.allSettled([stopping]);
      replacementLease?.dispose();
      previousLease.dispose();
      notebook?.destroy();
      await packages.deactivatePackage(pack.name, { serialize: false });
    }
  });
});
