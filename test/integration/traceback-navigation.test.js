const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const navigation = require("../../lib/traceback-navigation");

describe("notebook traceback provenance", () => {
  let document_;
  let editor;
  let kernel;
  beforeEach((t) => {
    document_ = {
      cells: [
        { id: "first-id", source: "def f():\n    return 1 / 0" },
        { id: "second-id", source: "f()" },
      ],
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
    kernel = {};
  });

  function execute(index, count) {
    const cell = document_.cells[index];
    const target = { id: cell.id, source: cell.source, row: cell.source.split("\n").length - 1 };
    navigation.beginExecution(document_, target, kernel);
    navigation.recordCount(document_, target, count);
    return target;
  }

  it("links a preceding function frame to its stable cell id after reordering", async () => {
    execute(0, 17);
    const target = execute(1, 18);
    const output = { output_type: "error" };
    navigation.recordOutput(document_, target, output);
    document_.cells.reverse();
    const options = navigation.optionsForOutput(editor, output);
    assert.equal(options.kernel, kernel);
    await options.resolveTracebackFrame({ executionCount: 17, line: 2 }).open();
    const [cellId, range, guard] = editor.revealCellById.mock.calls.at(-1).arguments;
    assert.equal(cellId, "first-id");
    assert.deepEqual(range, [
      [1, 0],
      [1, 0],
    ]);
    assert.equal(typeof guard, "function");
    assert.equal(guard(), true);
  });

  it("never treats an execution count as the current notebook cell index", () => {
    const target = execute(1, 31);
    const output = { output_type: "error" };
    navigation.recordOutput(document_, target, output);
    const resolve = navigation.optionsForOutput(editor, output).resolveTracebackFrame;
    assert.equal(resolve({ executionCount: 1, line: 1 }), null);
    assert.ok(resolve({ executionCount: 31, line: 1 }));
  });

  it("refuses links when the cell source changed or the cell was deleted", () => {
    const target = execute(0, 9);
    const output = { output_type: "error" };
    navigation.recordOutput(document_, target, output);
    const resolve = navigation.optionsForOutput(editor, output).resolveTracebackFrame;
    document_.cells[0].source = "changed()";
    assert.equal(resolve({ executionCount: 9, line: 1 }), null);
    document_.cells.shift();
    assert.equal(resolve({ executionCount: 9, line: 1 }), null);
  });

  it("does not invent provenance for restored notebook outputs", () => {
    const output = { output_type: "error", traceback: ["Cell In[17], line 1"] };
    document_.cells[0].executionCount = 17;
    assert.deepEqual(navigation.optionsForOutput(editor, output), { outputScope: document_ });
  });

  it("retains earlier frames when execute_input and execute_result report the same count", () => {
    execute(0, 3);
    const target = execute(1, 4);
    navigation.recordCount(document_, target, 4);
    const output = { output_type: "error" };
    navigation.recordOutput(document_, target, output);
    assert.ok(
      navigation
        .optionsForOutput(editor, output)
        .resolveTracebackFrame({ executionCount: 3, line: 2 }),
    );
  });

  it("invalidates retained output links when the public session generation changes", async (t) => {
    kernel.generation = 1;
    const target = execute(0, 8);
    const output = { output_type: "error" };
    navigation.recordOutput(document_, target, output);
    const resolve = navigation.optionsForOutput(editor, output).resolveTracebackFrame;
    const link = resolve({ executionCount: 8, line: 1 });
    assert.ok(link);
    kernel.generation++;
    assert.equal(resolve({ executionCount: 8, line: 1 }), null);
    t.mock.method(lumine.notifications, "addWarning", () => {});
    await link.open();
    assert.equal(editor.revealCellById.mock.callCount(), 0);
  });

  it("maps a selected cell body and preserves a SyntaxError column range", async () => {
    document_.cells[0].source = "before\n    x = y\nafter";
    const target = { id: "first-id", source: "x = y", row: 1 };
    navigation.beginExecution(document_, target, kernel);
    navigation.recordCount(document_, target, 5);
    const output = { output_type: "error" };
    navigation.recordOutput(document_, target, output);
    await navigation
      .optionsForOutput(editor, output)
      .resolveTracebackFrame({
        executionCount: 5,
        line: 1,
        column: 4,
        endColumn: 5,
        sourceLine: "x = y",
      })
      .open();
    const [cellId, range, guard] = editor.revealCellById.mock.calls.at(-1).arguments;
    assert.equal(cellId, "first-id");
    assert.deepEqual(range, [
      [1, 8],
      [1, 9],
    ]);
    assert.equal(typeof guard, "function");
  });
});
