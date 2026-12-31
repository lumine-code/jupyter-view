const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const NotebookDocument = require("../../lib/notebook-document");
const JupyterNotebookEditor = require("../../lib/jupyter-notebook-editor");
const { cellDragTypeForDocument, readCellDrag } = require("../../lib/cells/cell-drag");

class TestDataTransfer {
  constructor() {
    this.data = new Map();
    this.files = [];
    this.items = [];
    this.dropEffect = "none";
    this.effectAllowed = "all";
    this.mode = "readwrite";
  }

  get types() {
    return [...this.data.keys()];
  }

  setData(type, value) {
    if (this.mode === "readwrite") this.data.set(type, value);
  }

  getData(type) {
    return this.mode === "protected" ? "" : this.data.get(type) || "";
  }
}

function dragEvent(type, target, dataTransfer, { y = 75, relatedTarget = null } = {}) {
  const event = new CustomEvent(type, { bubbles: true, cancelable: true });
  Object.defineProperties(event, {
    dataTransfer: { value: dataTransfer },
    clientX: { value: 50 },
    clientY: { value: y },
    relatedTarget: { value: relatedTarget },
  });
  target.dispatchEvent(event);
  return event;
}

function notebookData(ids) {
  return {
    nbformat: 4,
    nbformat_minor: 5,
    metadata: {
      kernelspec: { name: "python3", display_name: "Python 3", language: "python" },
      language_info: { name: "python" },
    },
    cells: ids.map((id) => ({
      cell_type: "code",
      id,
      metadata: {},
      source: [`# ${id}`],
      execution_count: null,
      outputs: [],
    })),
  };
}

