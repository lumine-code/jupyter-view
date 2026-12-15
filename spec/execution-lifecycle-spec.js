const { CompositeDisposable, Disposable } = require("lumine");

describe("notebook execution requests and provider lifecycle", () => {
  let main, notebook, active, edges;

  beforeEach(async () => {
    const pack = await lumine.packages.activatePackage("jupyter-view");
    main = pack.mainModule;
    const NotebookDocument = require("../lib/notebook-document");
    const NotebookEditor = require("../lib/jupyter-notebook-editor");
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
    spyOn(main, "getActiveNotebook").and.returnValue(active);
  });

  afterEach(() => {
    edges.dispose();
    notebook.destroy();
    active.destroy();
  });

  const runtime = () => ({
    execute: jasmine
      .createSpy("execute")
      .and.resolveTo({ accepted: true, done: Promise.resolve({ status: "ok" }) }),
  });
  const publish = (name, service) => {
    const edge = lumine.packages.serviceHub.provide(name, "1.0.0", service);
    edges.add(edge);
    return edge;
  };
  const event = () => ({ target: notebook._containerElement });

  it("focuses and submits only the next cell in the invoked notebook and stops at the end", async () => {
    const execution = runtime();
    publish("jupyter.execution", execution);
    const command = "jupyter-view:move-down-and-run-cell";
    const second = notebook.document.insertCell(1, "code");
    notebook.document.updateCellSource(1, "next()");
    await globalThis.conditionPromise(() => notebook.getCellEditorById(second.id));
    notebook.setActiveCell(0);
    expect(lumine.commands.canDispatch(notebook._containerElement, command)).toBeTrue();
    await lumine.commands.dispatch(notebook._containerElement, command);
    expect(notebook.activeCellIndex).toBe(1);
    const [request] = execution.execute.calls.first().args;
    expect(request.item).toBe(notebook);
    expect(request.targets.map((target) => target.id)).toEqual([second.id]);
    expect(request.targets[0].source).toBe("next()");
    expect(request.moveDown).toBeFalse();
    expect(request.scope).toBe("active");
    expect(lumine.commands.canDispatch(notebook._containerElement, command)).toBeFalse();
    await main.executeNotebook("next", false, event());
    expect(execution.execute).toHaveBeenCalledTimes(1);
    expect(notebook.document.getCellCount()).toBe(2);
    expect(active.activeCellIndex).toBe(0);
  });

  it("checks the next cell's grammar before moving", async () => {
    const execution = runtime();
    publish("jupyter.execution", execution);
    const second = notebook.document.insertCell(1, "code");
    await globalThis.conditionPromise(() => notebook.getCellEditorById(second.id));
    notebook.setActiveCell(0);
    notebook.setCellLanguage(1, lumine.grammars.nullGrammar.scopeName);
    expect(main.canExecuteNotebook("next", event())).toBeFalse();
    await main.executeNotebook("next", false, event());
    expect(execution.execute).not.toHaveBeenCalled();
    expect(notebook.activeCellIndex).toBe(0);
  });

  it("stops on an empty neighbour without starting code from a later cell", async () => {
    const execution = runtime();
    publish("jupyter.execution", execution);
    const empty = notebook.document.insertCell(1, "code");
    notebook.document.insertCell(2, "code");
    notebook.document.updateCellSource(2, "later()");
    await globalThis.conditionPromise(() => notebook.getCellEditorById(empty.id));
    notebook.setActiveCell(0);
    await main.executeNotebook("next", false, event());
    expect(notebook.activeCellIndex).toBe(1);
    const { targets } = execution.execute.calls.first().args[0];
    expect(targets.map((target) => target.id)).toEqual([empty.id]);
    expect(targets[0].executable).toBeFalse();
  });

  it("hands off the dispatched notebook and active cell while another notebook is active", async () => {
    const second = notebook.document.insertCell(1, "code");
    notebook.document.updateCellSource(1, "other()");
    const execution = runtime();
    const receipt = { accepted: true, done: Promise.resolve({ status: "ok" }) };
    let finish;
    execution.execute.and.returnValue(new Promise((resolve) => (finish = resolve)));
    publish("jupyter.execution", execution);

    const pending = main.executeNotebook("active", false, event());
    notebook.setActiveCell(1);

    const request = execution.execute.calls.mostRecent().args[0];
    expect(request.item).toBe(notebook);
    expect(request.owner).toBe(notebook.document);
    expect(request.targets.map((target) => target.source)).toEqual(["original()"]);
    expect(request.targets[0].id).not.toBe(second.id);
    finish(receipt);
    await expectAsync(pending).toBeResolvedTo(receipt);
  });

  it("leaves a None cell inert and executes when its grammar returns", async () => {
    const execution = runtime();
    publish("jupyter.execution", execution);
    const warning = spyOn(lumine.notifications, "addWarning");
    notebook.setCellLanguage(0, lumine.grammars.nullGrammar.scopeName);
    await main.executeNotebook("active", false, event());
    expect(execution.execute).not.toHaveBeenCalled();
    expect(warning).not.toHaveBeenCalled();
    expect(lumine.commands.canDispatch(notebook._containerElement, "jupyter-view:run-cell")).toBe(
      false,
    );
    notebook.setCellLanguage(0, "python");
    await main.executeNotebook("active", false, event());
    expect(execution.execute).toHaveBeenCalled();
  });

  it("reports a missing execution provider immediately and uses a later provider on the next run", async () => {
    const warning = spyOn(lumine.notifications, "addWarning");
    expect(lumine.commands.canDispatch(notebook._containerElement, "jupyter-view:run-cell")).toBe(
      true,
    );
    const unavailable = main.executeNotebook("active", false, event());
    expect(warning).toHaveBeenCalledTimes(1);
    const [message, options] = warning.calls.argsFor(0);
    expect(message).toBe("Running notebook cells needs the jupyter-repl package");
    expect(options?.description).toContain("Install it to run cells.");

    const execution = runtime();
    publish("jupyter.execution", execution);
    await unavailable;
    expect(execution.execute).not.toHaveBeenCalled();
    await main.executeNotebook("active", false, event());
    expect(execution.execute).toHaveBeenCalledTimes(1);
  });

  it("does not execute targets if the document changes during target collection", async () => {
    const execution = runtime();
    publish("jupyter.execution", execution);
    const Adapter = require("../lib/notebook-execution-adapter");
    const getRunTargets = Adapter.prototype.getRunTargets;
    spyOn(Adapter.prototype, "getRunTargets").and.callFake(function (scope) {
      const targets = getRunTargets.call(this, scope);
      notebook.document.updateCellSource(0, "changed()");
      return targets;
    });

    await main.executeNotebook("all", false, event());
    expect(execution.execute).not.toHaveBeenCalled();
  });

  it("propagates a rejection from the execution provider", async () => {
    const failure = new Error("Execution failed");
    const execution = runtime();
    execution.execute.and.rejectWith(failure);
    publish("jupyter.execution", execution);

    await expectAsync(main.executeNotebook("active", false, event())).toBeRejectedWith(failure);
  });

  it("uses the previous execution provider for new commands after withdrawing its replacement", async () => {
    const previous = runtime();
    const previousEdge = publish("jupyter.execution", previous);
    const newer = runtime();
    const result = Promise.withResolvers();
    newer.execute.and.returnValue(result.promise);
    const newerEdge = publish("jupyter.execution", newer);
    const pending = main.executeNotebook("active", false, event());

    newerEdge.dispose();
    await main.executeNotebook("active", false, event());
    expect(newer.execute).toHaveBeenCalledTimes(1);
    expect(previous.execute).toHaveBeenCalledTimes(1);

    const receipt = { accepted: true, done: Promise.resolve({ status: "ok" }) };
    result.resolve(receipt);
    await expectAsync(pending).toBeResolvedTo(receipt);

    const duplicate = publish("jupyter.execution", previous);
    previousEdge.dispose();
    expect(main.executionService).toBe(previous);
    duplicate.dispose();
    expect(main.executionService).toBeNull();
  });

  it("routes a command during provider cleanup to the still-live execution service", async () => {
    const previous = runtime();
    const retiring = runtime();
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

    expect(main.executionService).toBe(retiring);
    publications.registrations.dispose();
    await command;

    expect(previous.execute).toHaveBeenCalledTimes(1);
    expect(retiring.execute).not.toHaveBeenCalled();
  });

  it("renders through the previous live provider when the newest renderer retires", () => {
    const etch = require("@lumine-code/etch");
    const OutputView = require("../lib/output-view");
    const renderer = (label) => ({
      normalizeOutput: (output) => output,
      renderDisplay: () => etch.dom("span", null, label),
    });
    const older = renderer("older");
    const olderEdge = publish("jupyter.output", older);
    const view = new OutputView({ outputs: [{ output_type: "stream", text: "fallback" }] });
    try {
      expect(view.element.textContent).toBe("older");
      const newerEdge = publish("jupyter.output", renderer("newer"));
      etch.updateSync(view);
      expect(view.element.textContent).toBe("newer");

      newerEdge.dispose();
      etch.updateSync(view);
      expect(view.element.textContent).toBe("older");

      const render = spyOn(older, "renderDisplay").and.callThrough();
      const duplicate = publish("jupyter.output", older);
      duplicate.dispose();
      etch.updateSync(view);
      expect(render).not.toHaveBeenCalled();
      expect(view.element.textContent).toBe("older");

      olderEdge.dispose();
      etch.updateSync(view);
      expect(view.element.textContent).toBe("fallback");
    } finally {
      view.destroy();
    }
  });

  for (const withSurvivor of [true, false]) {
    const expected = withSurvivor ? "surviving renderer" : "stored output";
    it(`renders ${expected} while an earlier cleanup withdraws the output provider`, async () => {
      const etch = require("@lumine-code/etch");
      const OutputView = require("../lib/output-view");
      const outputRenderer = require("../lib/output-renderer");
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
        renderDisplay: jasmine
          .createSpy("retiring renderer")
          .and.callFake(() => etch.dom("span", null, "retiring renderer")),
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
        expect(cleanupView.element.textContent).toBe("retiring renderer");
        expect(automaticView.element.textContent).toBe("retiring renderer");
        retiring.renderDisplay.calls.reset();

        publications.registrations.dispose();
        await new Promise((resolve) => lumine.views.updateDocument(resolve));

        expect(selectedDuringCleanup).toBe(withSurvivor ? survivor : null);
        expect(renderedDuringCleanup).toBe(expected);
        expect(automaticView.element.textContent).toBe(expected);
        expect(retiring.renderDisplay).not.toHaveBeenCalled();
      } finally {
        cleanupView.destroy();
        automaticView.destroy();
      }
    });
  }

  it("does not revoke newer execution and rendering providers with stale disposables", () => {
    const previous = publish("jupyter.execution", runtime());
    const execution = runtime();
    publish("jupyter.execution", execution);
    previous.dispose();
    expect(main.executionService).toBe(execution);
    const oldOutput = publish("jupyter.output", {});
    const output = {};
    publish("jupyter.output", output);
    oldOutput.dispose();
    expect(require("../lib/output-renderer").get()).toBe(output);
  });
});
