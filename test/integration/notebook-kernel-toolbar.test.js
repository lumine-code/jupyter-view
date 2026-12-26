const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const etch = require("@lumine-code/etch");
const { CompositeDisposable, Disposable, Emitter } = require("lumine");

describe("notebook kernel toolbar", () => {
  const signals = ["interrupt", "restart", "shutdown"];
  let view, notebook, edges;

  beforeEach(async () => {
    await lumine.packages.activatePackage("jupyter-view");
    const NotebookView = require("../../lib/notebook-view");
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

  function makeProvider(t, initialSession = null, { cached = true } = {}) {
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
      getKernelForItem: t.mock.fn((item) => {
        if (item !== notebook) return null;
        cached = true;
        return bound;
      }),
      getActiveKernel: t.mock.fn(
        (
          (value) => () =>
            value
        )(session("other", 0)),
      ),
      signalKernelForItem: t.mock.fn(async () => true),
    };
  }

  it("calls the notebook's session for each button without dispatching a package command", (t) => {
    const bound = session("notebook", 2);
    const provider = makeProvider(t, bound);
    publish(provider);
    etch.updateSync(view);
    const dispatch = t.mock.method(lumine.commands, "dispatch", () => {});

    for (const signal of signals) {
      button(signal).click();
      assert.ok(
        ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
          provider.signalKernelForItem.mock.calls,
          [
            notebook,
            {
              session: bound,
              generation: 2,
              signal,
            },
          ],
        ),
      );
    }

    assert.equal(provider.signalKernelForItem.mock.callCount(), 3);
    assert.equal(provider.getActiveKernel.mock.callCount(), 0);
    assert.equal(dispatch.mock.callCount(), 0);
  });

  it("passes the captured session across pane activation and uses its replacement on the next click", (t) => {
    const old = session("old", 4);
    const replacement = session("new", 0);
    const provider = makeProvider(t, old);
    publish(provider);
    etch.updateSync(view);
    t.mock.method(view, "activatePane", () => provider.bind(replacement));

    button("interrupt").click();
    button("interrupt").click();

    assert.deepEqual(
      provider.signalKernelForItem.mock.calls.map((call) => call.arguments),
      [
        [notebook, { session: old, generation: 4, signal: "interrupt" }],
        [notebook, { session: replacement, generation: 0, signal: "interrupt" }],
      ],
    );
  });

  it("discovers a shared session when the new notebook pane is absent from the cached state", (t) => {
    const provider = makeProvider(t, session("shared", 1), { cached: false });
    publish(provider);
    etch.updateSync(view);

    assert.deepEqual(
      provider.getKernelForItem.mock.calls.map((call) => call.arguments),
      [[notebook]],
    );
    assert.deepEqual(disabled(), [false, false, false]);
  });

  it("updates button availability as providers and notebook bindings change", (t) => {
    assert.deepEqual(disabled(), [true, true, true]);
    const old = makeProvider(t, session("old", 0));
    const oldEdge = publish(old);
    etch.updateSync(view);
    assert.deepEqual(disabled(), [false, false, false]);

    const current = makeProvider(t);
    const edge = publish(current);
    oldEdge.dispose();
    etch.updateSync(view);
    assert.deepEqual(disabled(), [true, true, true]);

    const bound = session("new", 0);
    current.bind(bound, { connectionState: "recovering", canRestart: false });
    etch.updateSync(view);
    assert.deepEqual(disabled(), [true, true, false]);
    current.bind(bound);
    etch.updateSync(view);
    assert.deepEqual(disabled(), [false, false, false]);
    current.bind(bound, { connectionState: "dead" });
    etch.updateSync(view);
    assert.deepEqual(disabled(), [true, true, true]);
    current.bind(null);
    etch.updateSync(view);
    assert.deepEqual(disabled(), [true, true, true]);

    current.bind(bound);
    etch.updateSync(view);
    edge.dispose();
    // The disabled state may still be waiting for Etch to render.
    button("shutdown").click();
    assert.equal(current.signalKernelForItem.mock.callCount(), 0);
    etch.updateSync(view);
    assert.deepEqual(disabled(), [true, true, true]);
  });

  it("resumes the older provider's toolbar updates when the newest provider retires", (t) => {
    const olderSession = session("older", 1);
    const older = makeProvider(t, olderSession);
    const olderEdge = publish(older);
    const newer = makeProvider(t, session("newer", 2));
    const newerEdge = publish(newer);
    etch.updateSync(view);

    older.bind(olderSession, { connectionState: "dead" });
    etch.updateSync(view);
    assert.deepEqual(disabled(), [false, false, false]);

    newerEdge.dispose();
    etch.updateSync(view);
    assert.deepEqual(disabled(), [true, true, true]);
    older.bind(olderSession);
    etch.updateSync(view);
    button("interrupt").click();
    assert.deepEqual(
      older.signalKernelForItem.mock.calls.map((call) => call.arguments),
      [
        [
          notebook,
          {
            session: olderSession,
            generation: 1,
            signal: "interrupt",
          },
        ],
      ],
    );
    assert.equal(newer.signalKernelForItem.mock.callCount(), 0);

    olderEdge.dispose();
    etch.updateSync(view);
    assert.deepEqual(disabled(), [true, true, true]);
  });

  it("uses the live fallback during cleanup of an earlier publication in the retiring activation", (t) => {
    const olderSession = session("older", 1);
    const older = makeProvider(t);
    older.bind(olderSession, { canRestart: false });
    publish(older);
    const retiring = makeProvider(t, session("retiring", 2));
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
    assert.deepEqual(disabled(), [false, false, false]);

    publications.registrations.dispose();
    assert.deepEqual(
      older.signalKernelForItem.mock.calls.map((call) => call.arguments),
      [
        [
          notebook,
          {
            session: olderSession,
            generation: 1,
            signal: "interrupt",
          },
        ],
      ],
    );
    assert.equal(retiring.signalKernelForItem.mock.callCount(), 0);
    etch.updateSync(view);
    assert.deepEqual(disabled(), [false, true, false]);
  });

  it("keeps identical provider registrations distinct during toolbar dispatch", (t) => {
    const notebookKernel = require("../../lib/notebook-kernel");
    const provider = makeProvider(t, session("shared", 1));
    const older = publish(provider);
    const previous = notebookKernel.getEdge();
    const newer = publish(provider);
    assert.notEqual(notebookKernel.getEdge(), previous);
    etch.updateSync(view);
    t.mock.method(view, "activatePane", () => newer.dispose());

    button("interrupt").click();
    assert.equal(provider.signalKernelForItem.mock.callCount(), 0);
    assert.equal(notebookKernel.getEdge(), previous);
    button("interrupt").click();
    assert.equal(provider.signalKernelForItem.mock.callCount(), 1);

    older.dispose();
    assert.equal(notebookKernel.getEdge(), null);
  });
});
