const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("notebook kernel output accumulation budgets", () => {
  let cells, budget, check, accounting;
  const output = (text) => ({ output_type: "stream", name: "stdout", text });
  beforeEach((t) => {
    cells = [];
    budget = require("../../lib/output/output-budget");
    check = budget.assertOutput;
    accounting = new budget.OutputBudget(() => cells);
    t.mock.method(lumine.notifications, "addError", () => {});
  });
  afterEach(() => {
    for (const cell of cells) cell.destroy();
  });
  function cell() {
    const value = new (require("../../lib/cells/cell-model"))({
      id: String(cells.length),
      source: "",
      outputs: [],
    });
    cells.push(value);
    value.outputBudget = accounting;
    accounting.add(value);
    return value;
  }

  it("rejects before joining or clearing prior complete output and persists the incomplete state", (t) => {
    t.mock.method(budget, "assertOutput", (item, incoming) =>
      check(item, incoming, { perOutput: 160, perDocument: 500 }),
    );
    const first = cell();
    first.addOutput(output("complete result"));
    first.scheduleClearOutputs();
    const text = ["x".repeat(200), "y".repeat(200)];
    text.join = t.mock.fn(() => {
      throw new Error("Must check before joining");
    });
    assert.equal(first.addOutput(output(text)), false);
    assert.equal(first.outputs[0].text, "complete result");
    assert.equal(first.hasPendingClear(), false);
    assert.ok(first.outputIncomplete.includes("accumulation budget"));
    assert.equal(text.join.mock.callCount(), 0);
    assert.equal(first.addOutput(output("later output")), false);
    assert.equal(lumine.notifications.addError.mock.callCount(), 1);
    const saved = first.toJSON();
    const restored = new (require("../../lib/cells/cell-model"))({
      source: "",
      outputs: saved.outputs,
      metadata: saved.metadata,
    });
    cells.push(restored);
    assert.equal(restored.outputIncomplete, first.outputIncomplete);
    first.clearOutputs();
    assert.equal(first.addOutput(output("recovered")), true);
    assert.equal(first.outputIncomplete, null);
  });

  it("bounds the aggregate across different cells and outputs", (t) => {
    const unit = budget.measure(output("x".repeat(40)));
    t.mock.method(budget, "assertOutput", (item, incoming) =>
      check(item, incoming, { perOutput: unit * 2, perDocument: unit * 2 + 5 }),
    );
    const first = cell(),
      second = cell(),
      third = cell();
    assert.equal(first.addOutput(output("x".repeat(40))), true);
    assert.equal(second.addOutput(output("y".repeat(40))), true);
    assert.equal(third.addOutput(output("z".repeat(40))), false);
    assert.equal(first.outputs[0].text, "x".repeat(40));
    assert.equal(second.outputs[0].text, "y".repeat(40));
    assert.deepEqual(third.outputs, []);
    assert.ok(third.outputIncomplete);
  });

  it("accounts for stream merges and clears without revisiting earlier rich data", () => {
    let visits = 0;
    const rich = {
      output_type: "display_data",
      data: {
        get "text/plain"() {
          visits++;
          return "earlier";
        },
      },
    };
    const first = cell(),
      second = cell();
    const firstCost = budget.measure(rich);
    visits = 0;
    assert.equal(first.addOutput(rich), true);
    assert.equal(second.addOutput(output("abc")), true);
    assert.equal(second.addOutput(output("\rXY")), true);
    assert.equal(visits, 1);
    assert.deepEqual(accounting.retained(), {
      units: firstCost + budget.measure(output("XYc")),
      count: 2,
    });

    second.applyClearOutput(true);
    assert.equal(second.addOutput(output("new")), true);
    assert.deepEqual(accounting.retained(), {
      units: firstCost + budget.measure(output("new")),
      count: 2,
    });
    first.clearOutputs();
    assert.deepEqual(accounting.retained(), { units: budget.measure(output("new")), count: 1 });
    assert.equal(visits, 1);
  });
});
