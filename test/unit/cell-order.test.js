const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { planCellMove, planCellDeletion } = require("../../lib/cells/cell-order");

describe("bulk cell order", () => {
  it("matches removing and reinserting every subset at every boundary of a small notebook", () => {
    const cells = Object.freeze(Array.from({ length: 7 }, (_, id) => ({ id })));
    for (let mask = 1; mask < 1 << cells.length; mask++) {
      const selected = cells.filter((cell) => mask & (1 << cell.id));
      const descending = Object.freeze(selected.map((cell) => cell.id).reverse());
      const kept = cells.slice();
      for (const index of descending) kept.splice(index, 1);
      const deletion = planCellDeletion(cells, descending);
      assert.deepEqual(deletion.indices, descending);
      assert.deepEqual(deletion.cells, kept.length ? kept : [cells[0]]);
      for (const cell of cells) assert.equal(deletion.positions[cell.id], kept.indexOf(cell));

      for (let boundary = 0; boundary <= cells.length; boundary++) {
        const target = kept.filter((cell) => cell.id < boundary).length;
        const expected = kept.slice();
        expected.splice(target, 0, ...selected);
        const move = planCellMove(cells, descending, boundary);
        assert.equal(move.targetIndex, target);
        assert.deepEqual(
          move.indices,
          selected.map((cell) => cell.id),
        );
        for (const [index, cell] of expected.entries()) {
          assert.equal(move.cells[index], cell);
          assert.equal(move.positions[cell.id], index);
        }
      }
    }
  });

  it("rejects a stale, duplicate or invalid index without changing the order", () => {
    const cells = Object.freeze(["a", "b", "c"]);
    for (const indices of [[], [0, 0], [1, -1], [1, 3], [0.5], [NaN], ["0"]]) {
      assert.equal(planCellMove(cells, indices, 1), null);
      assert.equal(planCellDeletion(cells, indices), null);
    }
    for (const boundary of [-1, 1.5, 4, NaN, undefined]) {
      assert.equal(planCellMove(cells, [0], boundary), null);
    }
  });

  it("moves a block larger than the engine's argument limit", () => {
    const cells = Array.from({ length: 150001 }, (_, id) => id);
    const move = planCellMove(cells, cells.slice(1), 0);
    assert.equal(move.cells.length, cells.length);
    assert.equal(move.cells.at(-1), 0);
    for (let i = 1; i < cells.length; i++) {
      assert.equal(move.cells[i - 1], i);
      assert.equal(move.positions[i], i - 1);
    }
  });
});
