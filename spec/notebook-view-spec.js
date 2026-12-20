const etch = require("@lumine-code/etch");
const NotebookView = require("../lib/notebook-view");

// The view kept its own map of cell views and compared the container's children
// against the expected order to decide whether to rebuild the list by hand.
// Etch keys the cells by id, so it moves them instead — which is what keeps a
// cell's TextEditor alive across a reorder. These specs pin that, plus the
// toolbar state that used to be patched imperatively.

const flush = (view) => etch.updateSync(view);

function cell(id, overrides = {}) {
  return { id, type: "code", source: `# ${id}`, outputs: [], status: "idle", ...overrides };
}

function mount(cells, props = {}) {
  const view = new NotebookView({ cells, activeCellIndex: 0, editor: null, ...props });
  flush(view);
  return view;
}

describe("notebook view", () => {
  let view;

  afterEach(() => {
    view?.destroy();
    view = null;
  });

  const cellElements = () => [...view.element.querySelectorAll(".jupyter-cell")];

  it("checks focus in its detached document after a deferred focus-out", async () => {
    jasmine.attachToDOM(lumine.workspace.getElement());
    view = mount([cell("focus")]);
    const item = { element: view.element, getTitle: () => "Notebook focus", canCopy: () => false };
    await lumine.workspace.open(item);
    const extra = await lumine.workspace.detachItem(item);
    try {
      const editor = view.cellViews.get("focus").editorElement;
      editor.focus();
      view.setMode("edit");
      view._skipFocusModeChange = view._mouseButtonDown = false;
      const hide = spyOn(view, "_hideSelectionClasses");
      const frames = [];
      spyOn(extra.getDOMWindow(), "requestAnimationFrame").and.callFake((callback) =>
        frames.push(callback),
      );
      spyOn(extra.getDOMWindow(), "cancelAnimationFrame");
      view.handleFocusOut();
      expect(frames.length).toBe(1);
      frames[0]();
      expect(hide).not.toHaveBeenCalled();
      expect(view.getMode()).toBe("edit");
    } finally {
      view.destroy();
      view = null;
      await lumine.workspace.discardEditorWindows();
    }
  });

  it("scrolls a notebook on its detached window's frames", async () => {
    jasmine.attachToDOM(lumine.workspace.getElement());
    view = mount([]);
    view.element.style.height = "400px";
    const container = view.cellsContainer;
    Object.assign(container.style, { height: "200px", overflow: "auto" });
    const content = document.createElement("div");
    content.style.height = "2000px";
    container.appendChild(content);
    const item = { element: view.element, getTitle: () => "Notebook frames", canCopy: () => false };
    await lumine.workspace.open(item);
    const extra = await lumine.workspace.detachItem(item);
    try {
      const frames = [];
      spyOn(extra.getDOMWindow(), "requestAnimationFrame").and.callFake((callback) =>
        frames.push(callback),
      );
      spyOn(extra.getDOMWindow(), "cancelAnimationFrame");
      const before = container.scrollTop;
      const owner = extra.getDOMWindow();
      spyOn(owner, "matchMedia").and.returnValue({ matches: false });
      view.pageScroller.scroll(null, 1);
      expect(frames.length).toBe(1);
      frames.shift()(owner.performance.now() + 16);
      expect(container.scrollTop).toBeGreaterThan(before);
      expect(container.scrollTop).toBeLessThan(before + 200);
    } finally {
      view.destroy();
      view = null;
      await lumine.workspace.discardEditorWindows();
    }
  });

  it("renders one cell per notebook cell, in order", () => {
    view = mount([cell("a"), cell("b"), cell("c")]);

    expect(cellElements().length).toBe(3);
    expect(cellElements().map((c) => c.getAttribute("data-cell-id"))).toEqual(["a", "b", "c"]);
  });

  it("keeps a cell's editor across a reorder", () => {
    view = mount([cell("a"), cell("b")]);
    const editorA = view.cellViews.get("a").editor;
    const elementA = cellElements()[0];

    view.update({ cells: [cell("b"), cell("a")] });
    flush(view);

    expect(cellElements().map((c) => c.getAttribute("data-cell-id"))).toEqual(["b", "a"]);
    // The same view, the same editor, moved rather than rebuilt.
    expect(view.cellViews.get("a").editor).toBe(editorA);
    expect(cellElements()[1]).toBe(elementA);
  });

  it("adds and removes cells without disturbing the rest", () => {
    view = mount([cell("a"), cell("b")]);
    const editorB = view.cellViews.get("b").editor;

    view.update({ cells: [cell("a"), cell("x"), cell("b")] });
    flush(view);
    expect(cellElements().map((c) => c.getAttribute("data-cell-id"))).toEqual(["a", "x", "b"]);
    expect(view.cellViews.get("b").editor).toBe(editorB);

    view.update({ cells: [cell("b")] });
    flush(view);
    expect(cellElements().map((c) => c.getAttribute("data-cell-id"))).toEqual(["b"]);
  });

  it("renders the toolbar", () => {
    view = mount([cell("a")]);

    expect(view.element.querySelectorAll(".jupyter-notebook-toolbar .btn").length).toBe(13);
    expect(view.element.querySelector(".cell-type-select[role=combobox]")).toBeTruthy();
    expect(view.element.querySelector("select")).toBeNull();
  });

  it("shows the active cell's type in the dropdown", () => {
    view = mount([cell("a"), cell("b", { type: "markdown" })]);
    expect(view.refs.cellTypeSelect.controller.value).toBe("code");

    view.update({ activeCellIndex: 1 });
    flush(view);

    expect(view.refs.cellTypeSelect.controller.value).toBe("markdown");
  });

  it("reflects the mode in its class and its indicator", () => {
    view = mount([cell("a")]);
    expect(view.element.classList.contains("command-mode")).toBe(true);
    expect(view.element.querySelector(".mode-indicator").textContent).toBe("Command");

    view.setMode("edit");

    // The keymap selectors read this class, so it must be current immediately.
    expect(view.element.classList.contains("edit-mode")).toBe(true);
    expect(view.element.querySelector(".mode-indicator").textContent).toBe("Edit");
  });

  it("marks the selected cells", () => {
    view = mount([cell("a"), cell("b"), cell("c")]);

    view.selectedCells = new Set([1]);
    flush(view);

    const selected = view.element.querySelectorAll(".jupyter-cell.selected");
    expect(selected.length).toBe(1);
    expect(selected[0].getAttribute("data-cell-id")).toBe("b");
  });

  it("keeps rendered markdown color stable between cell and background clicks", async () => {
    Promise.resolve();
    lumine.hooks.trigger("core:loaded-shell-environment");
    await lumine.packages.activatePackage("jupyter-view");

    const host = document.createElement("div");
    host.className = "jupyter-view";
    host.style.setProperty("--syntax-text-color", "rgb(12, 34, 56)");
    host.style.setProperty("--text-color", "rgb(180, 190, 200)");
    const themeRule = document.createElement("style");
    themeRule.textContent = ".selected { color: rgb(210, 20, 30); }";
    document.head.appendChild(themeRule);
    jasmine.attachToDOM(host);

    try {
      view = mount([cell("a", { type: "markdown", source: "# Head" })]);
      host.appendChild(view.element);
      const cellElement = view.cellViews.get("a").element;
      const heading = cellElement.querySelector("h1");

      cellElement
        .querySelector(".cell-gutter")
        .dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      expect(view.getMode()).toBe("command");
      expect(cellElement.classList.contains("active")).toBe(true);
      expect(cellElement.classList.contains("selected")).toBe(true);
      const selectedColor = getComputedStyle(heading).color;

      view.cellsContainer.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true }),
      );
      expect(view.getMode()).toBe("command");
      expect(cellElement.classList.contains("active")).toBe(true);
      expect(cellElement.classList.contains("selected")).toBe(false);
      expect(selectedColor).toBe("rgb(12, 34, 56)");
      expect(getComputedStyle(heading).color).toBe(selectedColor);
    } finally {
      themeRule.remove();
      host.remove();
    }
  });

  it("exposes its cell views by id", () => {
    view = mount([cell("a"), cell("b")]);

    expect([...view.cellViews.keys()].sort()).toEqual(["a", "b"]);
    expect(view.cellViews.get("a").props.cell.id).toBe("a");
  });

  it("defers offscreen editors and output in large notebooks until the viewport needs them", async () => {
    view = mount(
      Array.from({ length: 100 }, (_, i) =>
        cell(String(i), {
          source: "x\n".repeat(64),
          outputs: [{ output_type: "stream", name: "stdout", text: `Output ${i}` }],
        }),
      ),
    );
    const container = view.cellsContainer;
    container.style.cssText = "position: relative; overflow: auto; height: 200px; width: 400px";
    jasmine.attachToDOM(view.element);
    const active = view.getCellView("0");
    const offscreen = view.getCellView("90");
    expect(active.editor).not.toBeNull();
    expect(offscreen.editor).toBeNull();
    expect(offscreen.outputView).toBeNull();

    container.scrollTop = offscreen.element.offsetTop;
    await globalThis.conditionPromise(() => Boolean(offscreen.editor));
    expect(offscreen.outputView.element.textContent).toContain("Output 90");
    view.setActiveCellIndex(99);
    expect(view.getCellView("99").editor).not.toBeNull();
  });

  it("destroys its cell views with itself", () => {
    view = mount([cell("a")]);
    const editor = view.cellViews.get("a").editor;

    view.destroy();
    view = null;

    expect(editor.isDestroyed()).toBe(true);
  });
});
