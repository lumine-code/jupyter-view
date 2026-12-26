const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { Emitter } = require("lumine");

describe("executed notebook definition provenance", () => {
  let navigation, document_, editor, kernel, events, documentEvents;
  const frame = () => ({
    filename: "<ipython-input-31-abcd>",
    line: 1,
    source: "@identity\ndef fn():\n    return 1",
    generation: 1,
  });

  function capture(index = 0, count = 31) {
    const cell = document_.cells[index];
    const target = { id: cell.id, source: cell.source, row: cell.source.split("\n").length - 1 };
    navigation.beginExecution(document_, target, kernel);
    navigation.recordCount(document_, target, count);
    return target;
  }

  beforeEach((t) => {
    navigation = require("../../lib/traceback-navigation");
    events = new Emitter();
    documentEvents = new Emitter();
    document_ = {
      cells: [
        { id: "definition", source: "@identity\ndef fn():\n    return 1" },
        { id: "caller", source: "fn()" },
      ],
      onDidDestroy: (callback) => documentEvents.on("destroy", callback),
    };
    editor = {
      document: document_,
      revealCellById: t.mock.fn(
        (
          (value) => () =>
            value
        )(Promise.resolve()),
      ),
    };
    kernel = {
      generation: 1,
      executionState: "idle",
      destroyed: false,
      onDidChangeExecutionState: (callback) => events.on("state", callback),
    };
    capture();
  });
  afterEach(() => {
    documentEvents.emit("destroy");
    documentEvents.dispose();
    events.dispose();
  });

  it("exposes an adapter link to the stable cell id after cell reordering", async () => {
    const JupyterAdapterService = require("../../lib/jupyter-adapter");
    editor.constructor = { name: "JupyterNotebookEditor" };
    const adapter = new JupyterAdapterService().getAdapterForItem(editor);
    document_.cells.reverse();
    await adapter.resolveSourceFrame(frame(), kernel).open();
    const [cellId, range, guard] = editor.revealCellById.mock.calls.at(-1).arguments;
    assert.equal(cellId, "definition");
    assert.deepEqual(range, [
      [0, 0],
      [0, 0],
    ]);
    assert.equal(guard(), true);
  });

  it("accepts explicit modern filename counts and never treats them as cell indices", () => {
    const query = { ...frame(), filename: "/tmp/ipykernel_77/abc.py", executionCount: 31 };
    assert.ok(navigation.resolveSourceFrame(editor, kernel, query));
    assert.equal(
      navigation.resolveSourceFrame(editor, kernel, { ...query, executionCount: 1 }),
      null,
    );
  });

  it("resolves through a surviving split of the same notebook document", async (t) => {
    editor._destroyed = true;
    const split = {
      document: document_,
      revealCellById: t.mock.fn(
        (
          (value) => () =>
            value
        )(Promise.resolve()),
      ),
    };
    await navigation.resolveSourceFrame(split, kernel, frame()).open();
    assert.equal(split.revealCellById.mock.calls.at(-1).arguments[0], "definition");
    assert.equal(editor.revealCellById.mock.callCount(), 0);
  });

  it("does not mistake another notebook's or another kernel's history for this definition", () => {
    const other = {
      document: { cells: [{ id: "other", source: "@identity\ndef fn():\n    return 1" }] },
    };
    const target = { id: "other", source: other.document.cells[0].source, row: 2 };
    navigation.beginExecution(other.document, target, kernel);
    navigation.recordCount(other.document, target, 32);
    assert.equal(navigation.resolveSourceFrame(other, kernel, frame()), null);
    assert.equal(
      navigation.resolveSourceFrame(editor, { generation: kernel.generation }, frame()),
      null,
    );
    assert.ok(navigation.resolveSourceFrame(editor, kernel, frame()));
  });

  it("declines changed or deleted source cells and different runtime source", () => {
    assert.equal(
      navigation.resolveSourceFrame(editor, kernel, { ...frame(), source: "@other" }),
      null,
    );
    document_.cells[0].source = "changed()";
    assert.equal(navigation.resolveSourceFrame(editor, kernel, frame()), null);
    document_.cells.shift();
    assert.equal(navigation.resolveSourceFrame(editor, kernel, frame()), null);
  });

  it("does not infer provenance from a restored execution count", () => {
    const restored = {
      document: { cells: [{ id: "restored", source: "@identity", executionCount: 31 }] },
    };
    assert.equal(navigation.resolveSourceFrame(restored, kernel, frame()), null);
  });

  it("guards session destruction and generation changes before navigation", async (t) => {
    const link = navigation.resolveSourceFrame(editor, kernel, frame());
    kernel.destroyed = true;
    t.mock.method(lumine.notifications, "addWarning", () => {});
    await link.open();
    assert.equal(editor.revealCellById.mock.callCount(), 0);
    capture();
    kernel.generation++;
    assert.equal(navigation.resolveSourceFrame(editor, kernel, frame()), null);
  });

  it("checks generation again while the notebook cell is being revealed", async () => {
    const link = navigation.resolveSourceFrame(editor, kernel, frame());
    await link.open();
    const guard = editor.revealCellById.mock.calls.at(-1).arguments[2];
    kernel.generation++;
    assert.equal(guard(), false);
  });

  it("declines an expired origin at lookup and during a deferred cell reveal", async (t) => {
    let originCurrent = false;
    let finishReveal;
    const focused = t.mock.fn();
    const query = { ...frame(), isCurrent: () => originCurrent };
    assert.equal(navigation.resolveSourceFrame(editor, kernel, query), null);
    originCurrent = true;
    editor.revealCellById.mock.mockImplementation(
      (_cellId, _range, guard) =>
        new Promise((resolve) => {
          finishReveal = () => {
            if (guard()) focused();
            resolve();
          };
        }),
    );
    const pending = navigation.resolveSourceFrame(editor, kernel, query).open();
    originCurrent = false;
    finishReveal();
    await pending;
    assert.equal(focused.mock.callCount(), 0);
  });

  it("invalidates restart provenance without needing a new execution count", () => {
    for (const state of ["restarting", "autorestarting"]) {
      capture();
      assert.ok(navigation.resolveSourceFrame(editor, kernel, frame()));
      events.emit("state", state);
      events.emit("state", "idle");
      assert.equal(navigation.resolveSourceFrame(editor, kernel, frame()), null);
    }
  });

  it("releases its generation observer when its document closes", () => {
    assert.equal(events.handlersByEventName.state.length, 1);
    documentEvents.emit("destroy");
    assert.equal(events.handlersByEventName.state, undefined);
    assert.equal(navigation.resolveSourceFrame(editor, kernel, frame()), null);
  });
});
