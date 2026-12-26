const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const { CompositeDisposable, Disposable } = require("lumine");

describe("notebook execution requests and provider lifecycle", () => {
  let main, notebook, active, edges;

  beforeEach(async (t) => {
    const pack = await lumine.packages.activatePackage("jupyter-view");
    main = pack.mainModule;
    const NotebookDocument = require("../../lib/notebook-document");
    const NotebookEditor = require("../../lib/jupyter-notebook-editor");
    edges = new CompositeDisposable();
    for (const name of ["language-json", "language-python", "language-text"]) {
      const grammar = await lumine.packages.activatePackage(name);
      await grammar.resourceLoadPromise;
    }
    const build = async () => {
      const document_ = new NotebookDocument(null);
      await document_.initialize();
      const item = new NotebookEditor(document_);
      await item._sourceEditorSetupPromise;
      return item;
    };
    notebook = await build();
    active = await build();
    notebook.document.updateCellSource(0, "original()");
    t.mock.method(
      main,
      "getActiveNotebook",
      (
        (value) => () =>
          value
      )(active),
    );
  });

  afterEach(() => {
    edges.dispose();
    notebook.destroy();
    active.destroy();
  });

  const runtime = (t) => ({
    execute: t.mock.fn(
      (
        (value) => () =>
          Promise.resolve(value)
      )({ accepted: true, done: Promise.resolve({ status: "ok" }) }),
    ),
  });
  const publish = (name, service) => {
    const edge = lumine.packages.serviceHub.provide(name, "1.0.0", service);
    edges.add(edge);
    return edge;
  };
  const event = () => ({ target: notebook._containerElement });

  it("focuses and submits only the next cell in the invoked notebook and stops at the end", async (t) => {
    const execution = runtime(t);
    publish("jupyter.execution", execution);
    const command = "jupyter-view:move-down-and-run-cell";
    const second = notebook.document.insertCell(1, "code");
    notebook.document.updateCellSource(1, "next()");
    await globalThis.conditionPromise(() => notebook.getCellEditorById(second.id));
    notebook.setActiveCell(0);
    assert.equal(lumine.commands.canDispatch(notebook._containerElement, command), true);
    await lumine.commands.dispatch(notebook._containerElement, command);
    assert.equal(notebook.activeCellIndex, 1);
    const [request] = execution.execute.mock.calls.at(0).arguments;
    assert.equal(request.item, notebook);
    assert.deepEqual(
      request.targets.map((target) => target.id),
      [second.id],
    );
    assert.equal(request.targets[0].source, "next()");
    assert.equal(request.moveDown, false);
    assert.equal(request.scope, "active");
    assert.equal(lumine.commands.canDispatch(notebook._containerElement, command), false);
    await main.executeNotebook("next", false, event());
    assert.equal(execution.execute.mock.callCount(), 1);
    assert.equal(notebook.document.getCellCount(), 2);
    assert.equal(active.activeCellIndex, 0);
  });

  it("checks the next cell's grammar before moving", async (t) => {
    const execution = runtime(t);
    publish("jupyter.execution", execution);
    const second = notebook.document.insertCell(1, "code");
    await globalThis.conditionPromise(() => notebook.getCellEditorById(second.id));
    notebook.setActiveCell(0);
    notebook.setCellLanguage(1, lumine.grammars.nullGrammar.scopeName);
    assert.equal(main.canExecuteNotebook("next", event()), false);
    await main.executeNotebook("next", false, event());
    assert.equal(execution.execute.mock.callCount(), 0);
    assert.equal(notebook.activeCellIndex, 0);
  });

  it("stops on an empty neighbour without starting code from a later cell", async (t) => {
    const execution = runtime(t);
    publish("jupyter.execution", execution);
    const empty = notebook.document.insertCell(1, "code");
    notebook.document.insertCell(2, "code");
    notebook.document.updateCellSource(2, "later()");
    await globalThis.conditionPromise(() => notebook.getCellEditorById(empty.id));
    notebook.setActiveCell(0);
    await main.executeNotebook("next", false, event());
    assert.equal(notebook.activeCellIndex, 1);
    const { targets } = execution.execute.mock.calls.at(0).arguments[0];
    assert.deepEqual(
      targets.map((target) => target.id),
      [empty.id],
    );
    assert.equal(targets[0].executable, false);
  });

  it("hands off the dispatched notebook and active cell while another notebook is active", async (t) => {
    const second = notebook.document.insertCell(1, "code");
    notebook.document.updateCellSource(1, "other()");
    const execution = runtime(t);
    const receipt = { accepted: true, done: Promise.resolve({ status: "ok" }) };
    let finish;
    execution.execute.mock.mockImplementation(
      (
        (value) => () =>
          value
      )(new Promise((resolve) => (finish = resolve))),
    );
    publish("jupyter.execution", execution);

    const pending = main.executeNotebook("active", false, event());
    notebook.setActiveCell(1);

    const request = execution.execute.mock.calls.at(-1).arguments[0];
    assert.equal(request.item, notebook);
    assert.equal(request.owner, notebook.document);
    assert.deepEqual(
      request.targets.map((target) => target.source),
      ["original()"],
    );
    assert.notEqual(request.targets[0].id, second.id);
    finish(receipt);
    await assert.deepEqual(await pending, receipt);
  });

  it("leaves a None cell inert and executes when its grammar returns", async (t) => {
    const execution = runtime(t);
    publish("jupyter.execution", execution);
    const warning = t.mock.method(lumine.notifications, "addWarning", () => {});
    notebook.setCellLanguage(0, lumine.grammars.nullGrammar.scopeName);
    await main.executeNotebook("active", false, event());
    assert.equal(execution.execute.mock.callCount(), 0);
    assert.equal(warning.mock.callCount(), 0);
    assert.equal(
      lumine.commands.canDispatch(notebook._containerElement, "jupyter-view:run-cell"),
      false,
    );
    notebook.setCellLanguage(0, "python");
    await main.executeNotebook("active", false, event());
    assert.ok(execution.execute.mock.callCount() > 0);
  });

  it("reports a missing execution provider immediately and uses a later provider on the next run", async (t) => {
    const warning = t.mock.method(lumine.notifications, "addWarning", () => {});
    assert.equal(
      lumine.commands.canDispatch(notebook._containerElement, "jupyter-view:run-cell"),
      true,
    );
    const unavailable = main.executeNotebook("active", false, event());
    assert.equal(warning.mock.callCount(), 1);
    const [message, options] = warning.mock.calls[0].arguments;
    assert.equal(message, "Running notebook cells needs the jupyter-repl package");
    assert.ok(options?.description.includes("Install it to run cells."));

    const execution = runtime(t);
    publish("jupyter.execution", execution);
    await unavailable;
    assert.equal(execution.execute.mock.callCount(), 0);
    await main.executeNotebook("active", false, event());
    assert.equal(execution.execute.mock.callCount(), 1);
  });

  it("does not execute targets if the document changes during target collection", async (t) => {
    const execution = runtime(t);
    publish("jupyter.execution", execution);
    const Adapter = require("../../lib/notebook-execution-adapter");
    const getRunTargets = Adapter.prototype.getRunTargets;
    t.mock.method(Adapter.prototype, "getRunTargets", function (scope) {
      const targets = getRunTargets.call(this, scope);
      notebook.document.updateCellSource(0, "changed()");
      return targets;
    });

    await main.executeNotebook("all", false, event());
    assert.equal(execution.execute.mock.callCount(), 0);
  });

  it("propagates a rejection from the execution provider", async (t) => {
    const failure = new Error("Execution failed");
    const execution = runtime(t);
    execution.execute.mock.mockImplementation(
      (
        (error) => () =>
          Promise.reject(error)
      )(failure),
    );
    publish("jupyter.execution", execution);

    await assert.rejects(
      main.executeNotebook("active", false, event()),
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(failure),
    );
  });

  it("uses the previous execution provider for new commands after withdrawing its replacement", async (t) => {
    const previous = runtime(t);
    const previousEdge = publish("jupyter.execution", previous);
    const newer = runtime(t);
    const result = Promise.withResolvers();
    newer.execute.mock.mockImplementation(
      (
        (value) => () =>
          value
      )(result.promise),
    );
    const newerEdge = publish("jupyter.execution", newer);
    const pending = main.executeNotebook("active", false, event());

    newerEdge.dispose();
    await main.executeNotebook("active", false, event());
    assert.equal(newer.execute.mock.callCount(), 1);
    assert.equal(previous.execute.mock.callCount(), 1);

    const receipt = { accepted: true, done: Promise.resolve({ status: "ok" }) };
    result.resolve(receipt);
    await assert.deepEqual(await pending, receipt);

    const duplicate = publish("jupyter.execution", previous);
    previousEdge.dispose();
    assert.equal(main.executionService, previous);
    duplicate.dispose();
    assert.equal(main.executionService, null);
  });

  it("routes a command during provider cleanup to the still-live execution service", async (t) => {
    const previous = runtime(t);
    const retiring = runtime(t);
    const hub = lumine.packages.serviceHub;
    publish("jupyter.execution", previous);
    const publications = { registrations: new CompositeDisposable() };
    edges.add(publications.registrations);
    let command;
    edges.add(
      hub.consume(
        "spec.before-execution",
        "1.0.0",
        () =>
          new Disposable(() => {
            command = lumine.commands.dispatch(notebook._containerElement, "jupyter-view:run-cell");
          }),
      ),
    );
    hub.provideForActivation("spec.before-execution", { "1.0.0": {} }, publications);
    hub.provideForActivation("jupyter.execution", { "1.0.0": retiring }, publications);

    assert.equal(main.executionService, retiring);
    publications.registrations.dispose();
    await command;

    assert.equal(previous.execute.mock.callCount(), 1);
    assert.equal(retiring.execute.mock.callCount(), 0);
  });

  it("renders through the previous live provider when the newest renderer retires", (t) => {
    const etch = require("@lumine-code/etch");
    const OutputView = require("../../lib/output-view");
    const renderer = (label) => ({
      normalizeOutput: (output) => output,
      renderDisplay: () => etch.dom("span", null, label),
    });
    const older = renderer("older");
    const olderEdge = publish("jupyter.output", older);
    const view = new OutputView({ outputs: [{ output_type: "stream", text: "fallback" }] });
    try {
      assert.equal(view.element.textContent, "older");
      const newerEdge = publish("jupyter.output", renderer("newer"));
      etch.updateSync(view);
      assert.equal(view.element.textContent, "newer");

      newerEdge.dispose();
      etch.updateSync(view);
      assert.equal(view.element.textContent, "older");

      const render = t.mock.method(older, "renderDisplay");
      const duplicate = publish("jupyter.output", older);
      duplicate.dispose();
      etch.updateSync(view);
      assert.equal(render.mock.callCount(), 0);
      assert.equal(view.element.textContent, "older");

      olderEdge.dispose();
      etch.updateSync(view);
      assert.equal(view.element.textContent, "fallback");
    } finally {
      view.destroy();
    }
  });

  for (const withSurvivor of [true, false]) {
    const expected = withSurvivor ? "surviving renderer" : "stored output";
    it(`renders ${expected} while an earlier cleanup withdraws the output provider`, async (t) => {
      const etch = require("@lumine-code/etch");
      const OutputView = require("../../lib/output-view");
      const outputRenderer = require("../../lib/output-renderer");
      const hub = lumine.packages.serviceHub;
      const survivor = {
        normalizeOutput: (output) => output,
        renderDisplay: () => etch.dom("span", null, "surviving renderer"),
      };
      if (withSurvivor) publish("jupyter.output", survivor);
      const output = Object.freeze({
        output_type: "stream",
        name: "stdout",
        text: "stored output",
      });
      const props = { outputs: [output] };
      const cleanupView = new OutputView(props);
      const automaticView = new OutputView(props);
      const retiring = {
        normalizeOutput: (value) => value,
        renderDisplay: t.mock.fn(() => etch.dom("span", null, "retiring renderer")),
      };
      const publications = { registrations: new CompositeDisposable() };
      let renderedDuringCleanup, selectedDuringCleanup;
      edges.add(
        hub.consume(
          "spec.before-notebook-output",
          "1.0.0",
          () =>
            new Disposable(() => {
              selectedDuringCleanup = outputRenderer.get();
              etch.updateSync(cleanupView);
              renderedDuringCleanup = cleanupView.element.textContent;
            }),
        ),
        publications.registrations,
      );
      try {
        hub.provideForActivation("spec.before-notebook-output", { "1.0.0": {} }, publications);
        hub.provideForActivation("jupyter.output", { "1.0.0": retiring }, publications);
        await new Promise((resolve) => lumine.views.updateDocument(resolve));
        assert.equal(cleanupView.element.textContent, "retiring renderer");
        assert.equal(automaticView.element.textContent, "retiring renderer");
        retiring.renderDisplay.mock.resetCalls();

        publications.registrations.dispose();
        await new Promise((resolve) => lumine.views.updateDocument(resolve));

        assert.equal(selectedDuringCleanup, withSurvivor ? survivor : null);
        assert.equal(renderedDuringCleanup, expected);
        assert.equal(automaticView.element.textContent, expected);
        assert.equal(retiring.renderDisplay.mock.callCount(), 0);
      } finally {
        cleanupView.destroy();
        automaticView.destroy();
      }
    });
  }

  it("does not revoke newer execution and rendering providers with stale disposables", (t) => {
    const previous = publish("jupyter.execution", runtime(t));
    const execution = runtime(t);
    publish("jupyter.execution", execution);
    previous.dispose();
    assert.equal(main.executionService, execution);
    const oldOutput = publish("jupyter.output", {});
    const output = {};
    publish("jupyter.output", output);
    oldOutput.dispose();
    assert.equal(require("../../lib/output-renderer").get(), output);
  });
});
