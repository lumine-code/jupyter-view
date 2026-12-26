const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const NotebookDocument = require("../../lib/notebook-document");
const JupyterNotebookEditor = require("../../lib/jupyter-notebook-editor");

describe("JupyterNotebookEditor.revealCell", () => {
  let document_;
  let editor;

  beforeEach(async () => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    document_ = new NotebookDocument(null);
    await document_.initialize();
    document_.insertCell(1, "markdown");
    document_.insertCell(2, "code");
    editor = new JupyterNotebookEditor(document_);
    await editor._sourceEditorSetupPromise;
  });

  afterEach(() => {
    if (!editor._destroyed) editor.destroy();
    if (document_.refCount <= 0) document_.destroy();
  });

  function holdRevealFrames(t) {
    const queued = [];
    const waiting = [];
    const frames = editor.frames;
    const schedule = frames.schedule.bind(frames);
    t.mock.method(frames, "schedule", (request) => {
      if (!request.onCancel) return schedule(request);
      const run = () => {
        if (frames.pending.delete(request)) request.callback(0);
      };
      if (waiting.length) waiting.shift()(run);
      else queued.push(run);
    });
    return () =>
      queued.length
        ? Promise.resolve(queued.shift())
        : new Promise((resolve) => waiting.push(resolve));
  }

  it("activates the notebook through the workspace before addressing its cell", async (t) => {
    const pane = lumine.workspace.getActivePane();
    const open = t.mock.method(lumine.workspace, "open");
    const setActiveCell = editor.setActiveCell.bind(editor);
    t.mock.method(editor, "setActiveCell", (index) => {
      assert.equal(pane.getActiveItem(), editor);
      setActiveCell(index);
    });
    const nextFrame = holdRevealFrames(t);
    const reveal = editor.revealCell(2, undefined, { pane });
    const { signal } = editor.cellReveal;
    (await nextFrame())();
    (await nextFrame())();
    assert.equal(await reveal, true);
    assert.equal(editor.activeCellIndex, 2);
    assert.deepEqual(
      open.mock.calls.map((call) => call.arguments),
      [
        [
          editor,
          {
            searchAllPanes: true,
            pane,
            signal,
          },
        ],
      ],
    );

    assert.equal(await editor.revealCell(99), false);
    assert.equal(editor.activeCellIndex, 2);
    assert.equal(await editor.revealCell(-1), false);
    assert.equal(editor.activeCellIndex, 2);
    assert.equal(open.mock.callCount(), 1);
  });

  it("completes source-range navigation with a native cell editor", async (t) => {
    await lumine.workspace.open(editor);
    const cell = document_.cells[2];
    document_.updateCellSource(2, "first\nsecond\nthird");
    editor.view.setMode("edit");
    const cellEditor = editor.getCellEditorById(cell.id);
    assert.ok(cellEditor);
    const requested = t.mock.fn();
    const subscription = cellEditor.onDidRequestAutoscroll(requested);
    try {
      const range = [
        [1, 0],
        [1, 3],
      ];
      await editor.revealCellById(cell.id, range);
      assert.deepEqual(cellEditor.getSelectedBufferRange().serialize(), range);
      assert.deepEqual(
        requested.mock.calls.at(-1).arguments[0].options.mode,
        cellEditor.getScrollZone(),
      );
      assert.equal(
        requested.mock.calls.at(-1).arguments[0].options.reversed,
        cellEditor.getLastSelection().isReversed(),
      );
    } finally {
      subscription.dispose();
    }
  });

  it("keeps the original cell through ordinal shifts in both frames", async (t) => {
    await lumine.workspace.open(editor);
    const pane = lumine.workspace.paneForItem(editor);
    const cell = document_.getCell(2);
    document_.updateCellSource(2, "first\nsecond");
    const scroll = t.mock.method(editor.view, "scrollToCell");
    const nextFrame = holdRevealFrames(t);
    const reveal = editor.revealCell(2, { row: 1, column: 2 }, { pane });

    const first = await nextFrame();
    document_.moveCell(2, 0);
    first();
    const second = await nextFrame();
    assert.deepEqual(
      scroll.mock.calls.map((call) => call.arguments),
      [[0]],
    );
    document_.moveCell(0, 1);
    second();

    assert.equal(await reveal, true);
    assert.equal(editor.getActiveCell(), cell);
    assert.deepEqual(editor.getCellEditorById(cell.id).getCursorBufferPosition().toArray(), [1, 2]);
  });

  it("cancels the pending native placement when its caller aborts", async (t) => {
    await lumine.workspace.open(editor);
    const pane = lumine.workspace.paneForItem(editor);
    const cell = document_.getCell(2);
    document_.updateCellSource(2, "first\nsecond");
    editor.view.setMode("edit");
    const cellEditor = editor.getCellEditorById(cell.id);
    const cursor = t.mock.method(cellEditor, "setCursorBufferPosition");
    const focus = t.mock.method(lumine.views.getView(cellEditor), "focus");
    const controller = new AbortController();
    const nextFrame = holdRevealFrames(t);
    const reveal = editor.revealCell(2, { row: 1, column: 2 }, { pane, signal: controller.signal });
    (await nextFrame())();
    const placement = await nextFrame();
    cursor.mock.resetCalls();
    focus.mock.resetCalls();

    controller.abort();
    assert.equal(await reveal, false);
    placement();
    assert.equal(cursor.mock.callCount(), 0);
    assert.equal(focus.mock.callCount(), 0);
  });

  it("does not reveal into a pane that no longer owns the active notebook", async (t) => {
    await lumine.workspace.open(editor);
    const pane = lumine.workspace.paneForItem(editor);
    const otherPane = await pane.splitRight();
    const open = t.mock.method(lumine.workspace, "open");
    assert.equal(await editor.revealCell(2, undefined, { pane: otherPane }), false);
    assert.equal(open.mock.callCount(), 0);

    const scroll = t.mock.method(editor.view, "scrollToCell", () => {});
    const nextFrame = holdRevealFrames(t);
    const reveal = editor.revealCell(2, undefined, { pane });
    const scheduled = await nextFrame();
    await lumine.workspace.open(undefined, { pane });
    assert.equal(await reveal, false);
    scheduled();
    assert.equal(scroll.mock.callCount(), 0);
  });

  it("settles a pending source-range reveal when destroying the notebook", async (t) => {
    await lumine.workspace.open(editor);
    const scroll = t.mock.method(editor.view, "scrollToCell", () => {});
    const nextFrame = holdRevealFrames(t);
    const reveal = editor.revealCellById(document_.getCell(2).id, [
      [0, 0],
      [0, 0],
    ]);
    const scheduled = await nextFrame();

    editor.destroy();
    assert.equal(await reveal, false);
    scheduled();
    assert.equal(scroll.mock.callCount(), 0);
  });

  it("reveals a linter message through its cell and cell-relative position", (t) => {
    t.mock.method(editor, "revealCell", () => {});
    const message = {
      location: {
        file: null,
        cell: 3,
        position: { start: { row: 1, column: 2 }, end: { row: 1, column: 5 } },
        buffer: null,
      },
    };
    // Message ownership is not the question here; resolve the index directly.
    t.mock.method(editor, "getLinterMessageCellIndex", () => 2);

    editor.revealLinterMessage(message);

    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        editor.revealCell.mock.calls,
        [2, { row: 1, column: 2 }],
      ),
    );
  });

  it("activates the notebook through the workspace before revealing a navigation header", async (t) => {
    const open = t.mock.method(lumine.workspace, "open");
    const nextFrame = holdRevealFrames(t);
    const reveal = editor.revealNavigationHeader({ cellIndex: 1, cellRow: 0 });
    const frame = await nextFrame();

    await reveal;

    const [opened, options] = open.mock.calls.at(-1).arguments;
    assert.equal(opened, editor);
    assert.equal(options.searchAllPanes, true);
    assert.equal(options.signal.aborted, false);
    assert.equal(editor.activeCellIndex, 1);
    frame();
    await globalThis.conditionPromise(() => editor.cellReveal === null, "outline reveal completed");
  });

  it("reveals the retained heading's cell after insertions before the call and its queued frame", async (t) => {
    await lumine.workspace.open(editor);
    const cell = document_.getCell(1);
    document_.updateCellSource(1, "Introduction\n# Original heading");
    const [heading] = editor.getNavigationHeaders([]);
    assert.equal(heading.cellId, cell.id);
    const scroll = t.mock.method(editor.view, "scrollToCell");
    const nextFrame = holdRevealFrames(t);

    document_.insertCell(1, "code");
    editor.view.setMode("edit");
    const reveal = editor.revealNavigationHeader(heading);
    const frame = await nextFrame();
    await reveal;
    assert.equal(editor.getActiveCell(), cell);
    document_.insertCell(2, "code");
    scroll.mock.resetCalls();
    frame();
    await globalThis.conditionPromise(
      () => editor.cellReveal === null,
      "stable outline reveal completed",
    );

    assert.deepEqual(
      scroll.mock.calls.map((call) => call.arguments),
      [[3]],
    );
    assert.equal(editor.getActiveCell(), cell);
    assert.deepEqual(editor.getCellEditorById(cell.id).getCursorBufferPosition().toArray(), [1, 0]);
  });

  it("drops the queued outline frame when a newer heading takes over", async (t) => {
    await lumine.workspace.open(editor);
    document_.updateCellSource(1, "# Earlier");
    document_.insertCell(3, "markdown");
    document_.updateCellSource(3, "# Newer");
    const [earlier, newer] = editor.getNavigationHeaders([]);
    const scroll = t.mock.method(editor.view, "scrollToCell", () => {});
    const nextFrame = holdRevealFrames(t);
    editor.view.setMode("command");
    let reveal = editor.revealNavigationHeader(earlier);
    const previousFrame = await nextFrame();
    await reveal;
    const previousSignal = editor.cellReveal.signal;

    reveal = editor.revealNavigationHeader(newer);
    const currentFrame = await nextFrame();
    await reveal;
    assert.equal(previousSignal.aborted, true);
    assert.equal(editor.getActiveCell().id, newer.cellId);
    scroll.mock.resetCalls();
    previousFrame();
    assert.equal(scroll.mock.callCount(), 0);

    currentFrame();
    await globalThis.conditionPromise(
      () => editor.cellReveal === null,
      "newer outline reveal completed",
    );
    assert.deepEqual(
      scroll.mock.calls.map((call) => call.arguments),
      [[3]],
    );
    assert.equal(editor.view.getMode(), "command");
  });
});
