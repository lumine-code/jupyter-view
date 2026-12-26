const { describe, beforeEach, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("fs");
const path = require("path");
const NotebookDocument = require("../../lib/notebook-document");
const JupyterNotebookEditor = require("../../lib/jupyter-notebook-editor");
const main = require("../../lib/main");

async function buildNotebook() {
  const document_ = new NotebookDocument(null);
  await document_.initialize();
  const editor = new JupyterNotebookEditor(document_);
  await editor._sourceEditorSetupPromise;
  return editor;
}

function activatePackage() {
  // The package activates on core:loaded-shell-environment, which no spec
  // window ever reaches on its own.
  Promise.resolve();
  lumine.hooks.trigger("core:loaded-shell-environment");
  return lumine.packages.activatePackage("jupyter-view");
}

// Every notebook command was registered on `lumine-workspace`. That listed all
// forty in the command palette from anywhere, and let each one act on whichever
// notebook happened to be the active center pane item, however far focus had moved
// from it — clear-output from the tree view cleared a cell you were not looking
// at. They belong on the notebook, and only what needs no notebook stays global.
describe("jupyter-view command scope", () => {
  let workspaceElement;

  const GLOBAL_COMMANDS = ["jupyter-view:new-notebook", "jupyter-view:toggle"];

  const ownCommandsFor = (target) =>
    lumine.commands
      .findCommands({ target })
      .map((command) => command.name)
      .filter((name) => name.startsWith("jupyter-view:"))
      .sort();

  beforeEach(async () => {
    workspaceElement = lumine.views.getView(lumine.workspace);
    globalThis.attachToDOM(workspaceElement);
    await activatePackage();
  });

  it("reaches only the commands that need no notebook from the workspace", () => {
    assert.deepEqual(ownCommandsFor(workspaceElement), GLOBAL_COMMANDS);
  });

  it("reaches the notebook's own commands from inside a notebook", () => {
    const container = document.createElement("div");
    container.className = "jupyter-view jupyter-notebook-container";
    workspaceElement.appendChild(container);

    const names = ownCommandsFor(container);
    // The walk up does not stop at the container, so the global tier is
    // reachable from inside a notebook as well.
    for (const name of GLOBAL_COMMANDS) assert.ok(names.includes(name));
    for (const name of [
      "jupyter-view:clear-output",
      "jupyter-view:clear-all-outputs",
      "jupyter-view:run-cell",
      "jupyter-view:move-down-and-run-cell",
      "jupyter-view:delete-cell",
      "jupyter-view:export-to-html",
      "jupyter-view:scroll-down",
      "jupyter-view:scroll-down-precisely",
      "jupyter-view:scroll-up-precisely",
    ]) {
      assert.ok(names.includes(name));
    }
  });

  it("keeps the application menu's run commands scoped to notebook focus", () => {
    const menu = JSON.parse(fs.readFileSync(path.join(__dirname, "../..", "menus", "main.json")));
    const commands = [];
    const walk = (items) => {
      for (const item of items || []) {
        if (item.command) commands.push(item.command);
        walk(item.submenu);
      }
    };
    walk(menu.menu);

    const own = commands.filter((name) => name.startsWith("jupyter-view:"));
    assert.deepEqual(own, [
      ...GLOBAL_COMMANDS,
      "jupyter-view:run-cell",
      "jupyter-view:run-cell-and-move-down",
      "jupyter-view:move-down-and-run-cell",
      "jupyter-view:run-all",
      "jupyter-view:scroll-up",
      "jupyter-view:scroll-down",
      "jupyter-view:scroll-up-precisely",
      "jupyter-view:scroll-down-precisely",
    ]);
    for (const name of own.slice(GLOBAL_COMMANDS.length))
      assert.equal(lumine.commands.canDispatch(workspaceElement, name), false);
  });
});

// Scoping the commands to the notebook is only half of it: the handlers used to
// ask the workspace which notebook to act on, and the workspace only ever
// answers with the center pane's item. A notebook in a dock, or in an inactive
// split, dispatched its own commands and had them land somewhere else.
describe("jupyter-view notebook resolution", () => {
  let workspaceElement;
  let dispatched;
  let active;

  beforeEach(async (t) => {
    workspaceElement = lumine.views.getView(lumine.workspace);
    globalThis.attachToDOM(workspaceElement);
    await activatePackage();

    dispatched = await buildNotebook();
    active = await buildNotebook();
    workspaceElement.appendChild(dispatched._containerElement);
    // Stands in for the notebook being anywhere the center pane is not.
    t.mock.method(
      main,
      "getActiveNotebook",
      (
        (value) => () =>
          value
      )(active),
    );
  });

  afterEach(() => {
    for (const editor of [dispatched, active]) {
      const document_ = editor.document;
      // One case below fakes the destroyed flag rather than destroying. Clear
      // it so the real teardown still runs on both notebooks.
      editor._destroyed = false;
      editor.destroy();
      if (document_ && document_.refCount <= 0) document_.destroy();
    }
  });

  it("scrolls only the target notebook from command mode and from a cell editor", () => {
    const view = dispatched.view;
    const container = view.cellsContainer;
    const initial = dispatched.activeCellIndex;
    const selection = view.getSelectedCells();
    const otherTop = active.view.cellsContainer.scrollTop;
    lumine.config.set("editor.smoothScrolling", false);
    lumine.config.set("editor.commandScrollDistance", 0.25);
    dispatched._containerElement.style.cssText =
      "position:fixed;top:0;left:0;width:500px;height:340px";
    container.style.cssText = "height:240px;flex:none;overflow:auto";
    const content = document.createElement("div");
    content.style.height = "2000px";
    content.style.flexShrink = "0";
    container.append(content);
    const page = (target, key, shiftKey = false) => {
      for (const type of ["keydown", "keyup"]) {
        target.dispatchEvent(
          new KeyboardEvent(type, {
            key,
            code: key,
            altKey: true,
            shiftKey,
            bubbles: true,
            cancelable: true,
          }),
        );
      }
    };
    view.element.focus();
    const height = view.scrollViewportHeight();
    assert.ok(height > 0);
    container.scrollTop = 0;
    page(view.element, "PageDown");
    assert.ok(Math.abs(container.scrollTop - height / 4) <= 1);
    page(view.element, "PageUp", true);
    assert.ok(Math.abs(container.scrollTop - (3 * height) / 16) <= 1);
    view.setMode("edit");
    const cell = dispatched.getCellEditor(1);
    const position = cell.getCursorBufferPosition();
    const input = cell.getElement().getComponent().getHiddenInput();
    input.focus({ preventScroll: true });
    container.scrollTop = 0;
    page(input, "PageDown", true);
    assert.ok(Math.abs(container.scrollTop - view.scrollViewportHeight() / 16) <= 1);
    assert.deepEqual(cell.getCursorBufferPosition(), position);
    assert.equal(dispatched.activeCellIndex, initial);
    assert.deepEqual(view.getSelectedCells(), selection);
    assert.equal(active.view.cellsContainer.scrollTop, otherTop);
  });

  it("uses the notebook's own viewport when Core has no step controller", async (t) => {
    const scrollbars = lumine.scrollbars;
    scrollbars.createPageScroller = undefined;
    let legacy;
    try {
      legacy = await buildNotebook();
      workspaceElement.appendChild(legacy._containerElement);
      assert.equal(legacy.view.pageScroller, undefined);
      const container = legacy.view.cellsContainer;
      const scrollBy = t.mock.method(container, "scrollBy", () => {});
      t.mock.method(legacy.view, "scrollViewportHeight", () => 240);
      const index = legacy.activeCellIndex;

      assert.equal(
        lumine.commands.canDispatch(legacy._containerElement, "jupyter-view:scroll-down"),
        true,
      );
      await lumine.commands.dispatch(legacy._containerElement, "jupyter-view:scroll-down");
      await lumine.commands.dispatch(legacy._containerElement, "jupyter-view:scroll-up-precisely");
      assert.deepEqual(
        scrollBy.mock.calls.map((call) => call.arguments),
        [[{ top: 240, behavior: "smooth" }], [{ top: -60, behavior: "smooth" }]],
      );
      assert.equal(legacy.activeCellIndex, index);
    } finally {
      delete scrollbars.createPageScroller;
      const document_ = legacy?.document;
      legacy?.destroy();
      if (document_ && document_.refCount <= 0) document_.destroy();
    }
  });

  it("acts on the notebook a command was dispatched at, not the active one", () => {
    const before = dispatched.document.getCellCount();
    const untouched = active.document.getCellCount();

    lumine.commands.dispatch(dispatched._containerElement, "jupyter-view:insert-cell-below");

    assert.equal(dispatched.document.getCellCount(), before + 1);
    assert.equal(active.document.getCellCount(), untouched);
  });

  it("finds the notebook from a descendant, which is where a keystroke lands", () => {
    const cellTarget = document.createElement("div");
    dispatched._containerElement.appendChild(cellTarget);
    const before = dispatched.document.getCellCount();

    lumine.commands.dispatch(cellTarget, "jupyter-view:insert-cell-above");

    assert.equal(dispatched.document.getCellCount(), before + 1);
    assert.equal(active.document.getCellCount(), before);
  });

  it("lets the grammar owner decline a dormant cell and accept an editing cell", async () => {
    await lumine.packages.activatePackage("grammar-selector");
    const pane = lumine.workspace.getCenter().getActivePane();
    pane.activateItem(dispatched);
    const cellElement = lumine.views.getView(dispatched.getCellEditor(1));

    try {
      assert.equal(dispatched.view.getMode(), "command");
      assert.equal(lumine.commands.canDispatch(cellElement, "grammar-selector:show"), false);
      assert.equal(await lumine.commands.dispatch(cellElement, "grammar-selector:show"), null);

      dispatched.view.setMode("edit");
      assert.equal(lumine.commands.canDispatch(cellElement, "grammar-selector:show"), true);
    } finally {
      await lumine.packages.deactivatePackage("grammar-selector");
    }
  });

  it("enables cell paste only for the notebook owning a copied cell", (t) => {
    const target = dispatched._containerElement;
    assert.equal(lumine.commands.canDispatch(target, "jupyter-view:paste-cell-below"), false);
    const changed = t.mock.fn();
    const lease = lumine.commands.onDidChange(changed);
    try {
      dispatched.copyCell();
      assert.ok(changed.mock.callCount() > 0);
      assert.equal(lumine.commands.canDispatch(target, "jupyter-view:paste-cell-below"), true);
      assert.equal(
        lumine.commands.canDispatch(active._containerElement, "jupyter-view:paste-cell-below"),
        false,
      );
    } finally {
      lease.dispose();
    }
  });

  it("describes search replacement without constructing an adapter or inspecting cell source", (t) => {
    const service = main.provideSearchAdapter();
    const before = dispatched._searchAdapter;
    const source = t.mock.method(dispatched.getSourceEditor(), "getText", () => {
      throw new Error("Unexpected source read");
    });
    assert.equal(service.handlesItem(dispatched), true);
    assert.equal(service.canReplaceItem(dispatched), true);
    assert.equal(dispatched._searchAdapter, before);
    assert.equal(source.mock.callCount(), 0);
    assert.equal(service.canReplaceItem({}), false);
  });

  it("falls back to the active notebook when nothing names one", () => {
    const before = active.document.getCellCount();

    main.insertCellBelow();

    assert.equal(active.document.getCellCount(), before + 1);
    assert.equal(dispatched.document.getCellCount(), before);
  });

  it("does not hand a command to a destroyed notebook", () => {
    dispatched._destroyed = true;
    const before = active.document.getCellCount();
    const dispatchedBefore = dispatched.document.getCellCount();

    lumine.commands.dispatch(dispatched._containerElement, "jupyter-view:insert-cell-below");

    assert.equal(active.document.getCellCount(), before);
    assert.equal(dispatched.document.getCellCount(), dispatchedBefore);
  });

  function cellTarget(index) {
    const target = document.createElement("div");
    target.className = "jupyter-cell";
    target.dataset.cellId = dispatched.document.getCell(index).id;
    dispatched._containerElement.appendChild(target);
    return target;
  }

  it("reads menu choice state from the clicked cell without selecting it", () => {
    const first = dispatched.document.getCell(0);
    const second = dispatched.document.insertCell(1);
    first.setType("code");
    second.setType("markdown");
    dispatched.setActiveCell(0);
    const target = cellTarget(1);
    const state = (command) => lumine.commands.getCommandState(command, { target });

    assert.deepEqual(state("jupyter-view:change-cell-to-code"), { type: "radio", checked: false });
    assert.deepEqual(state("jupyter-view:change-cell-to-markdown"), {
      type: "radio",
      checked: true,
    });
    assert.equal(state("jupyter-view:toggle-cell-output"), null);
    assert.ok(dispatched.activeCellIndex === 0);
  });

  it("deletes the context cell instead of a different active cell", () => {
    const first = dispatched.document.getCell(0);
    const second = dispatched.document.insertCell(1);
    dispatched.setActiveCell(0);
    dispatched.view.replaceSelection([0]);

    lumine.commands.dispatch(cellTarget(1), "jupyter-view:delete-cell");

    assert.ok(dispatched.document.getCellIndexById(first.id) === 0);
    assert.equal(dispatched.document.getCellIndexById(second.id), -1);
  });

  it("clears output on the clicked cell and preserves a selected group containing it", (t) => {
    dispatched.document.insertCell(1);
    dispatched.setActiveCell(0);
    dispatched.view.replaceSelection([0, 1]);
    const clear = t.mock.method(dispatched.document, "clearCellOutput", () => {});

    lumine.commands.dispatch(cellTarget(1), "jupyter-view:clear-output");

    assert.ok(clear.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [1])));
    assert.deepEqual(dispatched.view.getSelectedCells(), [0, 1]);
  });

  it("does not redirect a stale cell target to the active cell", (t) => {
    const second = dispatched.document.insertCell(1);
    const target = cellTarget(1);
    dispatched.document.deleteCell(dispatched.document.getCellIndexById(second.id));
    const clear = t.mock.method(dispatched.document, "clearCellOutput", () => {});

    lumine.commands.dispatch(target, "jupyter-view:clear-output");

    assert.equal(clear.mock.callCount(), 0);
  });
});
