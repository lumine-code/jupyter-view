const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const NotebookScrollmap = require("../../lib/integrations/scrollmap-integration");

const { normalizeLinterSeverity } = NotebookScrollmap;

// The notebook strip mirrors the linter hub's severity model, so it has to know
// every tier the hub can hand it -- a missing one would silently render as the
// wrong colour instead of failing.
describe("notebook scrollmap linter severities", () => {
  it("passes every severity of the hub model through unchanged", () => {
    assert.equal(normalizeLinterSeverity("error"), "error");
    assert.equal(normalizeLinterSeverity("warning"), "warning");
    assert.equal(normalizeLinterSeverity("info"), "info");
    assert.equal(normalizeLinterSeverity("hint"), "hint");
  });

  it("degrades an unknown severity to the neutral middle, never to error", () => {
    assert.equal(normalizeLinterSeverity("critical"), "info");
    assert.equal(normalizeLinterSeverity(undefined), "info");
    assert.equal(normalizeLinterSeverity(4), "info");
  });
});

describe("notebook scrollmap document geometry", () => {
  it("skips a queued measurement and marker writes while another tab covers the notebook", async (t) => {
    let hidden = false;
    const insertScrollmap = t.mock.fn(() => false);
    const setItems = t.mock.fn();
    const map = Object.assign(Object.create(NotebookScrollmap.prototype), {
      editor: {
        isPaneInactive: () => hidden,
        view: { pageScroller: { active: true, finished: new Promise(() => {}) } },
      },
      Simplemap: class {},
      scrollmap: { setItems },
      insertScrollmap,
      frame: null,
    });
    map.scheduleUpdate();
    hidden = true;
    await globalThis.waitForFrames(() => map.frame === null);
    assert.equal(insertScrollmap.mock.callCount(), 0);
    const header = { cellIndex: 0 };
    map.roots = [header];
    map.projection = { items: [], markerFor: new WeakMap([[header, {}]]) };
    map.updateVisibleMarkers([{ path: [0] }]);
    assert.equal(setItems.mock.callCount(), 0);
    map.scheduleUpdate();
    assert.equal(map.frame, null);
    hidden = false;
    map.scheduleUpdate();
    await globalThis.waitForFrames(() => insertScrollmap.mock.callCount() === 1);
  });

  it("reuses projected headings while scrolling and remeasures only after the current motion", async (t) => {
    const positions = [50, 100];
    const cells = positions.map((_, index) => ({ id: index }));
    const views = cells.map(({ id }) => ({
      contentDeferred: true,
      element: { getBoundingClientRect: t.mock.fn(() => ({ top: positions[id] })) },
    }));
    const container = {
      clientHeight: 200,
      scrollHeight: 500,
      scrollTop: 0,
      getBoundingClientRect: () => ({ top: 0 }),
    };
    const earlier = Promise.withResolvers();
    const latest = Promise.withResolvers();
    const pageScroller = { active: true, finished: earlier.promise };
    const child = { cellIndex: 1, level: 2, children: [] };
    const parent = { cellIndex: 0, level: 1, children: [child], stackCount: 1 };
    const publish = t.mock.fn((items) => items.map((item) => ({ ...item })));
    const map = Object.assign(Object.create(NotebookScrollmap.prototype), {
      editor: {
        document: { cells },
        view: {
          cellsContainer: container,
          pageScroller,
          getCellView: (id) => views[id],
        },
      },
      Simplemap: class {},
      scrollmap: { element: document.createElement("div"), setItems: publish },
      observedContainer: container,
      insertScrollmap: () => true,
      isEnabled: () => true,
      getThreshold: () => 0,
      getDepth: () => 0,
      roots: [parent],
      headers: [parent, child],
      linterMessages: [],
      frame: null,
    });
    map.update();
    child.visibility = 1;
    assert.ok(map.updateVisibleMarkers([{ path: [0, 0] }]));
    assert.equal(publish.mock.calls.at(-1).result[1].cls, "marker-jupyter-h2 visible");
    pageScroller.finished = latest.promise;
    parent.visibility = 1;
    assert.ok(map.updateVisibleMarkers([{ path: [0] }]));
    assert.equal(publish.mock.calls.at(-1).result[0].cls, "marker-jupyter-h1 visible current");
    earlier.resolve();
    await globalThis.flushMicrotasks();
    assert.equal(map.frame, null);
    for (const view of views) assert.equal(view.element.getBoundingClientRect.mock.callCount(), 1);
    positions[1] = 125;
    pageScroller.active = false;
    latest.resolve();
    await globalThis.waitForFrames(() => publish.mock.calls.at(-1).result[1].prc === 25);
    for (const view of views) assert.equal(view.element.getBoundingClientRect.mock.callCount(), 2);
  });

  it("updates classes between precision pulses and reads geometry once at rest", async (t) => {
    const motion = Promise.withResolvers();
    const header = { level: 2, visibility: 1, children: [] };
    const marker = { prc: 25 };
    const update = t.mock.fn();
    const publish = t.mock.fn();
    const map = Object.assign(Object.create(NotebookScrollmap.prototype), {
      editor: {
        view: {
          pageScroller: { active: false },
          cellViewport: { whenScrollEnds: () => motion.promise },
        },
      },
      scrollmap: { setItems: publish },
      frame: null,
      roots: [header],
      projection: { items: [marker], markerFor: new WeakMap([[header, marker]]) },
      update,
    });
    for (let i = 0; i < 4; i++) {
      header.visibility = i % 2;
      assert.ok(map.updateVisibleMarkers([{ path: [0] }]));
      assert.equal(marker.cls, i % 2 ? "marker-jupyter-h2 visible" : "marker-jupyter-h2");
    }
    assert.equal(publish.mock.callCount(), 4);
    assert.equal(update.mock.callCount(), 0);
    motion.resolve();
    await globalThis.waitForFrames(() => update.mock.callCount() > 0);
    assert.equal(update.mock.callCount(), 1);
  });

  it("does not project a deferred diagnostic from a detached retained editor", () => {
    const map = Object.create(NotebookScrollmap.prototype);
    const container = {
      scrollHeight: 500,
      scrollTop: 25,
      getBoundingClientRect: () => ({ top: 10 }),
    };
    const view = {
      contentDeferred: true,
      element: { getBoundingClientRect: () => ({ top: 85 }), offsetHeight: 50 },
      editorElement: {},
      editor: {
        getElement() {
          throw new Error("detached editor was queried");
        },
      },
    };
    map.editor = {
      document: { cells: [{ id: "cell" }] },
      view: { getCellView: () => view },
      getLinterMessageCellIndex: () => 0,
    };
    const marker = map.markerForLinterMessage({ severity: "error" }, container);
    assert.deepEqual(marker, { prc: 20, end: 30, cls: "left marker-linter error" });
  });

  it("stops measuring after exceeding the limit of valid markers across all sources", (t) => {
    const container = {
      clientHeight: 100,
      scrollHeight: 1000,
      scrollTop: 0,
      getBoundingClientRect: () => ({ top: 0 }),
    };
    const cells = Array.from({ length: 10 }, (_, i) => ({ id: String(i) }));
    const measure = t.mock.fn(() => ({ top: 100 }));
    const publish = t.mock.fn();
    let threshold = 2;
    let selected = [0, 1, 2, 3, 4, 5];
    const map = Object.assign(Object.create(NotebookScrollmap.prototype), {
      editor: {
        document: { cells },
        view: {
          cellsContainer: container,
          getCellView: () => ({ element: { offsetHeight: 10, getBoundingClientRect: measure } }),
          getSelectedCells: () => selected,
        },
      },
      Simplemap: class {},
      scrollmap: { element: document.createElement("div"), setItems: publish },
      observedContainer: container,
      insertScrollmap: () => true,
      isEnabled: () => true,
      getThreshold: () => threshold,
      getDepth: () => 2,
      headers: [{ level: 3, prc: 90 }, { level: 1 }, { level: 1, prc: 20 }, { level: 2, prc: 30 }],
      linterMessages: [{}, { prc: 5 }, { prc: 40 }],
      markerForHeader: t.mock.fn((header) => (header.prc ? { prc: header.prc } : null)),
      markerForLinterMessage: t.mock.fn((message) => (message.prc ? { prc: message.prc } : null)),
    });
    map.update();
    assert.equal(measure.mock.callCount(), 3);
    assert.equal(map.markerForHeader.mock.callCount(), 0);
    assert.deepEqual(publish.mock.calls.at(-1).arguments[0], []);
    assert.equal(map.layoutSnapshot, null);

    selected = [0];
    map.update();
    assert.equal(map.markerForHeader.mock.callCount(), 3);
    assert.equal(map.markerForLinterMessage.mock.callCount(), 0);
    assert.deepEqual(publish.mock.calls.at(-1).arguments[0], []);

    threshold = 5;
    map.update();
    assert.deepEqual(
      publish.mock.calls.at(-1).arguments[0].map((item) => item.prc),
      [5, 10, 20, 30, 40],
    );
    assert.equal(map.layoutSnapshot, null);
  });

  it("projects wrapped and folded buffer rows through the editor's block geometry", (t) => {
    const component = {
      pixelPositionAfterBlocksForRow: t.mock.fn((row) => row * 20 + (row >= 3 ? 80 : 0)),
      getLineHeight: () => 20,
    };
    const editor = {
      getElement: () => ({ component }),
      screenPositionForBufferPosition: t.mock.fn(([row, column]) => ({
        row: row === 4 ? 3 : column === Infinity ? 8 : 6,
      })),
    };
    assert.deepEqual(NotebookScrollmap.rowPixelRange(editor, 4, 5), { top: 140, bottom: 260 });
    assert.deepEqual(globalThis.callArgs(editor.screenPositionForBufferPosition), [
      [[4, 0]],
      [[5, Infinity]],
    ]);
    assert.equal(NotebookScrollmap.rowPixelRange(null, 0, 0), null);
  });

  it("queries each rendered cell once and measures the container once per marker snapshot", (t) => {
    const container = document.createElement("div");
    let scrollHeight = 400;
    Object.defineProperties(container, {
      scrollHeight: { get: () => scrollHeight },
      clientHeight: { value: 200 },
    });
    container.getBoundingClientRect = t.mock.fn(globalThis.mockResult.value({ top: 100 }));
    const cell = document.createElement("div");
    cell.innerHTML = '<div class="markdown-rendered"><h1>A</h1><h2>B</h2></div>';
    const headings = cell.querySelectorAll("h1,h2");
    headings[0].getBoundingClientRect = () => ({ top: 120 });
    let secondHeadingTop = 140;
    headings[1].getBoundingClientRect = () => ({ top: secondHeadingTop });
    const query = t.mock.method(cell, "querySelectorAll");
    const map = Object.create(NotebookScrollmap.prototype);
    map.editor = {
      document: { cells: [{ id: "cell" }] },
      view: { cellsContainer: container, getCellView: () => ({ element: cell }) },
    };
    map.headers = [
      { cellIndex: 0, level: 1 },
      { cellIndex: 0, level: 2 },
    ];
    map.headerIndexes = new WeakMap(map.headers.map((header, index) => [header, index]));
    map.linterMessages = [];
    map.Simplemap = class {};
    map.scrollmap = {
      element: document.createElement("div"),
      setItems: t.mock.fn(),
    };
    map.observedContainer = container;
    t.mock.method(map, "insertScrollmap", () => true);
    t.mock.method(map, "isEnabled", () => true);
    t.mock.method(map, "getDepth", () => 0);
    t.mock.method(map, "getThreshold", () => 0);
    t.mock.method(
      lumine.scrollbars,
      "getGeometry",
      globalThis.mockResult.value({
        scrollHeight: 400,
        viewportHeight: 200,
      }),
    );
    map.update();
    assert.equal(query.mock.callCount(), 1);
    assert.equal(container.getBoundingClientRect.mock.callCount(), 1);
    assert.deepEqual(
      map.scrollmap.setItems.mock.calls.at(-1).arguments[0].map((item) => item.prc),
      [5, 10],
    );

    // Narrowing the notebook rewraps its content before the shared scrollbar
    // publishes a new scroll height.
    scrollHeight = 640;
    secondHeadingTop = 260;
    map.update();
    assert.deepEqual(
      map.scrollmap.setItems.mock.calls.at(-1).arguments[0].map((item) => item.prc),
      [3.125, 25],
    );
    assert.equal(query.mock.callCount(), 2);
    assert.equal(container.getBoundingClientRect.mock.callCount(), 2);
  });
});
