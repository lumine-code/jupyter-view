const NotebookDocument = require("../lib/notebook-document");
const JupyterNotebookEditor = require("../lib/jupyter-notebook-editor");

describe("JupyterNotebookEditor.revealCell", () => {
  let document_;
  let editor;

  beforeEach(async () => {
    jasmine.useRealClock();
    jasmine.attachToDOM(lumine.workspace.getElement());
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

  function holdRevealFrames() {
    const queued = [];
    const waiting = [];
    const frames = editor.frames;
    const schedule = frames.schedule.bind(frames);
    spyOn(frames, "schedule").and.callFake((request) => {
      if (!request.onCancel) return schedule(request);
      request.window = editor.getElement().ownerDocument.defaultView;
      request.frame = 0;
      request.cancel = () => {};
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

  it("activates the notebook through the workspace before addressing its cell", async () => {
    const pane = lumine.workspace.getActivePane();
    const open = spyOn(lumine.workspace, "open").and.callThrough();
    const setActiveCell = editor.setActiveCell.bind(editor);
    spyOn(editor, "setActiveCell").and.callFake((index) => {
      expect(pane.getActiveItem()).toBe(editor);
      setActiveCell(index);
    });
    const nextFrame = holdRevealFrames();
    const reveal = editor.revealCell(2, undefined, { pane });
    const { signal } = editor.cellReveal;
    (await nextFrame())();
    (await nextFrame())();
    expect(await reveal).toBe(true);
    expect(editor.activeCellIndex).toBe(2);
    expect(open).toHaveBeenCalledOnceWith(editor, {
      searchAllPanes: true,
      pane,
      signal,
    });

    expect(await editor.revealCell(99)).toBe(false);
    expect(editor.activeCellIndex).toBe(2);
    expect(await editor.revealCell(-1)).toBe(false);
    expect(editor.activeCellIndex).toBe(2);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("completes source-range navigation with a native cell editor", async () => {
    await lumine.workspace.open(editor);
    const cell = document_.cells[2];
    document_.updateCellSource(2, "first\nsecond\nthird");
    editor.view.setMode("edit");
    const cellEditor = editor.getCellEditorById(cell.id);
    expect(cellEditor).toBeTruthy();
    const requested = jasmine.createSpy("native cell reveal");
    const subscription = cellEditor.onDidRequestAutoscroll(requested);
    try {
      const range = [
        [1, 0],
        [1, 3],
      ];
      await editor.revealCellById(cell.id, range);
      expect(cellEditor.getSelectedBufferRange().serialize()).toEqual(range);
      expect(requested.calls.mostRecent().args[0].options.mode).toEqual(cellEditor.getScrollZone());
      expect(requested.calls.mostRecent().args[0].options.reversed).toBe(
        cellEditor.getLastSelection().isReversed(),
      );
    } finally {
      subscription.dispose();
    }
  });

  it("keeps the original cell through ordinal shifts in both frames", async () => {
    await lumine.workspace.open(editor);
    const pane = lumine.workspace.paneForItem(editor);
    const cell = document_.getCell(2);
    document_.updateCellSource(2, "first\nsecond");
    const scroll = spyOn(editor.view, "scrollToCell").and.callThrough();
    const nextFrame = holdRevealFrames();
    const reveal = editor.revealCell(2, { row: 1, column: 2 }, { pane });

    const first = await nextFrame();
    document_.moveCell(2, 0);
    first();
    const second = await nextFrame();
    expect(scroll).toHaveBeenCalledOnceWith(0);
    document_.moveCell(0, 1);
    second();

    expect(await reveal).toBe(true);
    expect(editor.getActiveCell()).toBe(cell);
    expect(editor.getCellEditorById(cell.id).getCursorBufferPosition().toArray()).toEqual([1, 2]);
  });

  it("cancels the pending native placement when its caller aborts", async () => {
    await lumine.workspace.open(editor);
    const pane = lumine.workspace.paneForItem(editor);
    const cell = document_.getCell(2);
    document_.updateCellSource(2, "first\nsecond");
    editor.view.setMode("edit");
    const cellEditor = editor.getCellEditorById(cell.id);
    const cursor = spyOn(cellEditor, "setCursorBufferPosition").and.callThrough();
    const focus = spyOn(lumine.views.getView(cellEditor), "focus").and.callThrough();
    const controller = new AbortController();
    const nextFrame = holdRevealFrames();
    const reveal = editor.revealCell(2, { row: 1, column: 2 }, { pane, signal: controller.signal });
    (await nextFrame())();
    const placement = await nextFrame();
    cursor.calls.reset();
    focus.calls.reset();

    controller.abort();
    expect(await reveal).toBe(false);
    placement();
    expect(cursor).not.toHaveBeenCalled();
    expect(focus).not.toHaveBeenCalled();
  });

  it("does not reveal into a pane that no longer owns the active notebook", async () => {
    await lumine.workspace.open(editor);
    const pane = lumine.workspace.paneForItem(editor);
    const otherPane = await pane.splitRight();
    const open = spyOn(lumine.workspace, "open").and.callThrough();
    expect(await editor.revealCell(2, undefined, { pane: otherPane })).toBe(false);
    expect(open).not.toHaveBeenCalled();

    const scroll = spyOn(editor.view, "scrollToCell");
    const nextFrame = holdRevealFrames();
    const reveal = editor.revealCell(2, undefined, { pane });
    const scheduled = await nextFrame();
    await lumine.workspace.open(undefined, { pane });
    expect(await reveal).toBe(false);
    scheduled();
    expect(scroll).not.toHaveBeenCalled();
  });

  it("settles a pending source-range reveal when destroying the notebook", async () => {
    await lumine.workspace.open(editor);
    const scroll = spyOn(editor.view, "scrollToCell");
    const nextFrame = holdRevealFrames();
    const reveal = editor.revealCellById(document_.getCell(2).id, [
      [0, 0],
      [0, 0],
    ]);
    const scheduled = await nextFrame();

    editor.destroy();
    expect(await reveal).toBe(false);
    scheduled();
    expect(scroll).not.toHaveBeenCalled();
  });

  it("reveals a linter message through its cell and cell-relative position", () => {
    spyOn(editor, "revealCell");
    const message = {
      location: {
        file: null,
        cell: 3,
        position: { start: { row: 1, column: 2 }, end: { row: 1, column: 5 } },
        buffer: null,
      },
    };
    // Message ownership is not the question here; resolve the index directly.
    spyOn(editor, "getLinterMessageCellIndex").and.returnValue(2);

    editor.revealLinterMessage(message);

    expect(editor.revealCell).toHaveBeenCalledWith(2, { row: 1, column: 2 });
  });

  it("activates the notebook through the workspace before revealing a navigation header", async () => {
    const open = spyOn(lumine.workspace, "open").and.callThrough();
    const nextFrame = holdRevealFrames();
    const reveal = editor.revealNavigationHeader({ cellIndex: 1, cellRow: 0 });
    const frame = await nextFrame();

    await reveal;

    const [opened, options] = open.calls.mostRecent().args;
    expect(opened).toBe(editor);
    expect(options.searchAllPanes).toBe(true);
    expect(options.signal.aborted).toBe(false);
    expect(editor.activeCellIndex).toBe(1);
    frame();
    await globalThis.conditionPromise(() => editor.cellReveal === null, "outline reveal completed");
  });

  it("reveals the retained heading's cell after insertions before the call and its queued frame", async () => {
    await lumine.workspace.open(editor);
    const cell = document_.getCell(1);
    document_.updateCellSource(1, "Introduction\n# Original heading");
    const [heading] = editor.getNavigationHeaders([]);
    expect(heading.cellId).toBe(cell.id);
    const scroll = spyOn(editor.view, "scrollToCell").and.callThrough();
    const nextFrame = holdRevealFrames();

    document_.insertCell(1, "code");
    editor.view.setMode("edit");
    const reveal = editor.revealNavigationHeader(heading);
    const frame = await nextFrame();
    await reveal;
    expect(editor.getActiveCell()).toBe(cell);
    document_.insertCell(2, "code");
    scroll.calls.reset();
    frame();
    await globalThis.conditionPromise(
      () => editor.cellReveal === null,
      "stable outline reveal completed",
    );

    expect(scroll).toHaveBeenCalledOnceWith(3);
    expect(editor.getActiveCell()).toBe(cell);
    expect(editor.getCellEditorById(cell.id).getCursorBufferPosition().toArray()).toEqual([1, 0]);
  });

  it("drops the queued outline frame when a newer heading takes over", async () => {
    await lumine.workspace.open(editor);
    document_.updateCellSource(1, "# Earlier");
    document_.insertCell(3, "markdown");
    document_.updateCellSource(3, "# Newer");
    const [earlier, newer] = editor.getNavigationHeaders([]);
    const scroll = spyOn(editor.view, "scrollToCell");
    const nextFrame = holdRevealFrames();
    editor.view.setMode("command");
    let reveal = editor.revealNavigationHeader(earlier);
    const previousFrame = await nextFrame();
    await reveal;
    const previousSignal = editor.cellReveal.signal;

    reveal = editor.revealNavigationHeader(newer);
    const currentFrame = await nextFrame();
    await reveal;
    expect(previousSignal.aborted).toBe(true);
    expect(editor.getActiveCell().id).toBe(newer.cellId);
    scroll.calls.reset();
    previousFrame();
    expect(scroll).not.toHaveBeenCalled();

    currentFrame();
    await globalThis.conditionPromise(
      () => editor.cellReveal === null,
      "newer outline reveal completed",
    );
    expect(scroll).toHaveBeenCalledOnceWith(3);
    expect(editor.view.getMode()).toBe("command");
  });
});
