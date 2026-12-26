const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const etch = require("@lumine-code/etch");
const NotebookView = require("../../lib/notebook-view");

describe("notebook horizontal overlay clearance", () => {
  let view, container, controller;

  afterEach(() => {
    const element = view?.element;
    view?.destroy();
    controller?.dispose();
    element?.remove();
  });

  async function mount({ scrollPastEnd = false, layout = "overlay" } = {}) {
    lumine.config.set("editor.scrollPastEnd", scrollPastEnd);
    const cells = Array.from({ length: 8 }, (_, index) => ({
      id: `row-${index}`,
      type: "raw",
      source: `Notebook row ${index}`,
      outputs: [],
      status: "idle",
    }));
    view = new NotebookView({ cells, activeCellIndex: 0, editor: null });
    etch.updateSync(view);
    view.element.style.cssText = "position:absolute;left:20px;top:20px;width:300px;height:240px";
    container = view.cellsContainer;
    container.dataset.scrollbarLayout = layout;
    container.style.cssText = "flex:none;width:300px;height:180px;padding:0;overflow:auto";
    for (const cell of view.cellViews.values())
      cell.element.style.cssText = "width:900px;height:60px;min-height:60px;overflow:hidden";
    globalThis.attachToDOM(view.element);
    controller = lumine.scrollbars.attach(container);
    view.applyScrollPastEnd();
    await settle((geometry) => geometry.layout === layout);
  }

  async function settle(condition = () => true) {
    let stableFrames = 0;
    await globalThis.waitForFrames(
      () => {
        const geometry = lumine.scrollbars.getGeometry(container);
        const manager = controller.manager;
        const stable =
          controller.publicGeometry &&
          geometry.scrollHeight === container.scrollHeight &&
          geometry.viewportHeight === container.clientHeight &&
          view._scrollEndInset === geometry.scrollEndInset &&
          !manager.pending &&
          !manager.writeRequest &&
          manager.dirty.size === 0 &&
          view._frames.pending.size === 0 &&
          condition(geometry);
        stableFrames = stable ? stableFrames + 1 : 0;
        return stableFrames >= 2;
      },
      { frames: 120, description: "settled notebook overlay geometry" },
    );
  }

  for (const smooth of [false, true]) {
    it(`stops a cell reveal before its first frame at the top with smooth scrolling ${smooth}`, async () => {
      lumine.config.set("editor.smoothScrolling", smooth);
      await mount();
      assert.equal(container.scrollTop, 0);
      view.scrollToCell(7);
      view.pageScroller.scroll(null, -1);
      await view.pageScroller.finished;
      await settle();
      assert.equal(container.scrollTop, 0);
    });

    it(`takes over a native cell reveal with smooth scrolling ${smooth}`, async () => {
      lumine.config.set("editor.smoothScrolling", smooth);
      await mount();
      view.scrollToCell(7);
      await globalThis.waitForFrames(() => container.scrollTop >= 80, {
        description: "last cell scrolling into view",
      });
      const target = container.scrollTop - view.scrollViewportHeight() / 4;
      view.pageScroller.scroll(null, -1);
      await view.pageScroller.finished;
      await settle();
      assert.ok(Math.abs(container.scrollTop - target) <= 1);
    });
  }

  for (const layout of ["overlay", "gutter"]) {
    it(`reveals the final cell above the ${layout} rail without scroll-past-end`, async (t) => {
      await mount({ layout });
      const nativeScroll = container.scrollTo.bind(container);
      t.mock.method(container, "scrollTo", (options) =>
        nativeScroll({ ...options, behavior: "instant" }),
      );
      view.scrollToCell(7);
      await globalThis.waitForFrames(() => container.scrollTo.mock.callCount() > 0, {
        description: "the notebook to issue its native cell reveal",
      });
      const last = view.cellViews.get("row-7").element;
      assert.ok(
        last.getBoundingClientRect().bottom <=
          controller.horizontal.element.getBoundingClientRect().top + 0.5,
      );
      assert.equal(
        view._scrollEndInset,
        layout === "overlay" ? controller.geometry.horizontalSize : 0,
      );
      assert.equal(
        view.scrollViewportHeight(),
        container.clientHeight - (layout === "overlay" ? controller.geometry.horizontalSize : 0),
      );
    });
  }

  it("does not rewrite scroll-past-end padding when the overlay reserve changes its content box", async (t) => {
    await mount({ scrollPastEnd: true });
    const apply = t.mock.method(view, "applyScrollPastEnd");
    for (const cell of view.cellViews.values()) cell.element.style.width = "200px";
    await settle((geometry) => geometry.scrollEndInset === 0);
    for (const cell of view.cellViews.values()) cell.element.style.width = "900px";
    await settle((geometry) => geometry.scrollEndInset === geometry.horizontalSize);
    assert.equal(apply.mock.callCount(), 0);
    assert.equal(
      parseFloat(getComputedStyle(container).paddingBottom),
      container.clientHeight - 50 + view._scrollEndInset,
    );
  });

  it("keeps the bottom position across a hidden tab and merges pending padding measurements", async (t) => {
    await mount({ scrollPastEnd: true, layout: "gutter" });
    container.scrollTop = container.scrollHeight;
    await settle();
    const top = container.scrollTop;
    const height = container.scrollHeight;
    const padding = container.style.paddingBottom;
    assert.ok(top > 0);
    const scroll = t.mock.fn();
    const subscription = view.onDidScroll(scroll);
    try {
      view.element.style.display = "none";
      const request = t.mock.method(view, "requestFrame");
      view.applyScrollPastEnd();
      view.applyScrollPastEnd();
      assert.equal(request.mock.callCount(), 1);
      await globalThis.waitForFrames(
        () => container.clientHeight === 0 && view._frames.pending.size === 0,
        {
          description: "the hidden notebook frame",
        },
      );
      assert.equal(container.style.paddingBottom, padding);
      view.element.style.display = "";
      assert.equal(container.scrollHeight, height);
      assert.equal(container.scrollTop, top);
      await settle();
      assert.equal(container.scrollTop, top);
      assert.equal(scroll.mock.callCount(), 0);
    } finally {
      subscription.dispose();
    }
  });

  it("does not restore disabled scroll-past-end padding from a scheduled frame", async () => {
    await mount({ scrollPastEnd: true, layout: "gutter" });
    view.applyScrollPastEnd();
    lumine.config.set("editor.scrollPastEnd", false);
    await settle();
    assert.equal(container.style.paddingBottom, "");
  });

  it("updates scroll-past-end for a native gutter's changing client height without double reserve", async () => {
    await mount({ scrollPastEnd: true, layout: "gutter" });
    assert.equal(
      parseFloat(getComputedStyle(container).paddingBottom),
      container.clientHeight - 50,
    );
    for (const cell of view.cellViews.values()) cell.element.style.width = "200px";
    await settle((geometry) => !geometry.canScrollHorizontally);
    assert.equal(
      parseFloat(getComputedStyle(container).paddingBottom),
      container.clientHeight - 50,
    );
    for (const cell of view.cellViews.values()) cell.element.style.width = "900px";
    await settle((geometry) => geometry.canScrollHorizontally);
    assert.equal(view._scrollEndInset, 0);
    assert.equal(
      parseFloat(getComputedStyle(container).paddingBottom),
      container.clientHeight - 50,
    );
  });
});
