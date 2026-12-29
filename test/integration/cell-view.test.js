const { describe, it, afterEach, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const etch = require("@lumine-code/etch");
const CellView = require("../../lib/cells/cell-view");

// The cell view kept a cache of its own DOM nodes and a copy of every value it
// had rendered, so an update could patch only what changed. Etch's diff does
// that, and the caches are gone — but the embedded TextEditor still must not be
// rebuilt by a render, because it carries the buffer, the cursor and the
// selection. These specs pin that, and the markdown round trip that decides
// whether the editor exists at all.

const flush = (view) => etch.updateSync(view);

function makeCell(overrides = {}) {
  return {
    id: "cell-1",
    type: "code",
    source: "print('hi')",
    outputs: [],
    executionCount: null,
    status: "idle",
    ...overrides,
  };
}

function mount(cell, props = {}) {
  const view = new CellView({
    cell,
    index: 0,
    active: false,
    selected: false,
    mode: "command",
    editor: null,
    notebookView: null,
    notebookLanguage: "python",
    cellSourceRevision: 0,
    ...props,
  });
  flush(view);
  return view;
}

describe("cell view", () => {
  let view;

  it("keeps syntax paint out of source dirty state and source notifications", async (t) => {
    await lumine.packages.activatePackage("language-python");
    const onSourceChange = t.mock.fn();
    view = mount(makeCell(), { onSourceChange });
    await view.editor.whenGrammarSettled();
    const buffer = view.editor.getBuffer();
    await buffer.getLanguageMode().refresh?.();
    buffer.getLanguageMode().emitter.emit("did-change-highlighting", buffer.getRange());
    assert.equal(view._editorIsDirty, false);
    assert.equal(view._localChangeSourceRevision, null);
    assert.equal(onSourceChange.mock.callCount(), 0);
    view.update({ cell: makeCell({ source: "external = 2" }), cellSourceRevision: 1 });
    flush(view);
    assert.equal(view.editor.getText(), "external = 2");
    view.editor.insertText("# ");
    assert.equal(view._editorIsDirty, true);
  });

  afterEach(() => {
    view?.destroy();
    view = null;
  });

  it("renders a code cell with an editor holding the source", () => {
    view = mount(makeCell());

    assert.equal(view.element.classList.contains("jupyter-cell-code"), true);
    assert.ok(view.editor);
    assert.equal(view.editor.getText(), "print('hi')");
    assert.ok(view.element.querySelector("lumine-text-editor.jupyter-cell-editor"));
  });

  it("scrolls the notebook only when its editor requests a reveal", (t) => {
    const notebookView = { scrollToEditorRange: t.mock.fn() };
    view = mount(makeCell(), { notebookView });
    notebookView.scrollToEditorRange.mock.resetCalls();

    view.editor.setCursorBufferPosition([0, 3], { autoscroll: false });
    assert.equal(notebookView.scrollToEditorRange.mock.callCount(), 0);

    view.editor.scrollToCursorPosition({ mode: [25, 75] });
    assert.equal(notebookView.scrollToEditorRange.mock.callCount(), 1);
    const [index, editor, request] = notebookView.scrollToEditorRange.mock.calls.at(-1).arguments;
    assert.equal(index, 0);
    assert.equal(editor, view.editor);
    assert.deepEqual(request.options.mode, [25, 75]);
    assert.deepEqual(request.screenRange.start.toArray(), [0, 3]);
  });

  it("uses Python when the document IPython grammar is unavailable", async () => {
    await lumine.packages.activatePackage("language-python");
    await lumine.packages.activatePackage("language-ipython");
    const ipython = lumine.grammars.grammarForScopeName("source.python.ipy");
    assert.notEqual(ipython, undefined);

    lumine.grammars.removeGrammar(ipython);
    try {
      view = mount(makeCell());
      assert.equal(view.editor.getGrammar().scopeName, "source.python");
    } finally {
      lumine.grammars.addGrammar(ipython);
    }
  });

  it("uses Python when the document IPython grammar is available", async () => {
    await lumine.packages.activatePackage("language-python");
    await lumine.packages.activatePackage("language-ipython");
    view = mount(makeCell());
    assert.equal(view.editor.getGrammar().scopeName, "source.python");
  });

  it("renders markdown instead of an editor when it is not being edited", () => {
    view = mount(makeCell({ type: "markdown", source: "# Head" }));

    assert.equal(view.editor, null);
    const rendered = view.element.querySelector(".markdown-rendered");
    assert.ok(rendered);
    assert.ok(rendered.innerHTML.includes("<h1>"));
  });

  it("typesets math in rendered Markdown and keeps code literal", async () => {
    view = mount(makeCell({ type: "markdown", source: "Area $\\pi r^2$ and `$x$`." }));
    const body = view.element.querySelector(".markdown-rendered");
    await globalThis.conditionPromise(
      () => body.querySelector(".lumine-math-inline svg path"),
      "render the formula in the Markdown cell",
      30000,
    );
    assert.equal(body.querySelectorAll("svg").length, 1);
    assert.equal(body.querySelector("code").textContent, "$x$");
    assert.equal(body.querySelector("[data-mjx-error]"), null);
  });

  it("retires stale math on edits and reuses the result on unrelated updates", async (t) => {
    const requests = [];
    t.mock.method(lumine.tools.markdown, "renderAsync", (source, { signal, math }) => {
      const request = Promise.withResolvers();
      requests.push({ ...request, signal, source, math });
      return request.promise;
    });
    const cell = makeCell({ type: "markdown", source: "$x$ <script>bad()</script>" });
    view = mount(cell);
    assert.equal(view.element.querySelector("script"), null);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].math, true);

    cell.source = "$y$";
    view.update({ cell }, { sync: true });
    assert.equal(requests[0].signal.aborted, true);
    assert.equal(requests[1].source, "$y$");
    requests[1].resolve("<strong>current</strong>");
    await globalThis.waitForFrames(() => view.element.querySelector(".markdown-rendered strong"));
    const current = view.element.querySelector(".markdown-rendered strong");
    requests[0].resolve("<strong>stale</strong>");
    await globalThis.flushMicrotasks(4);
    view.update({ cell, selected: true }, { sync: true });
    assert.equal(requests.length, 2);
    assert.equal(view.element.querySelector(".markdown-rendered strong"), current);
    assert.equal(current.textContent, "current");

    cell.source = "$z$";
    view.update({ cell }, { sync: true });
    view.update({ cell, active: true, mode: "edit" }, { sync: true });
    assert.equal(requests[2].signal.aborted, true);
    requests[2].resolve("<strong>late</strong>");
    await globalThis.flushMicrotasks(4);
    assert.equal(view.editor.getText(), "$z$");
    assert.equal(view.element.querySelector(".markdown-rendered"), null);
  });

  it("defers offscreen math and retires requests on deferral and destruction", async (t) => {
    const requests = [];
    t.mock.method(lumine.tools.markdown, "renderAsync", (_source, { signal }) => {
      const request = Promise.withResolvers();
      requests.push({ ...request, signal });
      return request.promise;
    });
    const cell = makeCell({ type: "markdown", source: "$x$" });
    const notebookView = {
      cellViewport: { watch() {}, forget() {} },
      isCellDragging: () => false,
    };
    view = mount(cell, { deferContent: true, notebookView });
    assert.equal(requests.length, 0);
    view.materialize({ fromViewport: true });
    assert.equal(requests.length, 1);
    view.defer(100);
    assert.equal(requests[0].signal.aborted, true);
    view.materialize({ fromViewport: true });
    assert.equal(requests.length, 2);
    await view.destroy();
    view = null;
    assert.equal(requests[1].signal.aborted, true);
    for (const request of requests) request.resolve("<strong>late</strong>");
    await globalThis.flushMicrotasks(4);
  });

  it("releases completed math while deferred or hidden and restores the full source", async (t) => {
    const render = t.mock.method(
      lumine.tools.markdown,
      "renderAsync",
      async () => '<svg width="100" height="120"><path d="M0 0 L10 10"></path></svg>',
    );
    const cell = makeCell({
      type: "markdown",
      source: "$x$ <b>literal</b> " + "x".repeat(3000) + "$y$",
    });
    const notebookView = {
      cellViewport: { watch() {}, forget() {} },
      isCellDragging: () => false,
    };
    view = mount(cell, { deferContent: true, notebookView });
    globalThis.attachToDOM(view.element);
    const body = view.element.querySelector(".markdown-rendered");
    const checkPlaceholder = () => {
      assert.equal(body.querySelector("svg, b"), null);
      assert.equal(body.textContent, cell.source.slice(0, 2048));
    };
    view.materialize({ fromViewport: true });
    await globalThis.waitForFrames(() => body.querySelector("svg"));
    const height = view.element.getBoundingClientRect().height;
    view.defer(height);
    checkPlaceholder();
    assert.ok(Math.abs(view.element.getBoundingClientRect().height - height) <= 1);
    view.materialize({ fromViewport: true });
    await globalThis.waitForFrames(() => body.querySelector("svg"));
    cell.inputVisible = false;
    view.update({ cell }, { sync: true });
    checkPlaceholder();
    cell.inputVisible = true;
    view.update({ cell }, { sync: true });
    await globalThis.waitForFrames(() => body.querySelector("svg"));
    assert.equal(render.mock.callCount(), 3);
    for (const call of render.mock.calls) assert.equal(call.arguments[0], cell.source);
  });

  it("switches between a pending formula and the editor across the rich source limit", async (t) => {
    const result = Promise.withResolvers();
    const render = t.mock.method(lumine.tools.markdown, "renderAsync", () => result.promise);
    const cell = makeCell({ type: "markdown", source: "$x$" });
    view = mount(cell);
    const { signal } = render.mock.calls[0].arguments[1];
    cell.source = ("x".repeat(1024) + "\n").repeat(1024);
    view.update({ cell }, { sync: true });
    assert.equal(signal.aborted, true);
    assert.equal(view.editor?.getBuffer().getLength(), cell.source.length);
    assert.equal(view.element.querySelector(".markdown-rendered"), null);
    cell.source = "# Small again";
    view.update({ cell }, { sync: true });
    result.resolve("<strong>late</strong>");
    await globalThis.flushMicrotasks(4);
    assert.equal(view.editor, null);
    assert.equal(view.element.querySelector(".markdown-rendered h1").textContent, "Small again");
  });

  it("swaps markdown for an editor on edit, and back again", () => {
    view = mount(makeCell({ type: "markdown", source: "# Head" }));
    assert.ok(view.element.querySelector(".markdown-rendered"));

    view.update({ cell: view.props.cell, active: true, mode: "edit" });
    flush(view);

    assert.ok(view.editor);
    assert.ok(!view.element.querySelector(".markdown-rendered"));

    view.update({ cell: view.props.cell, active: true, mode: "command" });
    flush(view);

    assert.equal(view.editor, null);
    assert.ok(view.element.querySelector(".markdown-rendered"));
  });

  it("keeps the same editor across an unrelated update", () => {
    view = mount(makeCell());
    const editor = view.editor;
    const element = view.editorElement;
    view.editor.setCursorBufferPosition([0, 5]);

    // A status change is not a reason to rebuild the editor.
    view.update({ cell: makeCell({ status: "running" }), index: 0 });
    flush(view);

    assert.equal(view.editor, editor);
    assert.equal(view.editorElement, element);
    assert.equal(view.editor.getCursorBufferPosition().column, 5);
    assert.ok(element.parentNode);
  });

  it("shows the execution count, and a marker while running", () => {
    view = mount(makeCell({ executionCount: 7 }));
    assert.equal(view.element.querySelector(".execution-count").textContent, "[7]");

    view.update({ cell: makeCell({ executionCount: 7, status: "running" }) });
    flush(view);

    assert.equal(view.element.querySelector(".execution-count").textContent, "[*]");
    assert.equal(view.element.classList.contains("running"), true);
    assert.equal(view.element.querySelector(".cell-gutter").classList.contains("running"), true);
  });

  it("numbers the cell from its index", () => {
    view = mount(makeCell(), { index: 4 });
    assert.equal(view.element.querySelector(".cell-number").textContent, "5");

    view.update({ cell: view.props.cell, index: 9 });
    flush(view);

    assert.equal(view.element.querySelector(".cell-number").textContent, "10");
  });

  it("renders displayable outputs and skips protocol ones", () => {
    view = mount(
      makeCell({
        outputs: [
          { output_type: "stream", name: "stdout", text: "shown" },
          { output_type: "status", execution_state: "idle" },
        ],
      }),
    );

    assert.equal(view.element.querySelectorAll(".jupyter-output").length, 1);
    assert.ok(view.element.textContent.includes("shown"));
  });

  it("drops the output container when the outputs go", () => {
    view = mount(makeCell({ outputs: [{ output_type: "stream", name: "stdout", text: "x" }] }));
    assert.ok(view.element.querySelector(".cell-output-container"));

    view.update({ cell: makeCell({ outputs: [] }) });
    flush(view);

    assert.ok(!view.element.querySelector(".cell-output-container"));
  });

  it("hides the input when the cell asks it to", () => {
    view = mount(makeCell({ inputVisible: false }));
    assert.equal(view.element.querySelector(".cell-input").style.display, "none");

    view.update({ cell: makeCell({ inputVisible: true }) });
    flush(view);

    assert.equal(view.element.querySelector(".cell-input").style.display, "");
  });

  it("takes an external source change into the editor", () => {
    view = mount(makeCell());

    view.update({ cell: makeCell({ source: "changed elsewhere" }) });
    flush(view);

    assert.equal(view.editor.getText(), "changed elsewhere");
  });

  it("acknowledges a local source echo without changing the buffer again", () => {
    view = mount(makeCell());
    view.editor.setText("changed locally");
    const changes = [];
    const subscription = view.editor.getBuffer().onDidChange((event) => changes.push(event));
    try {
      view.update({ cell: makeCell({ source: "changed locally" }), cellSourceRevision: 1 });
      flush(view);
      assert.equal(changes.length, 0);
      assert.equal(view.editor.getText(), "changed locally");
      assert.equal(view._editorIsDirty, false);
    } finally {
      subscription.dispose();
    }
  });

  it("applies only the changed text from another source editor", () => {
    view = mount(makeCell({ source: "value = 1\nother = 2\n" }));
    view.editor.setCursorBufferPosition([1, 5]);
    const changes = [];
    const subscription = view.editor
      .getBuffer()
      .onDidChange((event) => changes.push(...event.changes));
    try {
      view.update({ cell: makeCell({ source: "value = 3\nother = 2\n" }), cellSourceRevision: 1 });
      flush(view);
      assert.equal(changes.length, 1);
      assert.equal(changes[0].oldText, "1");
      assert.equal(changes[0].newText, "3");
      assert.deepEqual(view.editor.getCursorBufferPosition().toArray(), [1, 5]);
    } finally {
      subscription.dispose();
    }
  });

  it("publishes a local edit made immediately after a remote source update", async (t) => {
    const onSourceChange = t.mock.fn();
    view = mount(makeCell({ source: "value = 1\n" }), { onSourceChange });
    view.update({ cell: makeCell({ source: "value = 2\n" }), cellSourceRevision: 1 });
    const stopped = new Promise((resolve) => {
      const subscription = view.editor.onDidStopChanging(() => {
        subscription.dispose();
        resolve();
      });
    });
    view.editor.setTextInBufferRange(
      [
        [0, 8],
        [0, 9],
      ],
      "3",
    );
    await stopped;
    assert.equal(onSourceChange.mock.callCount(), 1);
    assert.equal(onSourceChange.mock.calls.at(-1).arguments[0].toString(), "value = 3\n");
  });

  it("offers run, clear and delete on a code cell, delete alone otherwise", () => {
    view = mount(makeCell());
    assert.equal(view.element.querySelectorAll(".cell-actions button").length, 3);
    view.destroy();

    view = mount(makeCell({ type: "markdown", source: "text" }));
    assert.equal(view.element.querySelectorAll(".cell-actions button").length, 1);
  });

  it("destroys its editor with itself", () => {
    view = mount(makeCell());
    const editor = view.editor;

    view.destroy();
    view = null;

    assert.equal(editor.isDestroyed(), true);
  });

  describe("cell grammar overrides", () => {
    beforeEach(async () => {
      await lumine.packages.activatePackage("language-python");
      await lumine.packages.activatePackage("language-ipython");
      await lumine.packages.activatePackage("language-json");
    });

    const jsonGrammar = () => lumine.grammars.grammarForScopeName("source.json");

    it("applies the cell's own language over the notebook's", () => {
      view = mount(makeCell({ metadata: { vscode: { languageId: "json" } } }));
      assert.equal(view.editor.getGrammar().scopeName, "source.json");
    });

    it("records a grammar assigned from outside as the cell's language", (t) => {
      const onLanguageChange = t.mock.fn();
      view = mount(makeCell(), { onLanguageChange });
      assert.equal(view.editor.getGrammar().scopeName, "source.python");

      // What the grammar selector does on confirm.
      lumine.grammars.assignGrammar(view.editor, jsonGrammar());

      globalThis.assertCalledWith(onLanguageChange, "json");
      assert.equal(view.editor.getGrammar().scopeName, "source.json");
    });

    it("clears the cell's language when its default grammar is picked", (t) => {
      const onLanguageChange = t.mock.fn();
      view = mount(makeCell({ metadata: { vscode: { languageId: "json" } } }), {
        onLanguageChange,
      });
      assert.equal(view.editor.getGrammar().scopeName, "source.json");

      lumine.grammars.assignGrammar(
        view.editor,
        lumine.grammars.grammarForScopeName("source.python"),
      );

      globalThis.assertCalledWith(onLanguageChange, null);
    });

    it("returns to the notebook grammar on Auto Detect", (t) => {
      const cell = makeCell();
      // Mimic the notebook pipeline: the callback lands in the cell metadata.
      const onLanguageChange = t.mock.fn((languageId) => {
        cell.metadata = languageId ? { vscode: { languageId } } : {};
      });
      view = mount(cell, { onLanguageChange });

      lumine.grammars.assignGrammar(view.editor, jsonGrammar());
      assert.equal(view.editor.getGrammar().scopeName, "source.json");

      // What the grammar selector does on "Auto Detect".
      lumine.grammars.autoAssignLanguageMode(view.editor.getBuffer());

      globalThis.assertCalledWith(onLanguageChange, null);
      assert.equal(view.editor.getGrammar().scopeName, "source.python");
    });

    it("keeps the picked grammar across a markdown render flip", () => {
      const cell = makeCell({
        type: "markdown",
        source: "# Head",
        metadata: { vscode: { languageId: "json" } },
      });
      view = mount(cell, { active: true, mode: "edit" });
      assert.equal(view.editor.getGrammar().scopeName, "source.json");

      view.update({ cell, active: true, mode: "command" });
      flush(view);
      assert.equal(view.editor, null);

      view.update({ cell, active: true, mode: "edit" });
      flush(view);
      assert.equal(view.editor.getGrammar().scopeName, "source.json");
    });
  });
});
