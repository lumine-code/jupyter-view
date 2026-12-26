const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");

function isCloseTo(actual, expected, precision = 2) {
  if (actual === null || expected === null) throw new TypeError("Expected numbers");
  if (Math.abs(expected) === Infinity) return actual === expected;
  const scale = 10 ** (precision + 1);
  return Math.round(Math.abs(expected - actual) * scale) <= (10 ** -precision / 2) * scale;
}
const etch = require("@lumine-code/etch");

describe("notebook action icons", () => {
  let view;
  let host;

  beforeEach(async () => {
    await lumine.packages.activatePackage("jupyter-view");
    const NotebookView = require("../../lib/notebook-view");
    view = new NotebookView({
      cells: [{ id: "code", type: "code", source: "", outputs: [] }],
      activeCellIndex: 0,
      editor: null,
    });
    etch.updateSync(view);
    host = document.createElement("div");
    host.className = "jupyter-view";
    host.appendChild(view.element);
    globalThis.attachToDOM(host);
    host.querySelector(".cell-actions").style.display = "flex";
  });

  afterEach(() => {
    view.destroy();
    host.remove();
  });

  it("centers toolbar and cell actions independently of the surrounding font metrics", () => {
    const buttons = [...host.querySelectorAll("button.jupyter-action-button")];
    assert.equal(buttons.length, 16);
    for (const font of ["10px/18px system-ui", "18px/32px monospace"]) {
      for (const button of buttons) {
        button.style.font = font;
        const icon = button.querySelector("svg");
        const rect = button.getBoundingClientRect();
        const ink = icon.querySelector("path").getBBox();
        const carrier = icon.getBoundingClientRect();
        assert.ok(
          Math.abs(carrier.x + carrier.width / 2 - rect.x - rect.width / 2) < 0.05,
          button.getAttribute("aria-label"),
        );
        assert.ok(
          Math.abs(carrier.y + carrier.height / 2 - rect.y - rect.height / 2) < 0.05,
          button.getAttribute("aria-label"),
        );
        assert.ok(ink.width > 0);
        assert.ok(ink.height > 0);
        assert.ok(ink.x >= 1);
        assert.ok(ink.y >= 1);
        assert.ok(ink.x + ink.width <= 15);
        assert.ok(ink.y + ink.height <= 15);
      }

      // This was the most visibly raised glyph. Check the drawn square,
      // rather than just its carrier, against the actual button center.
      const button = view.refs["editor-clearAllOutputs"];
      const path = button.querySelector("path");
      const box = path.getBBox();
      const center = new DOMPoint(box.x + box.width / 2, box.y + box.height / 2).matrixTransform(
        path.getScreenCTM(),
      );
      const rect = button.getBoundingClientRect();
      assert.ok(isCloseTo(center.x, rect.x + rect.width / 2, 1));
      assert.ok(isCloseTo(center.y, rect.y + rect.height / 2, 1));
    }
  });

  it("keeps accessible labels and dispatches clicks from the SVG exactly once", (t) => {
    const dispatch = t.mock.method(lumine.commands, "dispatch", () => {});
    for (const entry of view.commandButtons().filter(Boolean)) {
      const button = view.refs[`command-${entry[0]}`];
      assert.equal(button.getAttribute("aria-label"), entry[2]);
      assert.equal(button.querySelector("svg").getAttribute("aria-hidden"), "true");
      dispatch.mock.resetCalls();
      button.querySelector("path").dispatchEvent(new MouseEvent("click", { bubbles: true }));
      assert.deepEqual(
        dispatch.mock.calls.map((call) => call.arguments),
        [[view.element, entry[0]]],
      );
    }
    const editor = { clearAllOutputs: t.mock.fn() };
    view.update({ editor });
    etch.updateSync(view);
    view.refs["editor-clearAllOutputs"]
      .querySelector("path")
      .dispatchEvent(new MouseEvent("click", { bubbles: true }));
    assert.equal(editor.clearAllOutputs.mock.callCount(), 1);
  });
});
