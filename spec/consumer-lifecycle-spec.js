describe("notebook service consumer retirement", () => {
  it("only receives newly published providers after reactivation once serialization begins", async () => {
    const packages = lumine.packages;
    await packages.deactivatePackage("jupyter-view", { serialize: false });
    const pack = packages.loadPackage("jupyter-view");
    pack.requireMainModule();
    const main = pack.mainModule;
    const consume = spyOn(main, "consumeJupyterExecution").and.callThrough();
    const previous = { execute: jasmine.createSpy("previous execution") };
    const replacement = { execute: jasmine.createSpy("replacement execution") };
    const previousLease = packages.serviceHub.provide("jupyter.execution", "1.0.0", previous);
    const preparing = Promise.withResolvers();
    const release = Promise.withResolvers();
    let notebook, stopping, replacementLease;

    try {
      await packages.activatePackage(pack.name);
      expect(main.executionService).toBe(previous);
      expect(consume).toHaveBeenCalledTimes(1);
      notebook = await main.newNotebook();
      await notebook._sourceEditorSetupPromise;
      const source = notebook.sourceController;
      const flush = source.flush.bind(source);
      spyOn(source, "flush").and.callFake(async () => {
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
      expect(packages.getPackageLifecycleState(pack.name)).toBe("deactivating");

      replacementLease = packages.serviceHub.provide("jupyter.execution", "1.0.0", replacement);
      expect(consume).toHaveBeenCalledTimes(1);
      expect(main.executionService).toBe(previous);

      release.resolve();
      await stopping;
      expect(main.executionService).toBeNull();
      previousLease.dispose();

      const reactivated = await packages.activatePackage(pack.name);
      expect(reactivated.mainModule.executionService).toBe(replacement);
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