describe("notebook cell drag and drop", () => {
  let workspaceElement;
  let notebooks;
  let documentDragOver;

  beforeEach((t) => {
    workspaceElement = lumine.workspace.getElement();
    globalThis.attachToDOM(workspaceElement);
    notebooks = [];
    documentDragOver = t.mock.fn((event) => (event.dataTransfer.dropEffect = "none"));
    document.addEventListener("dragover", documentDragOver);
  });

  afterEach(() => {
    document.removeEventListener("dragover", documentDragOver);
    for (const { document: document_, editor } of notebooks) {
      if (!editor._destroyed) editor.destroy();
      if (document_.refCount <= 0) document_.destroy();
    }
  });

  async function buildNotebook(ids) {
    const document_ = new NotebookDocument(null);
    await document_.initializeFromData(notebookData(ids));
    const editor = new JupyterNotebookEditor(document_);
    await editor._sourceEditorSetupPromise;
    workspaceElement.appendChild(editor._containerElement);
    const notebook = { document: document_, editor };
    notebooks.push(notebook);
    return notebook;
  }

  async function splitNotebook(source) {
    const editor = new JupyterNotebookEditor(source.document);
    notebooks.push({ document: source.document, editor });
    await editor._sourceEditorSetupPromise;
    workspaceElement.appendChild(editor._containerElement);
    return editor;
  }

  function cellElement(editor, cellId) {
    return editor.view.cellViews.get(cellId).element;
  }

  function startDrag(notebook, cellId) {
    const dataTransfer = new TestDataTransfer();
    const gutter = cellElement(notebook.editor, cellId).querySelector(".cell-gutter");
    dragEvent("dragstart", gutter, dataTransfer);
    return dataTransfer;
  }

  function dropBelow(t, notebook, cellId, dataTransfer) {
    const target = cellElement(notebook.editor, cellId);
    t.mock.method(
      target,
      "getBoundingClientRect",
      globalThis.mockResult.value({
        left: 0,
        top: 0,
        right: 100,
        bottom: 100,
        width: 100,
        height: 100,
      }),
    );
    dataTransfer.mode = "protected";
    const dragOver = dragEvent("dragover", target, dataTransfer);
    dataTransfer.mode = "readonly";
    const drop = dragEvent("drop", target, dataTransfer);
    return { dragOver, drop };
  }

  it("leaves cell classes untouched on a captured blur with no drag", async (t) => {
    const { editor } = await buildNotebook(["a", "null", "c"]);
    const observer = new MutationObserver(() => {});
    t.after(() => observer.disconnect());
    observer.observe(editor.view.cellsContainer, {
      subtree: true,
      attributes: true,
      attributeFilter: ["class"],
    });
    const input = document.createElement("input");
    globalThis.attachToDOM(input);
    input.dispatchEvent(new FocusEvent("blur"));
    assert.equal(observer.takeRecords().length, 0);
  });

  it("keeps the active drag through a control blur within the same window", async () => {
    const notebook = await buildNotebook(["a", "b"]);
    const { view } = notebook.editor;
    startDrag(notebook, "a");
    const input = document.createElement("input");
    globalThis.attachToDOM(input);
    input.dispatchEvent(new FocusEvent("blur", { relatedTarget: view.element }));
    assert.deepEqual([...view.draggingCellIds], ["a"]);
    assert.ok(cellElement(notebook.editor, "a").classList.contains("dragging"));
    window.dispatchEvent(new FocusEvent("blur"));
    assert.equal(view.draggingCellIds.size, 0);
  });

  it("retires an ordinary selection press if the window loses the mouse release", async () => {
    const { editor } = await buildNotebook(["a"]);
    const { view } = editor;
    view.element.dispatchEvent(new MouseEvent("mousedown", { button: 0, buttons: 1 }));
    assert.equal(view._mouseButtonDown, true);
    window.dispatchEvent(new FocusEvent("blur"));
    assert.equal(view._mouseButtonDown, false);
  });

  it("keeps a held selection through a secondary release and captures the final mouseup", async () => {
    const { editor } = await buildNotebook(["a"]);
    const { view } = editor;
    view.element.dispatchEvent(new MouseEvent("mousedown", { button: 0, buttons: 1 }));
    view.element.dispatchEvent(new MouseEvent("mouseup", { button: 2, buttons: 1, bubbles: true }));
    assert.equal(view._mouseButtonDown, true);
    const outside = document.createElement("button");
    globalThis.attachToDOM(outside);
    outside.addEventListener("mouseup", (event) => event.stopPropagation(), { once: true });
    outside.dispatchEvent(new MouseEvent("mouseup", { button: 0, buttons: 0, bubbles: true }));
    assert.equal(view._mouseButtonDown, false);
  });

  it("releases a lost selection press on movement without buttons", async () => {
    const { editor } = await buildNotebook(["a"]);
    const { view } = editor;
    view.element.dispatchEvent(new MouseEvent("mousedown", { button: 0, buttons: 1 }));
    window.dispatchEvent(new MouseEvent("mousemove", { buttons: 1 }));
    assert.ok(view._mouseButtonDown);
    window.dispatchEvent(new MouseEvent("mousemove", { buttons: 0 }));
    assert.equal(view._mouseButtonDown, false);
  });

  it("ends a selection press on a tab change without a window blur", async (t) => {
    const { editor } = await buildNotebook(["a", "b"]);
    const { view } = editor;
    const pane = lumine.workspace.getActivePane();
    const other = lumine.workspace.buildTextEditor();
    t.after(() => other.destroy());
    pane.activateItem(editor, { activatePane: true });
    view.element.dispatchEvent(new MouseEvent("mousedown", { button: 0, buttons: 1 }));
    assert.ok(view._mouseButtonDown);
    pane.activateItem(other);
    assert.equal(view._mouseButtonDown, false);
    pane.activateItem(editor);
    document.dispatchEvent(new MouseEvent("mouseup", { buttons: 0, bubbles: true }));
    assert.ok(!view._mouseButtonDown);
  });

  it("listens for releases only in the notebook holding a press", async (t) => {
    const first = await buildNotebook(["a"]);
    const second = await splitNotebook(first);
    const left = first.editor.view;
    const right = second.view;
    const read = t.mock.fn(() => 0);
    const release = () => {
      const event = new MouseEvent("mouseup", { bubbles: true });
      Object.defineProperty(event, "buttons", { get: read });
      document.dispatchEvent(event);
    };
    release();
    const baseline = read.mock.callCount();
    left.element.dispatchEvent(new MouseEvent("mousedown", { button: 0, buttons: 1 }));
    release();
    assert.ok(!left._mouseButtonDown && !right._mouseButtonDown);
    assert.equal(read.mock.callCount(), baseline * 2 + 1);
    release();
    assert.equal(read.mock.callCount(), baseline * 3 + 1);
  });

  it("cleans up only the dragged cells and indicator when the window loses focus", async (t) => {
    const notebook = await buildNotebook(["a", "b", "c", "d"]);
    const { view } = notebook.editor;
    view.replaceSelection([0, 2]);
    const transfer = startDrag(notebook, "a");
    const source = cellElement(notebook.editor, "a");
    // Native HTML dragging takes the pointer away from the source element.
    for (const type of ["pointercancel", "lostpointercapture"]) {
      source.dispatchEvent(new PointerEvent(type, { bubbles: true }));
    }
    assert.deepEqual([...view.draggingCellIds], ["a", "c"]);
    transfer.mode = "protected";
    const target = cellElement(notebook.editor, "b");
    dragEvent("dragover", target, transfer);
    dragEvent("dragleave", target, transfer);
    assert.ok(view._dropIndicatorElement);
    assert.ok(view._dragLeaveFrame);
    view.startAutoScroll();
    const observer = new MutationObserver(() => {});
    t.after(() => observer.disconnect());
    observer.observe(cellElement(notebook.editor, "d"), { attributes: true });
    window.dispatchEvent(new FocusEvent("blur"));
    assert.equal(view._dragLeaveFrame, null);
    assert.equal(view._autoScrollFrame.pending, false);
    assert.equal(view.draggingCellIds.size, 0);
    assert.equal(view.cellsContainer.querySelector(".dragging, .drop-above, .drop-below"), null);
    assert.equal(observer.takeRecords().length, 0);
  });

  it("clears a drag when switching tabs without moving focus", async (t) => {
    const notebook = await buildNotebook(["a", "b"]);
    const { view } = notebook.editor;
    const pane = lumine.workspace.getActivePane();
    const other = lumine.workspace.buildTextEditor();
    t.after(() => other.destroy());
    pane.activateItem(notebook.editor, { activatePane: true });
    await new Promise(requestAnimationFrame);
    const outside = document.createElement("button");
    globalThis.attachToDOM(outside);
    outside.focus();
    const transfer = startDrag(notebook, "a");
    transfer.mode = "protected";
    dragEvent("dragover", cellElement(notebook.editor, "b"), transfer);
    view.startAutoScroll();
    assert.equal(view.draggingCellIds.size, 1);
    pane.activateItem(other);
    await new Promise(requestAnimationFrame);
    assert.equal(view.draggingCellIds.size, 0);
    assert.equal(view._autoScrollFrame.pending, false);
    assert.equal(view.cellsContainer.querySelector(".dragging, .drop-above, .drop-below"), null);
  });

  it("keeps an accepted dragover away from the document fallback", async (t) => {
    const notebook = await buildNotebook(["a", "b"]);
    const dataTransfer = startDrag(notebook, "a");
    const payload = readCellDrag(dataTransfer);

    assert.deepEqual(payload, {
      sourceDocumentId: notebook.document.id,
      primaryCellId: "a",
      cellIds: ["a"],
    });

    const target = cellElement(notebook.editor, "b");
    t.mock.method(
      target,
      "getBoundingClientRect",
      globalThis.mockResult.value({
        left: 0,
        top: 0,
        right: 100,
        bottom: 100,
        width: 100,
        height: 100,
      }),
    );
    dataTransfer.mode = "protected";
    const event = dragEvent("dragover", target, dataTransfer);

    assert.equal(event.defaultPrevented, true);
    assert.equal(documentDragOver.mock.callCount(), 0);
    assert.equal(dataTransfer.dropEffect, "move");
  });

  it("keeps the move accepted through a gap and drops at that boundary", async (t) => {
    const notebook = await buildNotebook(["a", "b", "c"]);
    const cellA = cellElement(notebook.editor, "a");
    const cellB = cellElement(notebook.editor, "b");
    t.mock.method(
      cellA,
      "getBoundingClientRect",
      globalThis.mockResult.value({
        left: 0,
        top: 0,
        right: 100,
        bottom: 100,
        width: 100,
        height: 100,
      }),
    );
    t.mock.method(
      cellB,
      "getBoundingClientRect",
      globalThis.mockResult.value({
        left: 0,
        top: 110,
        right: 100,
        bottom: 210,
        width: 100,
        height: 100,
      }),
    );
    const dataTransfer = startDrag(notebook, "c");
    dataTransfer.mode = "protected";

    dataTransfer.dropEffect = "none";
    const dragEnter = dragEvent("dragenter", notebook.editor.view.cellsContainer, dataTransfer, {
      y: 105,
    });
    assert.equal(dragEnter.defaultPrevented, true);
    assert.equal(dataTransfer.dropEffect, "move");

    t.mock.method(
      document,
      "elementFromPoint",
      globalThis.mockResult.value(notebook.editor.view.cellsContainer),
    );
    dataTransfer.dropEffect = "none";
    dragEvent("dragleave", cellA, dataTransfer, {
      y: 105,
      // Chromium may report this as null even while crossing descendants.
      relatedTarget: null,
    });
    assert.equal(dataTransfer.dropEffect, "move");
    await new Promise((resolve) => requestAnimationFrame(resolve));
    assert.equal(cellB.classList.contains("drop-above"), true);

    dataTransfer.dropEffect = "none";
    const dragOver = dragEvent("dragover", notebook.editor.view.cellsContainer, dataTransfer, {
      y: 105,
    });
    assert.equal(dragOver.defaultPrevented, true);
    assert.equal(documentDragOver.mock.callCount(), 0);
    assert.equal(dataTransfer.dropEffect, "move");
    assert.equal(cellB.classList.contains("drop-above"), true);

    dataTransfer.mode = "readonly";
    const drop = dragEvent("drop", notebook.editor.view.cellsContainer, dataTransfer, { y: 105 });
    assert.equal(drop.defaultPrevented, true);
    assert.deepEqual(
      notebook.document.cells.map((cell) => cell.id),
      ["a", "c", "b"],
    );
  });

  it("uses one canonical marker for both sides of an interior boundary", async (t) => {
    const notebook = await buildNotebook(["a", "b", "c"]);
    const cellA = cellElement(notebook.editor, "a");
    const cellB = cellElement(notebook.editor, "b");
    t.mock.method(
      cellA,
      "getBoundingClientRect",
      globalThis.mockResult.value({
        left: 0,
        top: 0,
        right: 100,
        bottom: 100,
        width: 100,
        height: 100,
      }),
    );
    t.mock.method(
      cellB,
      "getBoundingClientRect",
      globalThis.mockResult.value({
        left: 0,
        top: 110,
        right: 100,
        bottom: 210,
        width: 100,
        height: 100,
      }),
    );
    const dataTransfer = startDrag(notebook, "c");
    dataTransfer.mode = "protected";

    dragEvent("dragover", cellA, dataTransfer, { y: 75 });
    assert.equal(cellA.classList.contains("drop-below"), false);
    assert.equal(cellB.classList.contains("drop-above"), true);

    dragEvent("dragover", notebook.editor.view.cellsContainer, dataTransfer, { y: 105 });
    assert.equal(cellA.classList.contains("drop-below"), false);
    assert.equal(cellB.classList.contains("drop-above"), true);
  });

  it("gives one boundary the same drop semantics from either side", async (t) => {
    const throughCell = await buildNotebook(["a", "b", "c", "d"]);
    throughCell.editor.view.selectedCells = new Set([0, 2]);
    const cellTransfer = startDrag(throughCell, "a");
    const cellA = cellElement(throughCell.editor, "a");
    t.mock.method(
      cellA,
      "getBoundingClientRect",
      globalThis.mockResult.value({
        left: 0,
        top: 0,
        right: 100,
        bottom: 100,
        width: 100,
        height: 100,
      }),
    );
    cellTransfer.mode = "readonly";
    dragEvent("drop", cellA, cellTransfer, { y: 75 });

    const throughGap = await buildNotebook(["a", "b", "c", "d"]);
    throughGap.editor.view.selectedCells = new Set([0, 2]);
    const gapTransfer = startDrag(throughGap, "a");
    const gapA = cellElement(throughGap.editor, "a");
    const gapB = cellElement(throughGap.editor, "b");
    t.mock.method(
      gapA,
      "getBoundingClientRect",
      globalThis.mockResult.value({
        left: 0,
        top: 0,
        right: 100,
        bottom: 100,
        width: 100,
        height: 100,
      }),
    );
    t.mock.method(
      gapB,
      "getBoundingClientRect",
      globalThis.mockResult.value({
        left: 0,
        top: 110,
        right: 100,
        bottom: 210,
        width: 100,
        height: 100,
      }),
    );
    gapTransfer.mode = "readonly";
    dragEvent("drop", throughGap.editor.view.cellsContainer, gapTransfer, { y: 105 });

    assert.deepEqual(
      throughCell.document.cells.map((cell) => cell.id),
      ["a", "c", "b", "d"],
    );
    assert.deepEqual(
      throughGap.document.cells.map((cell) => cell.id),
      ["a", "c", "b", "d"],
    );
  });

  it("locates a gap by measuring only a logarithmic number of cell shells", async (t) => {
    const ids = Array.from({ length: 32 }, (_, i) => String(i));
    const { editor } = await buildNotebook(ids);
    let measurements = 0;
    for (const [index, id] of ids.entries()) {
      t.mock.method(cellElement(editor, id), "getBoundingClientRect", () => {
        measurements++;
        return { top: index * 100, bottom: index * 100 + 80, height: 80 };
      });
    }
    for (const [clientY, boundary] of [
      [-1, 0],
      [39, 0],
      [40, 1],
      [2990, 30],
      [3200, 32],
    ]) {
      measurements = 0;
      const target = editor.view.getCellDropTarget({ target: editor.view.cellsContainer, clientY });
      assert.equal(target.boundaryIndex, boundary);
      assert.ok(measurements <= 6);
    }
  });

  it("tracks the drop boundary and subpixel motion under a stationary drag", async (t) => {
    const ids = ["a", "b", "c", "d", "e", "f"];
    const notebook = await buildNotebook(ids);
    const { view } = notebook.editor;
    const port = view.cellsContainer;
    let offset = 0;
    Object.defineProperties(port, {
      clientHeight: { value: 300 },
      scrollHeight: { value: 600 },
      scrollTop: {
        get: () => offset,
        set: (value) => {
          offset = Math.round(value);
        },
      },
    });
    t.mock.method(port, "getBoundingClientRect", () => ({ top: 0, bottom: 300, height: 300 }));
    for (const [index, id] of ids.entries()) {
      t.mock.method(cellElement(notebook.editor, id), "getBoundingClientRect", () => {
        const top = index * 100 - offset;
        return { top, bottom: top + 100, height: 100 };
      });
    }

    const transfer = startDrag(notebook, "a");
    const initial = cellElement(notebook.editor, "c");
    transfer.mode = "protected";
    for (const hz of [60, 120, 165]) {
      dragEvent("dragover", initial, transfer, { y: 241 });
      assert.equal(view._autoScrollFrame.pending, true);
      const start = view._autoScrollTime;
      for (let i = 1; i <= hz; i++) view.advanceAutoScroll(start + (1000 * i) / hz);
      assert.equal(offset, 16);
      dragEvent("dragover", port, transfer, { y: 59 });
      for (let i = 1; i <= hz; i++) view.advanceAutoScroll(start + 1000 + (1000 * i) / hz);
      assert.equal(offset, 0);
      dragEvent("dragover", port, transfer, { y: 150 });
      assert.equal(view._autoScrollFrame.pending, false);
    }

    dragEvent("dragover", initial, transfer, { y: 270 });
    assert.equal(view.getCellDropPosition("d"), "above");
    const start = view._autoScrollTime;
    for (let i = 1; i <= 20; i++) view.advanceAutoScroll(start + i * 16);
    assert.equal(offset, 150);
    assert.equal(view.getCellDropPosition("d"), null);
    assert.equal(view.getCellDropPosition("e"), "above");
    transfer.mode = "readonly";
    dragEvent("drop", initial, transfer, { y: 270 });
    assert.equal(view._autoScrollFrame.pending, false);
    assert.deepEqual(
      notebook.document.cells.map((cell) => cell.id),
      ["b", "c", "d", "a", "e", "f"],
    );
  });

  it("moves a cell using stable ids from the drag payload", async (t) => {
    const notebook = await buildNotebook(["a", "b", "c"]);
    const dataTransfer = startDrag(notebook, "a");

    const { drop } = dropBelow(t, notebook, "b", dataTransfer);

    assert.equal(drop.defaultPrevented, true);
    assert.deepEqual(
      notebook.document.cells.map((cell) => cell.id),
      ["b", "a", "c"],
    );
    assert.equal(notebook.editor.activeCellIndex, 1);
    assert.deepEqual(notebook.editor.view.getSelectedCells(), [1]);
  });

  it("moves multiple selected cells without changing their order", async (t) => {
    const notebook = await buildNotebook(["a", "b", "c", "d"]);
    notebook.editor.view.selectedCells = new Set([0, 1]);
    const dataTransfer = startDrag(notebook, "a");

    assert.deepEqual(readCellDrag(dataTransfer), {
      sourceDocumentId: notebook.document.id,
      primaryCellId: "a",
      cellIds: ["a", "b"],
    });
    const selectionChanged = t.mock.fn();
    const subscription = notebook.editor.view.onDidChangeSelection(selectionChanged);

    dropBelow(t, notebook, "d", dataTransfer);

    assert.deepEqual(
      notebook.document.cells.map((cell) => cell.id),
      ["c", "d", "a", "b"],
    );
    assert.equal(notebook.editor.activeCellIndex, 2);
    assert.deepEqual(notebook.editor.view.getSelectedCells(), [2, 3]);
    assert.deepEqual(globalThis.callArgs(selectionChanged), [[[2, 3]]]);
    subscription.dispose();
  });

  it("preserves a noncontiguous selection and activates the dragged primary cell", async (t) => {
    const notebook = await buildNotebook(["a", "b", "c", "d", "e"]);
    notebook.editor.view.selectedCells = new Set([0, 2]);
    notebook.editor.setActiveCell(4);
    const dataTransfer = startDrag(notebook, "c");

    assert.deepEqual(readCellDrag(dataTransfer), {
      sourceDocumentId: notebook.document.id,
      primaryCellId: "c",
      cellIds: ["a", "c"],
    });

    dropBelow(t, notebook, "d", dataTransfer);

    assert.deepEqual(
      notebook.document.cells.map((cell) => cell.id),
      ["b", "d", "a", "c", "e"],
    );
    assert.equal(notebook.editor.activeCellIndex, 3);
    assert.deepEqual(notebook.editor.view.getSelectedCells(), [2, 3]);
  });

  it("resolves dragged and target cell ids again when structure changes mid-drag", async (t) => {
    const notebook = await buildNotebook(["a", "b", "c", "d"]);
    const dataTransfer = startDrag(notebook, "a");

    const inserted = notebook.document.insertCell(0, "code");
    dropBelow(t, notebook, "c", dataTransfer);

    assert.deepEqual(
      notebook.document.cells.map((cell) => cell.id),
      [inserted.id, "b", "c", "a", "d"],
    );
  });

  it("moves existing cells once, preserving each split's selection and undo history", async (t) => {
    const notebook = await buildNotebook(["a", "b", "c", "d", "e"]);
    const { document, editor } = notebook;
    const split = await splitNotebook(notebook);
    const [a, b, c, d, e] = document.cells;
    const original = [a, b, c, d, e];
    const moved = [b, d, a, c, e];
    function checkOrder(expected) {
      assert.equal(document.cells.length, expected.length);
      for (const [index, cell] of expected.entries()) {
        assert.equal(document.getCell(index), cell);
        assert.equal(document.getCellIndexById(cell.id), index);
      }
    }
    checkOrder(original);
    split.setActiveCell(3);
    split.view.replaceSelection([0, 1, 3, 4]);
    editor.view.replaceSelection([0, 2]);
    const revision = document.cellStructureRevision;
    const subscription = document.onDidMoveCells(() => checkOrder(moved));
    dropBelow(t, notebook, "d", startDrag(notebook, "a"));
    subscription.dispose();
    checkOrder(moved);
    assert.equal(document.cellStructureRevision, revision + 1);
    assert.equal(split.activeCellIndex, 1);
    assert.deepEqual(split.view.getSelectedCells(), [0, 1, 2, 4]);
    assert.deepEqual(editor.view.getSelectedCells(), [2, 3]);
    await split.undoCellOperation();
    checkOrder(original);
    await editor.redoCellOperation();
    checkOrder(moved);
  });

  it("remaps a second split through bulk insert, delete and clearing the last cell", async () => {
    const notebook = await buildNotebook(["a", "b", "c"]);
    const { document, editor } = notebook;
    const split = await splitNotebook(notebook);
    const [a, b, c] = document.cells;
    split.setActiveCell(2);
    split.view.replaceSelection([0, 2]);
    const copies = document.insertCellsFromData(1, [a.toJSON(), c.toJSON()], editor);
    assert.equal(document.getCell(split.activeCellIndex), c);
    assert.deepEqual(split.view.getSelectedCells(), [0, 4]);
    document.deleteCells([1, 3, 2]);
    assert.equal(document.getCell(split.activeCellIndex), c);
    assert.deepEqual(split.view.getSelectedCells(), [0, 1]);
    for (const removed of [b, ...copies]) assert.equal(document.getCellIndexById(removed.id), -1);
    document.deleteCells([1, 0]);
    assert.equal(document.getCellCount(), 1);
    assert.equal(document.getCell(0), a);
    assert.equal(a.source, "");
    assert.deepEqual(split.view.getSelectedCells(), []);
  });

  it("rejects invalid bulk operations before modifying the model, indexes or history", async () => {
    const { document } = await buildNotebook(["a", "b", "c"]);
    const before = document.cells.slice();
    const revision = document.currentHistoryStateId;
    assert.equal(document.getCellIndexById("b"), 1);
    document.moveCells([0, 0], 3);
    document.moveCells([2], 4);
    document.deleteCells([1, 1]);
    document.insertCellsFromData(-1, [before[0].toJSON()]);
    assert.deepEqual(document.cells, before);
    assert.equal(document.getCellIndexById("b"), 1);
    assert.equal(document.currentHistoryStateId, revision);
  });

  it("rejects a cell drop from a different notebook document", async (t) => {
    const source = await buildNotebook(["a", "b"]);
    const target = await buildNotebook(["x", "y"]);
    const dataTransfer = startDrag(source, "a");

    const { dragOver } = dropBelow(t, target, "y", dataTransfer);

    assert.equal(dragOver.defaultPrevented, true);
    assert.ok(documentDragOver.mock.callCount() > 0);
    assert.equal(dataTransfer.dropEffect, "none");
    assert.equal(cellElement(target.editor, "y").classList.contains("drop-below"), false);
    assert.deepEqual(
      source.document.cells.map((cell) => cell.id),
      ["a", "b"],
    );
    assert.deepEqual(
      target.document.cells.map((cell) => cell.id),
      ["x", "y"],
    );
  });

  it("cleans every split of a notebook when a drag is cancelled", async (t) => {
    const source = await buildNotebook(["a", "b"]);
    const targetEditor = await splitNotebook(source);
    const dataTransfer = startDrag(source, "a");
    const targetCell = cellElement(targetEditor, "b");
    t.mock.method(
      targetCell,
      "getBoundingClientRect",
      globalThis.mockResult.value({
        left: 0,
        top: 0,
        right: 100,
        bottom: 100,
        width: 100,
        height: 100,
      }),
    );
    dataTransfer.mode = "protected";
    dragEvent("dragover", targetCell, dataTransfer, { y: 25 });
    assert.equal(targetCell.classList.contains("drop-above"), true);

    const sourceGutter = cellElement(source.editor, "a").querySelector(".cell-gutter");
    dragEvent("dragend", sourceGutter, dataTransfer);

    assert.equal(cellElement(source.editor, "a").classList.contains("dragging"), false);
    assert.equal(targetCell.classList.contains("drop-above"), false);
  });

  it("does not record history for an adjacent no-op drop", async (t) => {
    const notebook = await buildNotebook(["a", "b", "c"]);
    const dataTransfer = startDrag(notebook, "a");
    const historyStateId = notebook.document.currentHistoryStateId;
    const didChange = t.mock.fn();
    const subscription = notebook.document.onDidChange(didChange);

    const target = cellElement(notebook.editor, "b");
    t.mock.method(
      target,
      "getBoundingClientRect",
      globalThis.mockResult.value({
        left: 0,
        top: 0,
        right: 100,
        bottom: 100,
        width: 100,
        height: 100,
      }),
    );
    dataTransfer.mode = "readonly";
    dragEvent("drop", target, dataTransfer, { y: 25 });

    assert.deepEqual(
      notebook.document.cells.map((cell) => cell.id),
      ["a", "b", "c"],
    );
    assert.equal(notebook.document.currentHistoryStateId, historyStateId);
    assert.equal(didChange.mock.callCount(), 0);
    subscription.dispose();
  });

  it("atomically rejects malformed and missing-cell payloads", async (t) => {
    const notebook = await buildNotebook(["a", "b", "c"]);
    const target = cellElement(notebook.editor, "c");
    t.mock.method(
      target,
      "getBoundingClientRect",
      globalThis.mockResult.value({
        left: 0,
        top: 0,
        right: 100,
        bottom: 100,
        width: 100,
        height: 100,
      }),
    );
    const dataTransfer = new TestDataTransfer();

    dataTransfer.setData(cellDragTypeForDocument(notebook.document.id), "{");
    dataTransfer.mode = "readonly";
    dragEvent("drop", target, dataTransfer);
    assert.deepEqual(
      notebook.document.cells.map((cell) => cell.id),
      ["a", "b", "c"],
    );

    dataTransfer.mode = "readwrite";
    dataTransfer.setData(
      cellDragTypeForDocument(notebook.document.id),
      JSON.stringify({
        sourceDocumentId: notebook.document.id,
        primaryCellId: "missing",
        cellIds: ["missing"],
      }),
    );
    dataTransfer.mode = "readonly";
    dragEvent("drop", target, dataTransfer);
    assert.deepEqual(
      notebook.document.cells.map((cell) => cell.id),
      ["a", "b", "c"],
    );
  });

  it("keeps drag classes and the marker across a cell render", async (t) => {
    const notebook = await buildNotebook(["a", "b", "c"]);
    const dataTransfer = startDrag(notebook, "c");
    const cellB = cellElement(notebook.editor, "b");
    t.mock.method(
      cellB,
      "getBoundingClientRect",
      globalThis.mockResult.value({
        left: 0,
        top: 0,
        right: 100,
        bottom: 100,
        width: 100,
        height: 100,
      }),
    );
    dataTransfer.mode = "protected";
    dragEvent("dragover", cellB, dataTransfer, { y: 25 });

    await notebook.editor.view.updateCells(["b", "c"]);

    assert.equal(cellElement(notebook.editor, "b").classList.contains("drop-above"), true);
    assert.equal(cellElement(notebook.editor, "c").classList.contains("dragging"), true);

    const gutter = cellElement(notebook.editor, "c").querySelector(".cell-gutter");
    dragEvent("dragend", gutter, dataTransfer);
    await Promise.all([
      notebook.editor.view.cellViews.get("b").update(notebook.editor.view.cellViews.get("b").props),
      notebook.editor.view.cellViews.get("c").update(notebook.editor.view.cellViews.get("c").props),
    ]);

    assert.equal(cellElement(notebook.editor, "b").classList.contains("drop-above"), false);
    assert.equal(cellElement(notebook.editor, "c").classList.contains("dragging"), false);
  });

  it("ends the drag if a dragged cell disappears during a structural update", async (t) => {
    const notebook = await buildNotebook(["a", "b"]);
    const dataTransfer = startDrag(notebook, "a");
    const cellB = cellElement(notebook.editor, "b");
    t.mock.method(
      cellB,
      "getBoundingClientRect",
      globalThis.mockResult.value({
        left: 0,
        top: 0,
        right: 100,
        bottom: 100,
        width: 100,
        height: 100,
      }),
    );
    dataTransfer.mode = "protected";
    dragEvent("dragover", cellB, dataTransfer);
    notebook.editor.view.startAutoScroll();

    notebook.document.deleteCell(0);

    assert.equal(notebook.editor.view.getDraggingCell(), null);
    assert.equal(notebook.editor.view.draggingCellIds.size, 0);
    assert.equal(notebook.editor.view._autoScrollFrame.pending, false);
    assert.equal(cellB.classList.contains("drop-above"), false);
    assert.equal(cellB.classList.contains("drop-below"), false);
  });

  it("lets external drags bubble without starting notebook auto-scroll", async (t) => {
    const notebook = await buildNotebook(["a", "b"]);
    const target = cellElement(notebook.editor, "b");
    const startAutoScroll = t.mock.method(notebook.editor.view, "startAutoScroll", () => {});
    const dataTransfer = new TestDataTransfer();
    dataTransfer.setData("text/plain", "external");
    dataTransfer.mode = "protected";

    dragEvent("dragover", target, dataTransfer);

    assert.equal(startAutoScroll.mock.callCount(), 0);
    assert.ok(documentDragOver.mock.callCount() > 0);
  });
});
