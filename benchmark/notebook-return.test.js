const { it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const cellCount = 5000;
const frame = () => new Promise(requestAnimationFrame);
const visibility = { contentVisibilityAuto: true, visibilityProperty: true, opacityProperty: true };
const median = (values) =>
  Number(values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)].toFixed(1));

function notebookData() {
  const cells = Array.from({ length: cellCount }, (_, index) => ({
    id: "cell-" + index,
    cell_type: "code",
    source: ("value = " + index + "\n").repeat(2 + (index % 9)),
    execution_count: null,
    metadata: {},
    outputs: [],
  }));
  return JSON.stringify({ cells, metadata: {}, nbformat: 4, nbformat_minor: 5 });
}

async function settle(view, inspect) {
  // IntersectionObserver can enqueue another mount after the first callback.
  let idleFrames = 0;
  while (idleFrames < 3) {
    await frame();
    inspect?.();
    idleFrames = view.pageScroller.active || view.cellViewport.frame.pending ? 0 : idleFrames + 1;
  }
}

it(
  "returns to the same visible code after resizing an inactive notebook",
  { timeout: 90000 },
  async (t) => {
    const workspace = lumine.workspace.getElement();
    const previous = workspace.style.cssText;
    const proto = customElements.get("lumine-text-editor").prototype;
    const synchronous = proto.updatedSynchronously;
    t.after(() => {
      workspace.style.cssText = previous;
      proto.setUpdatedSynchronously(synchronous);
    });
    proto.setUpdatedSynchronously(false);
    workspace.style.cssText = "position:fixed;left:0;top:0;width:990px;height:660px";
    globalThis.attachToDOM(workspace);

    lumine.config.set("theme.mode", "dark");
    lumine.config.set("theme.dark", ["one-night-ui", "one-night-syntax"]);
    lumine.packages.loadPackage("one-theme");
    await lumine.themes.activateThemes();
    t.after(() => lumine.themes.deactivateThemes());
    await lumine.packages.activatePackage("tabs");
    for (const name of ["language-json", "language-python", "language-text"])
      await (
        await lumine.packages.activatePackage(name)
      ).resourceLoadPromise;
    const root = path.resolve(__dirname, "..");
    const pack = await lumine.packages.activatePackage(root);
    assert.equal(await fs.realpath(pack.path), await fs.realpath(root));

    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "notebook-return-"));
    const file = path.join(directory, "notebook.ipynb");
    let notebook, other;
    try {
      await fs.writeFile(file, notebookData());
      other = await lumine.workspace.open();
      other.setText("Foreground\n".repeat(300));
      notebook = await lumine.workspace.open(file, { opener: "jupyter-view" });
      await notebook._sourceEditorSetupPromise;
      const pane = lumine.workspace.paneForItem(notebook);
      const view = notebook.view;
      const port = view.cellsContainer;
      await settle(view);
      assert.equal(view.props.cells.length, cellCount);

      const index = cellCount - 13;
      notebook.setActiveCell(index);
      view.scrollToCell(index);
      await settle(view);
      const cell = view.getCellView("cell-" + index);
      const offset = (target) =>
        target.element.getBoundingClientRect().top - port.getBoundingClientRect().top;
      port.scrollTop += offset(cell) - 135;
      const selection = [index - 1, index, index + 1];
      view.replaceSelection(selection);
      await settle(view);
      assert.ok(port.scrollTop > port.scrollHeight / 2);
      assert.ok(cell.editor);
      const top = port.scrollTop;
      const anchor = offset(cell);
      const jumpIndex = Math.floor(cellCount / 3);
      const jump = view.getCellView("cell-" + jumpIndex);
      const jumpTop = top + offset(jump) - 90;
      let maxScrollDriftPx = 0,
        blankFrameCount = 0;
      function inspectFrame() {
        const row = cell.editorElement.querySelector('.line[data-screen-row="0"]');
        const line = row?.getBoundingClientRect();
        const viewport = port.getBoundingClientRect();
        if (
          !row?.textContent.includes(String(index)) ||
          !row.checkVisibility(visibility) ||
          !line.width ||
          !line.height ||
          line.bottom <= viewport.top ||
          line.top >= viewport.bottom
        )
          blankFrameCount++;
        maxScrollDriftPx = Math.max(
          maxScrollDriftPx,
          Math.abs(top - port.scrollTop),
          Math.abs(anchor - offset(cell)),
        );
      }

      const samples = { sameWidth: [], resized: [] };
      for (const resize of [false, true, true, false, false, true]) {
        const previousWidth = port.clientWidth;
        pane.activateItem(other, { activatePane: true });
        await frame();
        await frame();
        assert.equal(port.checkVisibility({ visibilityProperty: true }), false);
        if (resize) workspace.style.width = workspace.style.width === "990px" ? "760px" : "990px";
        await frame();
        await frame();

        // Record each callback before reading geometry. The second sample also
        // includes browser work between the first two paint opportunities.
        const start = performance.now();
        pane.activateItem(notebook, { activatePane: true });
        const sync = performance.now() - start;
        await frame();
        const first = performance.now() - start;
        inspectFrame();
        await frame();
        const second = performance.now() - start;
        inspectFrame();
        await settle(view, inspectFrame);
        // Includes the three idle frames required by settle() after the
        // second paint opportunity, plus any remaining viewport mounts.
        const settled = performance.now() - start;
        assert.equal(port.clientWidth !== previousWidth, resize);
        assert.ok(pane.getActiveItem() === notebook);
        assert.equal(notebook.activeCellIndex, index);
        assert.deepEqual(view.getSelectedCells(), selection);
        for (const n of selection)
          assert.ok(view.getCellView("cell-" + n).element.classList.contains("selected"));
        assert.ok(view.element.contains(document.activeElement));
        samples[resize ? "resized" : "sameWidth"].push({ sync, first, second, settled });
      }
      assert.equal(blankFrameCount, 0);
      assert.ok(maxScrollDriftPx <= 1, "scroll drift in pixels: " + maxScrollDriftPx);

      // Skipping offscreen layout can make returns fast while leaving an
      // empty screen on a scrollbar jump. Check before the observer can mount
      // the cell's full editor. Either the preview or that editor must be ready.
      port.scrollTop = jumpTop;
      await frame();
      const content = jump.element.querySelector(
        '.cell-source-preview, .line[data-screen-row="0"]',
      );
      assert.ok(content?.checkVisibility(visibility));
      assert.ok(content.textContent.includes(String(jumpIndex)));
      assert.ok(Math.abs(offset(jump) - 90) <= 1);
      await settle(view);
      assert.ok(jump.editorElement?.isConnected);

      const metrics = { maxScrollDriftPx, blankFrameCount };
      for (const [name, values] of Object.entries(samples)) {
        metrics[name + "SyncMs"] = median(values.map((s) => s.sync));
        metrics[name + "FirstFrameMs"] = median(values.map((s) => s.first));
        metrics[name + "SecondFrameMs"] = median(values.map((s) => s.second));
        metrics[name + "SettledMs"] = median(values.map((s) => s.settled));
      }
      console.log(
        "LUMINE_PERF=" +
          JSON.stringify({
            scenario: "notebook-return",
            metrics,
            parameters: { cellCount, samplesPerCase: samples.resized.length },
            runs: samples,
          }),
      );
    } finally {
      for (const item of [notebook, other])
        if (item) await lumine.workspace.paneForItem(item)?.destroyItem(item, true);
      await lumine.fileWatchClient.settlePendingTeardown();
      await fs.rm(file, { force: true });
      await fs.rmdir(directory);
    }
  },
);
