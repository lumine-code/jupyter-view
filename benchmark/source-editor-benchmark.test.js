const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const CellModel = require("../lib/cells/cell-model");
const NotebookDocument = require("../lib/notebook-document");
const JupyterNotebookEditor = require("../lib/jupyter-notebook-editor");

function percentile(values, fraction) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))];
}

describe("source editor benchmark", () => {
  it("measures the 1000-cell / 50 MB interactive path", async (t) => {
    const document = new NotebookDocument(null);
    await document.initialize();
    const megabyte = "x".repeat(1024 * 1024);
    const largeOutputs = Array.from({ length: 50 }, () => ({
      output_type: "display_data",
      data: { "image/png": megabyte },
    }));
    document.cells = Array.from(
      { length: 1000 },
      (_, index) =>
        new CellModel({
          id: `cell-${index}`,
          type: "code",
          source: "x".repeat(1024),
          outputs: index === 0 ? largeOutputs : [],
          executionCount: null,
          metadata: {},
        }),
    );
    document._resubscribeCells();

    const editor = new JupyterNotebookEditor(document);
    t.after(() => editor.destroy());
    await editor._sourceEditorSetupPromise;
    const controller = editor.sourceController;
    const withOutputs = [];
    const withoutOutputs = [];
    const completed = [];
    let revision = 0;
    const edit = () => {
      document.updateCellSource(500, `${"x".repeat(1023)}${revision++ % 10}`, editor);
      controller.commitSnapshot("benchmark", editor);
    };
    const measure = async (outputs, target) => {
      document.getCell(0).outputs = outputs;
      const started = performance.now();
      edit();
      target?.push(performance.now() - started);
      await controller.flush(editor);
      if (target) completed.push(performance.now() - started);
    };
    for (let index = 0; index < 5; index++) {
      await measure(largeOutputs);
      await measure([]);
    }
    for (let index = 0; index < 30; index++) {
      if (index % 2 === 0) {
        await measure(largeOutputs, withOutputs);
        await measure([], withoutOutputs);
      } else {
        await measure([], withoutOutputs);
        await measure(largeOutputs, withOutputs);
      }
    }

    const burstStarted = performance.now();
    for (let index = 0; index < 5; index++) edit();
    const queued = controller.pendingWrites.length;
    await controller.flush(editor);
    const burstMs = performance.now() - burstStarted;
    assert.equal(controller.pendingWrites.length, 0);
    assert.equal(controller.lastCommittedHistoryStateId, document.currentHistoryStateId);

    let runtimeSnapshots = 0;
    const originalCommit = editor.sourceController.commitSnapshot.bind(editor.sourceController);
    editor.sourceController.commitSnapshot = (...args) => {
      runtimeSnapshots++;
      return originalCommit(...args);
    };
    for (let index = 0; index < 100; index++) {
      document.getCell(0).addOutput({
        output_type: "stream",
        name: "stdout",
        text: String(index),
      });
    }
    await controller.flush(editor);

    const withOutputsP95 = percentile(withOutputs, 0.95);
    const withoutOutputsP95 = percentile(withoutOutputs, 0.95);
    const result = {
      cells: 1000,
      logicalOutputMegabytes: 50,
      medianMs: Number(percentile(withOutputs, 0.5).toFixed(2)),
      p95Ms: Number(withOutputsP95.toFixed(2)),
      zeroOutputP95Ms: Number(withoutOutputsP95.toFixed(2)),
      outputDeltaMs: Number((withOutputsP95 - withoutOutputsP95).toFixed(2)),
      completedMedianMs: Number(percentile(completed, 0.5).toFixed(2)),
      completedP95Ms: Number(percentile(completed, 0.95).toFixed(2)),
      queued,
      fiveEditBurstMs: Number(burstMs.toFixed(2)),
      runtimeSourceSnapshots: runtimeSnapshots,
    };
    console.log("[jupyter-view benchmark]", JSON.stringify(result));
    assert.ok(runtimeSnapshots === 0);
  });
});
