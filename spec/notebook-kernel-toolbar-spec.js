const etch = require("@lumine-code/etch");
const { CompositeDisposable, Disposable, Emitter } = require("lumine");

describe("notebook kernel toolbar", () => {
  const signals = ["interrupt", "restart", "shutdown"];
  let view, notebook, edges;

  beforeEach(async () => {
    await lumine.packages.activatePackage("jupyter-view");
    const NotebookView = require("../lib/notebook-view");
    notebook = {};
    edges = new CompositeDisposable();
    view = new NotebookView({ cells: [], activeCellIndex: 0, editor: notebook });
  });

  afterEach(() => {
    view?.destroy();
    edges?.dispose();
    view = null;
    edges = null;
  });

  const button = (signal) => view.refs[`kernel-${signal}`];
  const disabled = () => signals.map((signal) => button(signal).disabled);
  const session = (id, generation) => ({ id, generation, isDestroyed: () => false });
  function publish(provider) {
    const edge = lumine.packages.serviceHub.provide("jupyter.kernel", "1.0.0", provider);
    edges.add(edge);
    return edge;
  }

  function makeProvider(initialSession = null, { cached = true } = {}) {
    const emitter = new Emitter();
    edges.add(emitter);
    let bound = initialSession;
    let connectionState = "ready";
    let canRestart = true;
    return {
      bind(next, options = {}) {
        bound = next;
        connectionState = options.connectionState ?? "ready";
        canRestart = options.canRestart ?? true;
        emitter.emit("change");
      },
      peekKernelState({ item }) {
        if (item !== notebook || !cached || !bound) return null;
        return { id: bound.id, connectionState, capabilities: { restart: canRestart } };
      },
      onDidChangeKernelState: (callback) => emitter.on("change", callback),
      getKernelForItem: jasmine.createSpy("getKernelForItem").and.callFake((item) => {
        if (item !== notebook) return null;
        cached = true;
        return bound;
      }),
      getActiveKernel: jasmine.createSpy("getActiveKernel").and.returnValue(session("other", 0)),
      signalKernelForItem: jasmine.createSpy("signalKernelForItem").and.resolveTo(true),
    };
  }

  it("calls the notebook's session for each button without dispatching a package command", () => {
    const bound = session("notebook", 2);
    const provider = makeProvider(bound);
    publish(provider);
    etch.updateSync(view);
    const dispatch = spyOn(lumine.commands, "dispatch");

    for (const signal of signals) {
      button(signal).click();
      expect(provider.signalKernelForItem).toHaveBeenCalledWith(notebook, {
        session: bound,
        generation: 2,
        signal,
      });
    }

    expect(provider.signalKernelForItem.calls.count()).toBe(3);
    expect(provider.getActiveKernel).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("passes the captured session across pane activation and uses its replacement on the next click", () => {
    const old = session("old", 4);
    const replacement = session("new", 0);
    const provider = makeProvider(old);
    publish(provider);
    etch.updateSync(view);
    spyOn(view, "activatePane").and.callFake(() => provider.bind(replacement));

    button("interrupt").click();
    button("interrupt").click();

    expect(provider.signalKernelForItem.calls.allArgs()).toEqual([
      [notebook, { session: old, generation: 4, signal: "interrupt" }],
      [notebook, { session: replacement, generation: 0, signal: "interrupt" }],
    ]);
  });

  it("discovers a shared session when the new notebook pane is absent from the cached state", () => {
    const provider = makeProvider(session("shared", 1), { cached: false });
    publish(provider);
    etch.updateSync(view);

    expect(provider.getKernelForItem).toHaveBeenCalledOnceWith(notebook);
    expect(disabled()).toEqual([false, false, false]);
  });

  it("updates button availability as providers and notebook bindings change", () => {
    expect(disabled()).toEqual([true, true, true]);
    const old = makeProvider(session("old", 0));
    const oldEdge = publish(old);
    etch.updateSync(view);
    expect(disabled()).toEqual([false, false, false]);

    const current = makeProvider();
    const edge = publish(current);
    oldEdge.dispose();
    etch.updateSync(view);
    expect(disabled()).toEqual([true, true, true]);

    const bound = session("new", 0);
    current.bind(bound, { connectionState: "recovering", canRestart: false });
    etch.updateSync(view);
    expect(disabled()).toEqual([true, true, false]);
    current.bind(bound);
    etch.updateSync(view);
    expect(disabled()).toEqual([false, false, false]);
    current.bind(bound, { connectionState: "dead" });
    etch.updateSync(view);
    expect(disabled()).toEqual([true, true, true]);
    current.bind(null);
    etch.updateSync(view);
    expect(disabled()).toEqual([true, true, true]);

    current.bind(bound);
    etch.updateSync(view);
    edge.dispose();
    // The disabled state may still be waiting for Etch to render.
    button("shutdown").click();
    expect(current.signalKernelForItem).not.toHaveBeenCalled();
    etch.updateSync(view);
    expect(disabled()).toEqual([true, true, true]);
  });

  it("resumes the older provider's toolbar updates when the newest provider retires", () => {
    const olderSession = session("older", 1);
    const older = makeProvider(olderSession);
    const olderEdge = publish(older);
    const newer = makeProvider(session("newer", 2));
    const newerEdge = publish(newer);
    etch.updateSync(view);

    older.bind(olderSession, { connectionState: "dead" });
    etch.updateSync(view);
    expect(disabled()).toEqual([false, false, false]);

    newerEdge.dispose();
    etch.updateSync(view);
    expect(disabled()).toEqual([true, true, true]);
    older.bind(olderSession);
    etch.updateSync(view);
    button("interrupt").click();
    expect(older.signalKernelForItem).toHaveBeenCalledOnceWith(notebook, {
      session: olderSession,
      generation: 1,
      signal: "interrupt",
    });
    expect(newer.signalKernelForItem).not.toHaveBeenCalled();

    olderEdge.dispose();
    etch.updateSync(view);
    expect(disabled()).toEqual([true, true, true]);
  });

  it("uses the live fallback during cleanup of an earlier publication in the retiring activation", () => {
    const olderSession = session("older", 1);
    const older = makeProvider();
    older.bind(olderSession, { canRestart: false });
    publish(older);
    const retiring = makeProvider(session("retiring", 2));
    const publications = { registrations: new CompositeDisposable() };
    const hub = lumine.packages.serviceHub;
    edges.add(
      hub.consume(
        "spec.before-notebook-kernel",
        "^1.0.0",
        () => new Disposable(() => button("interrupt").click()),
      ),
      publications.registrations,
    );
    hub.provideForActivation("spec.before-notebook-kernel", { "1.0.0": {} }, publications);
    hub.provideForActivation("jupyter.kernel", { "1.0.0": retiring }, publications);
    etch.updateSync(view);
    expect(disabled()).toEqual([false, false, false]);

    publications.registrations.dispose();
    expect(older.signalKernelForItem).toHaveBeenCalledOnceWith(notebook, {
      session: olderSession,
      generation: 1,
      signal: "interrupt",
    });
    expect(retiring.signalKernelForItem).not.toHaveBeenCalled();
    etch.updateSync(view);
    expect(disabled()).toEqual([false, true, false]);
  });

  it("keeps identical provider registrations distinct during toolbar dispatch", () => {
    const notebookKernel = require("../lib/notebook-kernel");
    const provider = makeProvider(session("shared", 1));
    const older = publish(provider);
    const previous = notebookKernel.getEdge();
    const newer = publish(provider);
    expect(notebookKernel.getEdge()).not.toBe(previous);
    etch.updateSync(view);
    spyOn(view, "activatePane").and.callFake(() => newer.dispose());

    button("interrupt").click();
    expect(provider.signalKernelForItem).not.toHaveBeenCalled();
    expect(notebookKernel.getEdge()).toBe(previous);
    button("interrupt").click();
    expect(provider.signalKernelForItem).toHaveBeenCalledTimes(1);

    older.dispose();
    expect(notebookKernel.getEdge()).toBeNull();
  });
});
