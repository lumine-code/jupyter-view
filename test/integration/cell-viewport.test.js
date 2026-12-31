const { describe, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const NotebookView = require("../../lib/notebook-view");
const NotebookDocument = require("../../lib/notebook-document");
const JupyterNotebookEditor = require("../../lib/jupyter-notebook-editor");

describe("large notebook cell viewport", () => {
  let view, item, stylesheet;

  const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
  const until = (fn) => globalThis.conditionPromise(fn, "notebook cell window", 10000);
  const cell = (i) => view.getCellView("cell-" + i);

  function attach(element) {
    stylesheet = lumine.themes.requireStylesheet(require.resolve("../../styles/main.css"));
    const host = document.createElement("div");
    host.className = "jupyter-view";
    host.style.cssText = "width:640px;height:340px;position:fixed;top:10px;left:10px";
    host.appendChild(element);
    globalThis.attachToDOM(host);
    view.cellsContainer.style.cssText =
      "position:relative;overflow:auto;flex:none;height:260px;width:600px";
  }

  function fixture({ count = 180, lines = 2, withOutput = true } = {}) {
    const cells = Array.from({ length: count }, (_, index) => ({
      id: "cell-" + index,
      type: "code",
      source: ("print(" + index + ")\n").repeat(lines),
      status: "idle",
      outputs: withOutput
        ? [{ output_type: "stream", name: "stdout", text: (index + "\n").repeat(lines) }]
        : [],
    }));
    view = new NotebookView({ cells, activeCellIndex: 0, editor: null });
    attach(view.element);
  }

  async function visit(index) {
    const target = cell(index);
    const port = view.cellsContainer;
    port.scrollTop +=
      target.element.getBoundingClientRect().top - port.getBoundingClientRect().top - 30;
    await until(() => !target.contentDeferred && target.editorElement?.isConnected);
    await frame();
    await frame();
  }

  afterEach(async () => {
    if (item) item.destroy();
    else await view?.destroy();
    stylesheet?.dispose();
    view = item = stylesheet = null;
  });

  it("keeps wheel input in a capped cell and passes movement through a cell that fits", async () => {
    lumine.config.set("core.smoothScrolling", false);
    lumine.config.set("jupyter-view.input.maxHeight", 100);
    lumine.config.set("jupyter-view.output.maxHeight", 100);
    fixture({ count: 100, lines: 32 });
    await visit(40);
    const notebook = view.cellsContainer;
    const target = cell(40);
    const input = target.editorContainer;
    const outputs = target.element.querySelector(".jupyter-outputs");
    const wheel = async (port, deltaY) => {
      port.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY }));
      await frame();
      await frame();
    };
    for (const port of [input, outputs]) {
      await until(
        () => port.scrollHeight > port.clientHeight && port.classList.contains("lumine-scrollport"),
      );
      assert.equal(getComputedStyle(port).overscrollBehaviorY, "contain");
      const top = notebook.scrollTop;
      port.scrollTop = port.scrollHeight;
      await wheel(port, 40);
      assert.equal(notebook.scrollTop, top);
      const end = port.scrollTop;
      await wheel(port, -40);
      assert.ok(port.scrollTop < end);
      port.scrollTop = 0;
      await wheel(port, -40);
      assert.equal(notebook.scrollTop, top);
    }

    // Content can shrink while a mounted output keeps its existing node.
    outputs.style.maxHeight = "none";
    await until(
      () =>
        outputs.scrollHeight === outputs.clientHeight &&
        getComputedStyle(outputs).overscrollBehaviorY === "auto",
    );
    const top = notebook.scrollTop;
    await wheel(outputs, 40);
    assert.ok(notebook.scrollTop > top);
  });

  it("keeps the original line boxes when short inputs and streams become live", async () => {
    fixture();
    await visit(2);
    const target = cell(105);
    assert.ok(target.contentDeferred);
    const height = () => target.element.getBoundingClientRect().height;
    const before = height();
    assert.ok(before > 0);
    await visit(105);
    assert.ok(Math.abs(height() - before) <= 1);
    assert.equal(target.element.querySelector(".cell-source-preview"), null);
    assert.equal(target.element.querySelector(".cell-output-preview"), null);
    assert.ok(target.editorElement.isConnected);
    assert.ok(target.outputView.element.isConnected);
  });

  it("reveals edits within both the capped input and the notebook", async () => {
    lumine.config.set("jupyter-view.input.maxHeight", 120);
    fixture({ count: 6, lines: 80, withOutput: false });
    const target = cell(0);
    const { editor, editorElement } = target;
    const page = view.cellsContainer;
    const input = target.editorContainer;
    await until(() => editor.getLineHeightInPixels() && input.scrollHeight > input.clientHeight);
    const visible = () => {
      const top =
        editorElement.getBoundingClientRect().top +
        editorElement.pixelPositionAfterBlocksForScreenRow(editor.getCursorScreenPosition().row, {
          viewport: true,
        });
      const bottom = top + editor.getLineHeightInPixels();
      return [page, input].every((port) => {
        const start = port.getBoundingClientRect().top;
        return (
          top >= start - 1 &&
          bottom <=
            start + port.clientHeight - lumine.scrollbars.getGeometry(port).scrollEndInset + 1
        );
      });
    };
    const before = page.scrollTop;
    for (const row of [45, 79, 1]) {
      editor.setCursorBufferPosition([row, 3], { mode: "nearest" });
      await globalThis.waitForFrames(visible);
      assert.equal(page.scrollTop, before);
      if (row === 79) assert.ok(input.scrollTop > 0);
    }
    page.scrollTop = page.scrollHeight;
    editor.setCursorBufferPosition([79, 8], { mode: "nearest" });
    await globalThis.waitForFrames(visible);
    const last = input.scrollTop;
    await editor.insertText("\nvalue");
    await globalThis.waitForFrames(() => visible() && input.scrollTop > last);
    assert.ok(editor.lineTextForBufferRow(80).includes("value"));
  });

  it("preserves deferred line boxes and the drag target across a resize and a run", async () => {
    fixture({ withOutput: false });
    await visit(2);
    const target = cell(105);
    assert.ok(target.contentDeferred);
    const row = target.element;
    const gutter = row.querySelector(".cell-gutter");
    const layout = () => {
      const source = row.querySelector(".cell-source-preview");
      const range = document.createRange();
      range.selectNodeContents(source);
      const lines = [...range.getClientRects()].filter((line) => line.width > 0);
      assert.equal(lines.length, 2);
      const box = row.getBoundingClientRect();
      return {
        height: box.height,
        gutter: gutter.getBoundingClientRect().width,
        lines: lines.map((line) => [line.left - box.left, line.top - box.top]),
      };
    };
    const before = layout();
    view.cellsContainer.style.width = "420px";
    assert.deepEqual(layout(), before);

    target.props.cell.status = "running";
    view.updateCells(["cell-105"], { sync: true });
    assert.equal(gutter.querySelector(".execution-count").textContent, "[*]");
    assert.ok(gutter.draggable);
    assert.deepEqual(layout(), before);

    target.props.cell.status = "idle";
    view.updateCells(["cell-105"], { sync: true });
    assert.ok(row.querySelector(".cell-gutter") === gutter);
    assert.ok(gutter.draggable);
    assert.equal(gutter.querySelector(".cell-number").textContent, "106");
    assert.deepEqual(layout(), before);
  });

  it("fills distant previews on the first frame of a thumb jump and retires them again", async () => {
    fixture({ count: 540, withOutput: false });
    await visit(2);
    const port = view.cellsContainer;
    const target = cell(461);
    const row = target.element;
    const input = () => row.querySelector(".cell-source-preview");
    const offset = () => row.getBoundingClientRect().top - port.getBoundingClientRect().top;
    assert.ok(target.contentDeferred);
    assert.equal(input().textContent, "");
    assert.equal(row.querySelector(".cell-gutter"), null);
    target.props.cell.source = "latest = 461\n".repeat(4);
    await view.updateCells([target.props.cell.id], { sync: true });
    const height = row.getBoundingClientRect().height;
    port.scrollTop += offset() - 30;
    await frame();
    const visible = row.querySelector('.cell-source-preview, .line[data-screen-row="0"]');
    assert.ok(visible?.checkVisibility({ contentVisibilityAuto: true, visibilityProperty: true }));
    assert.ok(visible.textContent.includes("latest = 461"));
    assert.ok(Math.abs(offset() - 30) <= 1);
    assert.ok(Math.abs(row.getBoundingClientRect().height - height) <= 1);
    assert.equal(row.querySelector(".cell-number").textContent, "462");
    assert.equal(row.querySelector(".cell-gutter").draggable, true);
    await until(() => target.editorElement?.isConnected);
    assert.equal(target.editor.getText(), target.props.cell.source);
    await visit(161);
    await until(() => target.contentDeferred);
    assert.equal(input().textContent, "");
    assert.equal(target.editor, null);
    assert.ok(Math.abs(row.getBoundingClientRect().height - height) <= 1);
    // Move the same keyed element back into the viewport without a scroll event.
    const cells = [...view.props.cells];
    cells.splice(161, 0, ...cells.splice(461, 1));
    await view.update({ cells });
    assert.equal(cell(461).element, row);
    assert.ok(row.textContent.includes("latest = 461"));
  });

  it("observes a bounded band and follows jumps, resizes and a return to a small notebook", async (t) => {
    const active = new Set();
    let peak = 0;
    const proto = IntersectionObserver.prototype;
    const { observe, unobserve, disconnect } = proto;
    t.mock.method(proto, "observe", function (element) {
      if (this.root?.classList.contains("jupyter-notebook-cells")) active.add(element);
      peak = Math.max(peak, active.size);
      return observe.call(this, element);
    });
    t.mock.method(proto, "unobserve", function (element) {
      if (this.root?.classList.contains("jupyter-notebook-cells")) active.delete(element);
      return unobserve.call(this, element);
    });
    t.mock.method(proto, "disconnect", function () {
      if (this.root?.classList.contains("jupyter-notebook-cells")) active.clear();
      return disconnect.call(this);
    });
    fixture({ count: 740, withOutput: false });
    const original = cell(2);
    for (const index of [2, 650, 400, 37, 180, 732, 2]) {
      await visit(index);
      assert.ok(active.has(cell(index).element), "the destination stays observed");
      assert.ok(active.size < 60, "observed " + active.size + " rows");
    }
    assert.ok(peak < 80, "observed " + peak + " rows during initial attachment or a jump");
    assert.ok(cell(2) === original, "preserved the keyed view");
    const port = view.cellsContainer;
    port.style.height = "1600px";
    await until(() => cell(16).editorElement?.isConnected);
    port.style.height = "260px";
    await until(() => cell(16).contentDeferred);
    await view.update({ cells: view.props.cells.slice(0, 120) });
    await visit(105);
    assert.ok(cell(105).editorElement?.isConnected);
    await view.destroy();
    view = null;
    assert.equal(active.size, 0);
  });

  it("ignores an old exit delivered after a fast reversal into a preview", async (t) => {
    const NativeObserver = window.IntersectionObserver;
    let deliver;
    t.mock.method(window, "IntersectionObserver", function (callback, options) {
      if (options?.root?.classList.contains("jupyter-notebook-cells")) deliver = callback;
      return new NativeObserver(callback, options);
    });
    fixture({ count: 620, withOutput: false });
    await visit(2);
    const port = view.cellsContainer;
    const row = cell(380).element;
    const obsolete = {
      target: row,
      isIntersecting: false,
      boundingClientRect: row.getBoundingClientRect(),
    };
    port.scrollTop += row.getBoundingClientRect().top - port.getBoundingClientRect().top - 20;
    port.dispatchEvent(new Event("scroll"));
    assert.ok(row.textContent.includes("print(380)"), "the thumb jump populated the preview");
    deliver([obsolete]);
    assert.ok(row.textContent.includes("print(380)"), "kept the preview visible");
    await until(() => cell(380).editorElement?.isConnected);
  });

  it("keeps the active editor, focus and line spacing across layout groups and threshold changes", async () => {
    fixture({ count: 511, withOutput: false });
    const port = view.cellsContainer;
    await visit(63);
    view.setActiveCellIndex(63);
    view.enterEditMode({ reveal: false });
    const before = cell(63);
    const editor = before.editor;
    const initial = editor.getText();
    editor.insertText("keep");
    const range = [
      [0, 0],
      [0, 4],
    ];
    editor.setSelectedBufferRange(range, { reversed: true, autoscroll: false });
    const focused = document.activeElement;
    assert.ok(before.editorElement.contains(focused), "entered edit mode");
    const check = () => {
      assert.ok(document.activeElement === focused, "kept the input focused");
      assert.ok(cell(63) === before && before.editor === editor, "preserved the active fragment");
      assert.deepEqual(editor.getSelectedBufferRange().serialize(), range);
      assert.ok(editor.getLastSelection().isReversed());
      assert.ok(port.children[view.props.activeCellIndex] === before.element, "flat DOM order");
      assert.ok(port.lastElementChild === view.refs.scrollTail, "the scroll reserve stays last");
    };
    const cells = [...view.props.cells];
    const gap = () =>
      port.children[64].getBoundingClientRect().top -
      port.children[63].getBoundingClientRect().bottom;
    const spacing = gap();
    const extra = Array.from({ length: 10 }, (_, index) => ({
      ...cells[100],
      id: "more-" + index,
    }));
    await view.update({ cells: [...cells, ...extra] });
    await frame();
    check();
    assert.ok(before.element.assignedSlot, "the large notebook isolates layout by group");
    assert.equal(gap(), spacing);
    const moved = [...cells, ...extra];
    moved.splice(64, 0, ...moved.splice(63, 1));
    const previousSlot = before.element.assignedSlot;
    await view.update({ cells: moved, activeCellIndex: 64 });
    await frame();
    check();
    assert.ok(before.element.assignedSlot !== previousSlot, "crossed a layout boundary");
    assert.equal(gap(), spacing);
    assert.ok(port.children[63].offsetTop < port.children[64].offsetTop);
    await view.update({ cells, activeCellIndex: 63 });
    await frame();
    check();
    assert.equal(gap(), spacing);
    editor.undo();
    assert.equal(editor.getText(), initial);
  });

  it("keeps backward Markdown selections and hit targets intact across a group boundary", async (t) => {
    const cells = Array.from({ length: 520 }, (_, i) => ({
      id: "cell-" + i,
      type: "markdown",
      source: "### Entry " + i + "\nContent of cell " + i,
      outputs: [],
    }));
    view = new NotebookView({ cells: cells.slice(0, 511), activeCellIndex: 0, editor: null });
    attach(view.element);
    const port = view.cellsContainer;
    const selection = document.getSelection();
    t.after(() => selection.removeAllRanges());
    const sample = async () => {
      const a = cell(63);
      const b = cell(64);
      port.scrollTop +=
        a.element.getBoundingClientRect().top - port.getBoundingClientRect().top - 12;
      await until(() => !a.contentDeferred && !b.contentDeferred);
      const first = a.element.querySelector(".markdown-rendered p").firstChild;
      const second = b.element.querySelector(".markdown-rendered p").firstChild;
      const box = second.parentElement.getBoundingClientRect();
      assert.ok(b.element.contains(document.elementFromPoint(box.left + 5, box.top + 5)));
      selection.setBaseAndExtent(second, second.length, first, 0);
      assert.ok(selection.anchorNode === second && selection.focusNode === first);
      const text = selection.toString();
      selection.removeAllRanges();
      assert.ok(text.includes(first.data) && text.includes(second.data));
      return text;
    };
    const original = await sample();
    await view.update({ cells });
    assert.equal(await sample(), original);
  });

  it("preserves gutter height, running prompts, outputs and cell order outside the viewport", async () => {
    fixture({ count: 512, withOutput: false });
    await visit(2);
    const target = cell(440);
    const row = target.element;
    const model = target.props.cell;
    view.cellsContainer.style.fontSize = "21px";
    lumine.config.set("jupyter-view.input.maxHeight", 2);
    await until(() => row.querySelector(".cell-source-preview").style.height === "2px");
    const height = row.getBoundingClientRect().height;
    target.setPreviewVisible(true);
    assert.ok(Math.abs(row.getBoundingClientRect().height - height) <= 1);
    target.setPreviewVisible(false);
    model.status = "running";
    view.updateCells([model.id], { sync: true });
    assert.equal(row.querySelector(".execution-count").textContent, "[*]");
    model.status = "idle";
    model.outputs = [{ output_type: "stream", name: "stdout", text: "latest output" }];
    view.updateCells([model.id], { sync: true });
    assert.ok(row.querySelector(".cell-output-preview").textContent.includes("latest output"));
    model.outputs = [];
    const cells = view.props.cells.slice(0, -1);
    cells.splice(180, 0, ...cells.splice(440, 1));
    await view.update({ cells });
    assert.equal(cell(440).element, row);
    assert.equal(row.querySelector(".cell-number").textContent, "181");
    assert.equal(row.querySelector(".cell-source-preview").textContent, model.source);
    assert.equal(target.editor, null);
  });

  it("keeps offscreen cells full width with the same fractional height as their previews", async () => {
    fixture({ count: 540, lines: 6, withOutput: false });
    await visit(2);
    const port = view.cellsContainer;
    port.style.setProperty("--editor-font-size", "14.5px");
    port.style.setProperty("--editor-line-height", "1.45");
    const target = cell(461);
    const row = target.element;
    const input = () => row.querySelector(".cell-source-preview");
    assert.ok(row.hasAttribute("data-deferred-preview"));
    let previous;
    for (const width of [620, 310, 540]) {
      port.style.width = width + "px";
      const { height, width: actual } = row.getBoundingClientRect();
      assert.ok(actual > width * 0.9, "preserve the cell's full hit area");
      if (previous != null) assert.equal(height, previous);
      previous = height;
      assert.equal(input().offsetWidth, 0, "an empty estimate only needs a height");
      target.setPreviewVisible(true);
      assert.ok(input().offsetWidth > 0);
      assert.ok(input().textContent.includes("print(461)"));
      assert.equal(row.getBoundingClientRect().height, height);
      target.setPreviewVisible(false);
      assert.equal(row.getBoundingClientRect().height, height);
    }
  });

  it("uses the input line height after editing a distant preview with a different gutter font", async () => {
    fixture({ count: 540, withOutput: false });
    await visit(2);
    const port = view.cellsContainer;
    const target = cell(461);
    const row = target.element;
    port.style.fontSize = "17px";
    port.style.lineHeight = "24px";
    port.style.setProperty("--editor-line-height", "1.45");
    let lines = 4;
    for (const size of ["14.5px", "1.12em", ""]) {
      port.style.setProperty("--editor-font-size", size);
      // Resolve the previous layout before the in-place source edit.
      assert.ok(row.getBoundingClientRect().height > 0);
      target.props.cell.source = "changed\n".repeat(lines++);
      await view.updateCells([target.props.cell.id], { sync: true });
      const before = row.getBoundingClientRect().height;
      target.setPreviewVisible(true);
      assert.equal(row.getBoundingClientRect().height, before, size || "inherited font");
      target.setPreviewVisible(false);
    }
    lumine.config.set("jupyter-view.input.maxHeight", 2);
    await until(() => row.querySelector(".cell-source-preview").style.height === "2px");
    const before = row.getBoundingClientRect().height;
    target.setPreviewVisible(true);
    assert.equal(row.getBoundingClientRect().height, before, "the gutter is taller than the input");
  });

  it("moves only the running gutter hatch while its cell is mounted in the active notebook", async () => {
    fixture({ withOutput: false });
    const target = cell(105);
    const row = target.element;
    const host = row.closest(".jupyter-view");
    host.style.setProperty("--text-color-warning", "#ed8f22");
    const motion = matchMedia("(prefers-reduced-motion: reduce)").matches
      ? "none"
      : "jupyter-gutter-hatch-march";
    const check = (expected) => {
      const gutter = row.querySelector(".cell-gutter");
      const hatch = getComputedStyle(gutter, "::before");
      assert.equal(row.querySelector(".execution-count").textContent, "[*]");
      assert.equal(getComputedStyle(row).animationName, "none");
      assert.notEqual(hatch.backgroundImage, "none");
      assert.equal(hatch.animationName, expected);
    };

    target.props.cell.status = "running";
    view.updateCells([target.props.cell.id], { sync: true });
    assert.ok(target.contentDeferred);
    check("none");
    await visit(105);
    check(motion);
    host.setAttribute("data-pane-layout-inactive", "");
    check("none");
    host.removeAttribute("data-pane-layout-inactive");
    check(motion);
    await visit(2);
    await until(() => target.contentDeferred);
    check("none");
  });

  it("releases offscreen fragments, controls and outputs and keeps the measured cell height", async () => {
    fixture();
    await visit(2);
    const target = cell(2);
    const first = target.editor;
    const run = target.refs.runButton;
    const output = target.outputView.element;
    const height = target.element.getBoundingClientRect().height;
    await visit(105);
    await until(() => target.contentDeferred);
    assert.ok(first.isDestroyed());
    assert.equal(target.editor, null);
    assert.equal(output.isConnected, false);
    assert.equal(run.isConnected, false);
    assert.ok(Math.abs(target.element.getBoundingClientRect().height - height) <= 1);
    assert.ok(
      target.element.querySelector(".cell-source-preview").textContent.includes("print(2)"),
    );
    assert.ok(target.element.querySelector(".cell-output-preview").textContent.includes("2"));
    assert.equal(target.element.dataset.scrollbar, "none");
    assert.ok(cell(0).editorElement.isConnected);
    for (const i of [25, 75, 125, 155, 2]) await visit(i);
    await until(
      () => view.cellViewport.outgoing.size === 0 && view.cellViewport.incoming.size === 0,
    );
    assert.ok(view.cellsContainer.querySelectorAll("lumine-text-editor").length < 25);
    assert.ok([...view.cellViews.values()].filter((c) => c.editor).length < 25);
    assert.notEqual(target.editor, first);
    assert.equal(target.editor.getText(), target.props.cell.source);
    assert.ok(target.outputView.element.textContent.includes("2"));
    assert.ok(target.refs.runButton.isConnected);
  });

  async function attachDocument(count = 180, lines = 1) {
    const doc = new NotebookDocument(null);
    await doc.initializeFromData({
      cells: Array.from({ length: count }, (_, i) => ({
        id: "cell-" + i,
        cell_type: "code",
        metadata: {},
        source: Array(lines)
          .fill("original " + i)
          .join("\n"),
        outputs: [],
        execution_count: null,
      })),
      metadata: {},
      nbformat: 4,
      nbformat_minor: 5,
    });
    item = new JupyterNotebookEditor(doc);
    view = item.view;
    attach(item.getElement());
    await item._sourceEditorSetupPromise;
    return doc;
  }

  for (const drag of [false, true]) {
    it(`starts a text ${drag ? "drag" : "click"} on the pressed preview before scrolling settles`, async () => {
      await attachDocument(540, 3);
      await visit(2);
      const port = view.cellsContainer;
      const target = cell(462);
      port.scrollTop +=
        target.element.getBoundingClientRect().top - port.getBoundingClientRect().top - 35;
      port.dispatchEvent(new Event("scroll"));
      assert.ok(target.contentDeferred && view.cellViewport.scrolling);
      const preview = target.element.querySelector(".cell-source-preview");
      const rect = preview.getBoundingClientRect();
      const press = {
        clientX: rect.left + parseFloat(getComputedStyle(preview).paddingLeft) + 20,
        clientY: rect.top + parseFloat(getComputedStyle(preview).paddingTop) + 6,
        bubbles: true,
        cancelable: true,
        button: 0,
        buttons: 1,
        detail: 1,
      };
      const top = port.scrollTop;
      preview.dispatchEvent(new MouseEvent("mousedown", press));
      const release = drag
        ? { ...press, clientX: press.clientX + 30, clientY: press.clientY + 22 }
        : press;
      if (drag) window.dispatchEvent(new MouseEvent("mousemove", release));
      window.dispatchEvent(new MouseEvent("mouseup", { ...release, buttons: 0 }));
      assert.equal(item.activeCellIndex, 462);
      assert.equal(view.getMode(), "edit");
      assert.ok(
        target.editorElement.contains(document.activeElement),
        "the editor owns this press",
      );
      const component = target.editorElement.getComponent();
      const start = component.screenPositionForMouseEvent(press);
      const end = component.screenPositionForMouseEvent(release);
      assert.equal(start.row, 0);
      assert.ok(start.column < 12, "pressed inside the first line");
      assert.equal(!start.isEqual(end), drag);
      const editor = target.editor;
      const selection = [start.toArray(), end.toArray()];
      assert.deepEqual(editor.getSelectedScreenRange().serialize(), selection);
      const original = editor.getText();
      const a = editor
        .getBuffer()
        .characterIndexForPosition(editor.bufferPositionForScreenPosition(start));
      const b = editor
        .getBuffer()
        .characterIndexForPosition(editor.bufferPositionForScreenPosition(end));
      await editor.insertText("z");
      assert.equal(editor.getText(), original.slice(0, a) + "z" + original.slice(b));
      editor.undo();
      assert.equal(editor.getText(), original);
      assert.deepEqual(editor.getSelectedScreenRange().serialize(), selection);
      await frame();
      assert.equal(port.scrollTop, top);
    });
  }

  it("keeps live cells and defers hover work between short wheel pulses", async (t) => {
    fixture({ withOutput: false });
    await visit(2);
    const viewport = view.cellViewport;
    await until(() => !viewport.incoming.size && !viewport.outgoing.size);
    const current = cell(2);
    const incoming = cell(110);
    const retire = t.mock.method(current, "defer", () => {});
    const mount = t.mock.method(incoming, "materialize", () => {});
    const scroller = view.pageScroller;
    let active = false;
    t.mock.getter(scroller, "active", () => active);
    let time = performance.now();
    t.mock.method(window.performance, "now", () => time);
    viewport.outgoing.set(current, current.element.offsetHeight);
    viewport.incoming.add(incoming);

    // Precision devices can finish each pulse before the next frame.
    // A stationary pointer then receives mouseover as the document moves.
    for (let i = 0; i < 4; i++) {
      view.handleScroll();
      viewport.flush();
      time += 20;
      view.handleCellHover({ target: incoming.element, isTrusted: true });
      viewport.flush();
    }
    active = true;
    time += 500;
    viewport.flush();
    assert.equal(retire.mock.callCount(), 0);
    assert.equal(mount.mock.callCount(), 0);
    assert.ok(viewport.frame.pending, "the viewport will resume when motion ends");
    active = false;
    viewport.flush();
    assert.equal(retire.mock.callCount(), 1);
    assert.equal(mount.mock.callCount(), 1);
    assert.equal(mount.mock.calls[0].arguments[0].fromViewport, true);
    view.handleCellHover({ target: incoming.element, isTrusted: true });
    assert.equal(mount.mock.callCount(), 2);
  });

  it("stops a viewport batch when a fragment callback closes or reattaches the view", async (t) => {
    fixture({ withOutput: false });
    await visit(2);
    const viewport = view.cellViewport;
    await until(() => !viewport.incoming.size && !viewport.outgoing.size);
    const second = cell(110);
    const later = cell(111);
    const mount = t.mock.method(later, "materialize", () => {});
    t.mock.method(window.performance, "now", () => 10000);
    t.mock.method(cell(2), "defer", () => viewport.detach());
    viewport.outgoing.set(cell(2), 80);
    viewport.flush();
    assert.equal(viewport.frame.pending, false);
    viewport.attach();
    t.mock.method(second, "materialize", () => {
      viewport.attach();
      viewport.incoming.add(later);
      viewport.schedule();
    });
    viewport.incoming.add(second);
    viewport.flush();
    assert.equal(mount.mock.callCount(), 0, "the previous batch cannot consume new work");
    viewport.flush();
    assert.equal(mount.mock.callCount(), 1);
  });

  it("suspends queued cells and ignores stale geometry behind a retained tab", async (t) => {
    await attachDocument();
    await visit(2);
    const root = item.getElement();
    const port = view.cellsContainer;
    const viewport = view.cellViewport;
    const current = cell(2);
    const distant = cell(150);
    const editor = current.editor;
    assert.ok(editor && distant.contentDeferred);
    const position = port.scrollTop;
    const mount = t.mock.method(distant, "materialize");
    const retire = t.mock.method(current, "defer");
    // Both decisions were made in a previous viewport. The same geometry
    // may return before the browser delivers a fresh intersection.
    viewport.incoming.add(distant);
    viewport.outgoing.set(current, current.element.offsetHeight);
    assert.ok(!viewport.scrolling);
    root.setAttribute("data-pane-layout-inactive", "");
    const height = t.mock.getter(port, "clientHeight");
    viewport.flush();
    assert.equal(height.mock.callCount(), 0);
    assert.equal(mount.mock.callCount(), 0);
    assert.equal(retire.mock.callCount(), 0);
    root.removeAttribute("data-pane-layout-inactive");
    await frame();
    await frame();
    assert.ok(current.editor === editor && current.editorElement.isConnected);
    assert.equal(mount.mock.callCount(), 0);
    assert.equal(port.scrollTop, position);
    await visit(150);
    assert.ok(distant.editorElement.isConnected);
  });

  it("shows a distant preview before paint after a hidden scroll without mounting it in the background", async (t) => {
    await attachDocument(540);
    await visit(2);
    const root = item.getElement();
    const port = view.cellsContainer;
    const distant = cell(452);
    const preview = () => distant.element.querySelector(".cell-source-preview");
    const top = Math.round(
      port.scrollTop +
        distant.element.getBoundingClientRect().top -
        port.getBoundingClientRect().top -
        24,
    );
    assert.ok(top > 0 && distant.contentDeferred);
    assert.equal(preview().textContent, "");
    root.setAttribute("data-pane-layout-inactive", "");
    const read = t.mock.method(port, "getBoundingClientRect");
    port.scrollTop = top;
    await frame();
    await frame();
    assert.equal(read.mock.callCount(), 0);
    assert.equal(preview().textContent, "");
    assert.ok(distant.contentDeferred);
    root.removeAttribute("data-pane-layout-inactive");
    // The visibility observer runs at the microtask checkpoint. The next
    // intersection is too late for the first paint of the restored tab.
    await Promise.resolve();
    assert.ok(preview()?.textContent.includes("original 452"));
    assert.ok(distant.contentDeferred);
    assert.equal(port.scrollTop, top);
    await until(() => distant.editorElement?.isConnected);
  });

  it("remembers a nested scroll delivered behind another tab before retiring a cell", async () => {
    lumine.config.set("jupyter-view.input.maxHeight", 100);
    await attachDocument(180, 32);
    await visit(2);
    const root = item.getElement();
    const current = cell(2);
    const input = current.editorContainer;
    await until(() => input.scrollHeight > input.clientHeight + 50);
    input.scrollTop = 41;
    root.setAttribute("data-pane-layout-inactive", "");
    await frame();
    await frame();
    root.removeAttribute("data-pane-layout-inactive");
    await Promise.resolve();
    assert.equal(current.scrollOffsets?.input?.top, 41);
    await visit(105);
    await until(() => current.contentDeferred);
    await visit(2);
    assert.equal(current.editorContainer.scrollTop, 41);
  });

  it("keeps a hidden notebook out of navigation layout and publishes on same-size return", async (t) => {
    await attachDocument();
    await visit(2);
    const root = item.getElement();
    const port = view.cellsContainer;
    const publish = t.mock.fn();
    const subscription = item.observeNavigationHeaders(publish);
    t.after(() => subscription.dispose());
    await until(() => publish.mock.callCount() > 0);
    const before = publish.mock.callCount();
    const read = t.mock.method(port, "getBoundingClientRect");
    item.emitter.emit("did-change-navigation");
    root.setAttribute("data-pane-layout-inactive", "");
    port.dispatchEvent(new Event("scroll"));
    await frame();
    await frame();
    assert.equal(read.mock.callCount(), 0);
    assert.equal(publish.mock.callCount(), before);
    root.removeAttribute("data-pane-layout-inactive");
    await until(() => publish.mock.callCount() > before);
    assert.ok(read.mock.callCount() > 0);
    assert.ok(publish.mock.calls.at(-1).arguments[1].instant);
  });

  it("retains a fragment requested by an extension without keeping its DOM mounted", async () => {
    await attachDocument();
    const target = cell(150);
    assert.ok(target.contentDeferred);
    const editor = item.getCellEditor(151);
    assert.equal(editor.getText(), "original 150");
    await until(() => target.contentDeferred);
    assert.equal(editor.isDestroyed(), false);
    assert.equal(editor.getElement().isConnected, false);
    await visit(150);
    assert.equal(target.editor, editor);
    assert.equal(editor.getElement().isConnected, true);
  });

  it("refreshes bounded previews after an external edit without mounting the fragment", async () => {
    fixture();
    const target = cell(150);
    const source = "x".repeat(2047) + "🔎" + "tail".repeat(9000);
    const model = target.props.cell;
    model.source = source;
    model.outputs[0].text = ["\x1b[32mmessage\x1b[0m", " body".repeat(500)];
    await view.updateCells([model.id], { sync: true });
    const preview = target.element.querySelector(".cell-source-preview").textContent;
    const stream = target.element.querySelector(".cell-output-preview").textContent;
    assert.equal(preview.length, 2048);
    assert.ok(preview.isWellFormed());
    assert.ok(stream.startsWith("message body"));
    assert.ok(stream.length <= 1024);
    assert.ok(target.contentDeferred);
    assert.equal(target.editor, null);
    model.source = "fresh text";
    model.outputs[0].text = "fresh output";
    await view.updateCells([model.id], { sync: true });
    await visit(150);
    assert.equal(target.editor.getText(), "fresh text");
    assert.equal(target.outputView.element.textContent, "fresh output");
  });

  it("keeps an edited cell's pending text, selection, cursor direction and undo history", async () => {
    const doc = await attachDocument();
    await visit(2);
    const target = cell(2);
    const editor = target.editor;
    editor.setCursorBufferPosition([0, 0], { autoscroll: false });
    editor.insertText("changed ");
    editor.setSelectedBufferRange(
      [
        [0, 1],
        [0, 6],
      ],
      { reversed: true, autoscroll: false },
    );
    const cursor = editor.getCursorBufferPosition().toArray();
    const text = editor.getText();
    await visit(100);
    await until(() => target.contentDeferred);
    assert.equal(target.editor, editor);
    assert.equal(editor.getElement().isConnected, false);
    await until(() => doc.cells[2].getSourceSnapshot().toString() === text);
    await visit(2);
    assert.equal(target.editor, editor);
    assert.equal(editor.getText(), text);
    assert.deepEqual(editor.getSelectedBufferRange().serialize(), [
      [0, 1],
      [0, 6],
    ]);
    assert.deepEqual(editor.getCursorBufferPosition().toArray(), cursor);
    editor.undo();
    assert.equal(editor.getText(), "original 2");
    editor.redo();
    assert.equal(editor.getText(), text);
  });

  it("avoids fragment construction for cells passed during a continuous wheel burst", async (t) => {
    fixture({ withOutput: false });
    await until(() => cell(2).editor && !view.cellViewport.incoming.size);
    const build = t.mock.method(lumine.workspace, "buildTextEditor");
    const port = view.cellsContainer;
    assert.equal(port.getAttribute("data-scroll-hover-scope"), "local");
    for (let i = 0; i < 18; i++) {
      port.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 180 }));
      await frame();
    }
    assert.ok(port.scrollTop > 0);
    assert.ok(build.mock.callCount() < 10);
    await until(() => !view.pageScroller.active && !view.cellViewport.incoming.size);
    const top = port.getBoundingClientRect().top;
    const row = [...view.cellViews.values()].find((c) => {
      const r = c.element.getBoundingClientRect();
      return r.top >= top && r.top < top + port.clientHeight;
    });
    assert.ok(row?.editorElement?.isConnected);
  });

  it("keeps the input and output scroll positions when a cell leaves and returns", async () => {
    lumine.config.set("jupyter-view.input.maxHeight", 100);
    lumine.config.set("jupyter-view.output.maxHeight", 100);
    fixture({ lines: 50 });
    await visit(2);
    const target = cell(2);
    const ports = () => [target.editorContainer, target.element.querySelector(".jupyter-outputs")];
    await until(() => ports().every((el) => el.scrollHeight > el.clientHeight));
    for (const el of ports()) el.scrollTop = 41;
    await until(
      () => target.scrollOffsets?.input?.top === 41 && target.scrollOffsets?.output?.top === 41,
    );
    await visit(105);
    await until(() => target.contentDeferred);
    await visit(2);
    await until(() => ports().every((el) => el.scrollTop === 41));
  });

  it("retains a cursor-only fragment and a live control, then releases the control on blur", async () => {
    fixture();
    await visit(2);
    const target = cell(2);
    const editor = target.editor;
    editor.setSelectedBufferRange(
      [
        [0, 1],
        [0, 3],
      ],
      { autoscroll: false },
    );
    const run = target.refs.runButton;
    run.parentElement.style.visibility = "visible";
    run.focus({ preventScroll: true });
    run.parentElement.style.removeProperty("visibility");
    await visit(60);
    assert.ok(run.isConnected);
    assert.ok(document.activeElement === run, "keyboard focus stayed on the action");
    assert.equal(getComputedStyle(run).visibility, "visible");
    run.blur();
    await until(() => target.contentDeferred);
    assert.equal(run.isConnected, false);
    await visit(2);
    assert.equal(target.editor, editor);
    assert.deepEqual(editor.getSelectedBufferRange().serialize(), [
      [0, 1],
      [0, 3],
    ]);
  });

  it("drops queued work on teardown and cannot resurrect a removed cell", async (t) => {
    fixture();
    await visit(2);
    const target = cell(120);
    const viewport = view.cellViewport;
    const mount = t.mock.method(target, "materialize");
    viewport.incoming.add(target);
    viewport.schedule();
    const observer = viewport.observer;
    const disconnect = t.mock.method(observer, "disconnect");
    await view.destroy();
    view = null;
    await frame();
    assert.equal(mount.mock.callCount(), 0);
    assert.equal(disconnect.mock.callCount(), 1);
    assert.equal(viewport.cells.size, 0);
    assert.equal(viewport.frame.pending, false);
    assert.equal(viewport.window, null);
  });

  it("does not evict focused controls or lose a requested cell when the list shrinks", async () => {
    fixture();
    await visit(2);
    const target = cell(2);
    const editor = target.editor;
    const run = target.refs.runButton;
    run.parentElement.style.visibility = "visible";
    run.focus({ preventScroll: true });
    assert.ok(document.activeElement === run, "focused the cell action");
    await visit(105);
    assert.equal(target.editor, editor);
    assert.ok(run.isConnected);
    run.blur();
    const cells = view.props.cells.slice(0, 8);
    await view.update({ cells });
    await until(() => view.cellViewport.cells.size === 0);
    assert.ok(cells.every((c) => view.getCellView(c.id).editor));
    assert.equal(view.cellViewport.incoming.size, 0);
    assert.equal(view.cellViewport.outgoing.size, 0);
  });
});
