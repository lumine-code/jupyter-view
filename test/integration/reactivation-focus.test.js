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
