const { it } = require("node:test");
const assert = require("node:assert/strict");
const NotebookDocument = require("../lib/notebook-document");
const JupyterNotebookEditor = require("../lib/jupyter-notebook-editor");

const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
const percentile = (values, fraction) =>
  values.toSorted((a, b) => a - b)[Math.ceil(values.length * fraction) - 1];

for (const withOutput of [false, true]) {
  it(
    "measures notebook wheel frames " + (withOutput ? "with output" : "without output"),
    { timeout: 60000 },
    async () => {
      const stylesheet = lumine.themes.requireStylesheet(require.resolve("../styles/main.css"));
      const prototype = customElements.get("lumine-text-editor").prototype;
      const previous = prototype.updatedSynchronously;
      prototype.setUpdatedSynchronously(false);
      const doc = new NotebookDocument(null);
      await doc.initializeFromData({
        cells: Array.from({ length: 350 }, (_, i) => ({
          id: "cell-" + i,
          cell_type: "code",
          metadata: {},
          source: "x = " + i + "\nprint(x)",
          execution_count: i,
          outputs: withOutput ? [{ output_type: "stream", name: "stdout", text: i + "\n" }] : [],
        })),
        metadata: {},
        nbformat: 4,
        nbformat_minor: 5,
      });
      const editor = new JupyterNotebookEditor(doc);
      try {
        const element = editor.getElement();
        element.style.cssText =
          "position:fixed;top:10px;left:10px;width:840px;height:480px;overflow:hidden";
        globalThis.attachToDOM(element);
        await editor._sourceEditorSetupPromise;
        const view = editor.view;
        const port = view.cellsContainer;
        const idle = async () => {
          await frame();
          await frame();
          await globalThis.conditionPromise(
            () => !view.pageScroller.active && !view.cellViewport.frame.pending,
            "idle viewport",
            10000,
          );
          await frame();
          await frame();
        };
        await idle();
        for (const step of [144, 480, 480]) {
          port.scrollTop = 0;
          await idle();
          const intervals = [];
          let last = await frame();
          for (let i = 0; i < 54; i++) {
            port.dispatchEvent(
              new WheelEvent("wheel", {
                bubbles: true,
                cancelable: true,
                deltaY: (i < 36 ? 1 : -1) * step,
              }),
            );
            const now = await frame();
            intervals.push(now - last);
            last = now;
          }
          await view.pageScroller.finished;
          assert.ok(port.scrollTop > 0);
          const bounds = port.getBoundingClientRect();
          const first = Array.from(port.querySelectorAll(".jupyter-cell")).find(
            (row) => row.getBoundingClientRect().bottom >= bounds.top,
          );
          const top = first.getBoundingClientRect().top;
          const initial = port.scrollTop;
          await idle();
          const drift = first.getBoundingClientRect().top - top;
          const mounted = port.querySelectorAll("lumine-text-editor").length;
          const editors = [...view.cellViews.values()].filter((cell) => cell.editor).length;
          assert.ok(mounted > 1 && mounted < 50);
          assert.ok(editors < 50);
          console.log(
            "NOTEBOOK_SCROLL=" +
              JSON.stringify({
                withOutput,
                step,
                frames: intervals.length,
                mounted,
                editors,
                drift,
                correction: port.scrollTop - initial,
                p95: percentile(intervals, 0.95),
                p99: percentile(intervals, 0.99),
                over20ms: intervals.filter((ms) => ms > 20).length,
              }),
          );
        }
      } finally {
        editor.destroy();
        stylesheet.dispose();
        prototype.setUpdatedSynchronously(previous);
      }
    },
  );
}
