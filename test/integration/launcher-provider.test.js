const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("jupyter-view Launcher provider", () => {
  let main, provider, consumer, items;

  beforeEach(async () => {
    main = (await lumine.packages.activatePackage("jupyter-view")).mainModule;
    items = [];
    consumer = lumine.packages.serviceHub.consume("launcher.provider", "^1.0.0", (value) => {
      if (value.id === "jupyter-view") provider = value;
    });
  });

  afterEach(() => {
    consumer.dispose();
    for (const item of items) item.destroy();
  });

  it("publishes a synchronous provider that creates fresh unattached notebooks", async (t) => {
    assert.partialDeepStrictEqual(provider, { id: "jupyter-view", label: "Jupyter Notebook" });
    const open = t.mock.method(lumine.workspace, "open");
    const pane = lumine.workspace.getCenter().getActivePane();
    const activeItem = pane.getActiveItem();
    const first = await provider.create({ pane });
    const second = await provider.create({ pane });
    items.push(first, second);
    await Promise.all([first._sourceEditorSetupPromise, second._sourceEditorSetupPromise]);

    assert.equal(first.constructor.name, "JupyterNotebookEditor");
    assert.equal(first._destroyed, false);
    assert.ok(!first.getPath());
    assert.notEqual(first.document, second.document);
    assert.equal(first.getFileState(), "unmodified");
    assert.equal(second.getFileState(), "unmodified");
    assert.equal(main.notebookEditors.has(first), true);
    assert.ok(!lumine.workspace.paneForItem(first));
    assert.ok(!lumine.workspace.paneForItem(second));
    assert.equal(pane.getActiveItem(), activeItem);
    assert.equal(open.mock.callCount(), 0);
  });

  it("opens a clean notebook through the package command", async () => {
    const editor = await main.newNotebook();
    items.push(editor);
    await editor._sourceEditorSetupPromise;

    assert.equal(lumine.workspace.getActivePaneItem(), editor);
    assert.equal(editor.getFileState(), "unmodified");
    assert.equal(editor.document.isModified(), false);
    assert.equal(editor.shouldPromptToSave({ lastView: true }), false);
  });

  it("shares notebook creation with the package command", async (t) => {
    const editor = await provider.create();
    items.push(editor);
    const create = t.mock.method(
      main,
      "createNotebook",
      (
        (value) => () =>
          Promise.resolve(value)
      )(editor),
    );
    const open = t.mock.method(
      lumine.workspace,
      "open",
      (
        (value) => () =>
          Promise.resolve(value)
      )(editor),
    );

    assert.equal(await main.newNotebook(), editor);
    assert.deepEqual(
      create.mock.calls.map((call) => call.arguments),
      [[]],
    );
    assert.deepEqual(
      open.mock.calls.map((call) => call.arguments),
      [[editor]],
    );
  });

  it("does not allocate a notebook for an aborted request", async (t) => {
    const controller = new AbortController();
    controller.abort();
    const build = t.mock.method(main.getDocumentRegistry(), "buildEditor");

    await assert.rejects(provider.create({ signal: controller.signal }));
    assert.equal(build.mock.callCount(), 0);
  });

  it("destroys the notebook when cancellation arrives during creation", async (t) => {
    const controller = new AbortController();
    const registry = main.getDocumentRegistry();
    const build = registry.buildEditor.bind(registry);
    let created;
    t.mock.method(registry, "buildEditor", async (...args) => {
      created = await build(...args);
      controller.abort();
      return created;
    });

    await assert.rejects(provider.create({ signal: controller.signal }));
    assert.equal(created._destroyed, true);
    assert.equal(main.notebookEditors.has(created), false);
  });

  it("rejects a retained provider after the package generation retires", async (t) => {
    const retained = provider;
    await lumine.packages.deactivatePackage("jupyter-view");
    main = (await lumine.packages.activatePackage("jupyter-view")).mainModule;
    const build = t.mock.method(main.getDocumentRegistry(), "buildEditor");

    await assert.rejects(
      retained.create(),
      (error) => error instanceof Error && error.message === "Jupyter View is no longer active.",
    );
    assert.equal(build.mock.callCount(), 0);
  });
});
