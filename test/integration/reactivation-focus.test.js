const { it } = require("node:test");
const assert = require("node:assert/strict");
const NotebookDocument = require("../../lib/notebook-document");
const JupyterNotebookEditor = require("../../lib/jupyter-notebook-editor");

const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));

async function switchAway(t) {
  const { workspace } = lumine;
  globalThis.attachToDOM(workspace.getElement());
  const model = new NotebookDocument(null);
  await model.initializeFromData({
    nbformat: 4,
    nbformat_minor: 5,
    metadata: {},
    cells: ["first", "second"].map((id) => ({
      id,
      cell_type: "code",
      metadata: {},
      execution_count: null,
      source: id + " = 1",
      outputs: [],
    })),
  });
  const notebook = new JupyterNotebookEditor(model);
  const text = workspace.buildTextEditor({ autoHeight: false });
  t.after(() => {
    notebook.destroy();
    text.destroy();
  });
  const pane = workspace.getActivePane();
  const activate = (item) => pane.activateItem(item, { activatePane: true });
  activate(notebook);
  await notebook._sourceEditorSetupPromise;
  await frame();
  const { view } = notebook;
  const first = view.getCellView("first");
  const second = view.getCellView("second");
  view.setMode("edit");
  first.editorElement.focus({ preventScroll: true });
  first.editor.setSelectedBufferRange(
    [
      [0, 1],
      [0, 4],
    ],
    { reversed: true, autoscroll: false },
  );
  await frame();
  activate(text);
  await frame();
  assert.ok(text.getElement().contains(document.activeElement));
  return { notebook, view, first, second, resume: () => activate(notebook) };
}

it("restores the editing input once without blurring it or losing the reversed selection", async (t) => {
  const { notebook, view, first, resume } = await switchAway(t);
  const input = first.editorElement.getInputElement();
  const blurred = t.mock.fn();
  input.addEventListener("blur", blurred);
  resume();
  await frame();
  assert.ok(document.activeElement === input);
  await frame();
  assert.ok(document.activeElement === input);
  assert.equal(blurred.mock.callCount(), 0);
  assert.equal(view.getMode(), "edit");
  assert.equal(notebook.activeCellIndex, 0);
  assert.deepEqual(first.editor.getSelectedBufferRange().serialize(), [
    [0, 1],
    [0, 4],
  ]);
  assert.deepEqual(first.editor.getCursorBufferPosition().serialize(), [0, 1]);
});

it("respects command mode entered on the first frame back", async (t) => {
  const { view, resume } = await switchAway(t);
  resume();
  await frame();
  view.enterCommandMode();
  await frame();
  await frame();
  assert.ok(document.activeElement === view.element);
  assert.equal(view.getMode(), "command");
});

it("keeps the active cell and composing input together after a quick cell change", async (t) => {
  const { notebook, second, resume } = await switchAway(t);
  resume();
  await frame();
  notebook.setActiveCell(1);
  second.editorElement.focus({ preventScroll: true });
  const input = second.editorElement.getInputElement();
  const blurred = t.mock.fn();
  input.addEventListener("blur", blurred);
  input.dispatchEvent(new CompositionEvent("compositionstart"));
  input.dispatchEvent(new CompositionEvent("compositionupdate", { data: "漢" }));
  await frame();
  await frame();
  assert.equal(notebook.activeCellIndex, 1);
  assert.ok(document.activeElement === input);
  assert.equal(blurred.mock.callCount(), 0);
  assert.equal(second.editor.getSelectedText(), "漢");
  input.dispatchEvent(new CompositionEvent("compositionend", { data: "漢" }));
});

for (const timing of ["before", "after"]) {
  it(`leaves focus with an input selected ${timing} the first frame back`, async (t) => {
    const { resume } = await switchAway(t);
    const input = document.createElement("input");
    globalThis.attachToDOM(input);
    resume();
    if (timing === "after") await frame();
    input.focus();
    await frame();
    await frame();
    assert.ok(document.activeElement === input);
  });
}

it("keeps the active input focused and respects a later field during entry to edit mode", async (t) => {
  const { view, first, resume } = await switchAway(t);
  resume();
  await frame();
  const input = first.editorElement.getInputElement();
  const blur = t.mock.fn();
  input.addEventListener("blur", blur);
  view.enterEditMode();
  await frame();
  assert.equal(blur.mock.callCount(), 0);
  view.enterCommandMode();
  view.enterEditMode();
  assert.equal(document.activeElement, input);
  const outside = document.createElement("input");
  globalThis.attachToDOM(outside);
  outside.focus();
  await frame();
  await frame();
  assert.equal(document.activeElement, outside);
});

it("hands arrow navigation to the next cell before another key can arrive", async (t) => {
  const { first, second, resume, notebook } = await switchAway(t);
  resume();
  await frame();
  const input = first.editorElement.getInputElement();
  input.dispatchEvent(
    new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "ArrowDown" }),
  );
  assert.equal(notebook.activeCellIndex, 1);
  assert.equal(document.activeElement, second.editorElement.getInputElement());
  assert.deepEqual(second.editor.getCursorBufferPosition().serialize(), [0, 0]);
  second.editor.insertText("new ");
  await frame();
  assert.equal(second.editor.getText(), "new second = 1");
  assert.equal(first.editor.getText(), "first = 1");
});

it("keeps a mouse selection in charge of the viewport when the cell enters edit mode", async (t) => {
  const { view, first, resume } = await switchAway(t);
  resume();
  await frame();
  view.enterCommandMode();
  const reveal = t.mock.method(view, "scrollToCursor", () => {});
  first.editorElement.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true }));
  first.editorElement.dispatchEvent(new MouseEvent("mouseup", { button: 0, bubbles: true }));
  assert.equal(view.getMode(), "edit");
  assert.equal(reveal.mock.callCount(), 0);
  view.enterCommandMode();
  view.enterEditMode();
  assert.equal(reveal.mock.callCount(), 1);
});

for (const moved of [false, true]) {
  it(`only focuses a newly inserted cell while its request is current (focus moved: ${moved})`, async (t) => {
    const { notebook, resume } = await switchAway(t);
    resume();
    await frame();
    const outside = document.createElement("input");
    globalThis.attachToDOM(outside);
    notebook.insertCellBelowAndEdit();
    if (moved) outside.focus();
    await frame();
    await frame();
    const cell = notebook.view.getCellView(notebook.getActiveCell().id);
    assert.equal(notebook.activeCellIndex, 1);
    assert.equal(document.activeElement, moved ? outside : cell.editorElement.getInputElement());
  });
}

it("flushes a pending edit without walking every cell or republishing sizing", async (t) => {
  const { view, first, notebook, resume } = await switchAway(t);
  resume();
  await frame();
  const update = t.mock.method(first.editor, "update");
  const scan = t.mock.getter(view, "cellViews");
  first.editor.insertText("typed");
  view.enterCommandMode();
  assert.equal(notebook.getActiveCell().source, first.editor.getText());
  assert.equal(scan.mock.callCount(), 0);
  assert.equal(
    globalThis.callArgs(update).filter(([settings]) => Object.hasOwn(settings, "autoHeight"))
      .length,
    0,
  );
});
