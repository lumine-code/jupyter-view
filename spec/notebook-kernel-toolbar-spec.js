const etch = require("@lumine-code/etch");
const { CompositeDisposable, Emitter } = require("lumine");

describe("notebook kernel toolbar", () => {
  const signals = ["interrupt", "restart", "shutdown"];
  let main, view, notebook, edges;

  beforeEach(async () => {
    main = (await lumine.packages.activatePackage("jupyter-view")).mainModule;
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
    edges.add(main.consumeJupyterKernel(provider));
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
    edges.add(main.consumeJupyterKernel(provider));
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
    edges.add(main.consumeJupyterKernel(provider));
    etch.updateSync(view);

    expect(provider.getKernelForItem).toHaveBeenCalledOnceWith(notebook);
    expect(disabled()).toEqual([false, false, false]);
  });

  it("updates button availability as providers and notebook bindings change", () => {
    expect(disabled()).toEqual([true, true, true]);
    const old = makeProvider(session("old", 0));
    const oldEdge = main.consumeJupyterKernel(old);
    edges.add(oldEdge);
    etch.updateSync(view);
    expect(disabled()).toEqual([false, false, false]);

    const current = makeProvider();
    const edge = main.consumeJupyterKernel(current);
    edges.add(edge);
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
});
