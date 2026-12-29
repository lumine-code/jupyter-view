const { describe, afterEach, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const etch = require("@lumine-code/etch");
const OutputView = require("../../lib/output/output-view");
const outputRenderer = require("../../lib/output-renderer");
const navigation = require("../../lib/output/traceback-navigation");

// Rendering lives in jupyter-repl now, behind the `jupyter.output` service:
// one implementation for the whole family, exercised by that package's own
// specs. What this file pins is the seam — outputs go through the service
// when it is there, the built-in fallback keeps a notebook readable when it
// is not, and a mounted view crosses between the two without being rebuilt.

const flush = (view) => etch.updateSync(view);

function mount(outputs, maxHeight = 0) {
  const view = new OutputView({ outputs, maxHeight });
  flush(view);
  return view;
}

// The stand-in offers exactly what the view touches: normalizeOutput and
// renderDisplay. Rendering a marker element per call keeps the assertions
// about routing, not about jupyter-repl's markup.
function fakeService() {
  return {
    calls: [],
    normalizeOutput(output) {
      return { ...output, _normalized: true };
    },
    renderDisplay(output) {
      this.calls.push(output);
      return etch.dom("div", { className: "service-rendered" }, output.output_type);
    },
  };
}

describe("output view", () => {
  let view, renderer;

  function setRenderer(service) {
    renderer?.dispose();
    renderer = service ? outputRenderer.consume(service) : null;
  }

  afterEach(() => {
    view?.destroy();
    view = null;
    setRenderer(null);
  });

  it("preserves oversized stored output without joining it or entering a renderer", (t) => {
    const text = Array(800).fill("x".repeat(32768));
    text.join = t.mock.fn(() => {
      throw new Error("Whole output allocation");
    });
    const service = fakeService();
    setRenderer(service);
    const output = { output_type: "stream", text };
    view = mount([output]);
    assert.ok(view.element.textContent.includes("complete stored data is preserved"));
    assert.equal(service.calls.length, 0);
    assert.equal(text.join.mock.callCount(), 0);
    assert.equal(output.text, text);
  });

  describe("without the jupyter.output service", () => {
    it("renders stored Markdown and LaTeX ahead of images and plain text", async () => {
      const outputs = [
        {
          output_type: "display_data",
          data: {
            "text/markdown": ["**Value** $x", "^2$"],
            "text/latex": "$ignored$",
            "image/png": "AAAA",
          },
        },
        {
          output_type: "execute_result",
          data: { "text/latex": ["<b>safe</b> $$\\frac{1}", "{2}$$"], "text/plain": "ignored" },
        },
      ];
      const stored = JSON.stringify(outputs);
      view = mount(outputs);
      await globalThis.conditionPromise(
        () => view.element.querySelectorAll("svg").length === 2,
        "render stored Markdown and LaTeX outputs",
        30000,
      );
      assert.equal(view.element.querySelector(".output-markdown strong").textContent, "Value");
      assert.ok(view.element.querySelector(".output-markdown .lumine-math-inline svg path"));
      assert.ok(view.element.querySelector(".output-latex .lumine-math-display svg path"));
      assert.ok(view.element.textContent.includes("<b>safe</b>"));
      assert.equal(view.element.querySelector("b, img, [data-mjx-error]"), null);
      assert.equal(JSON.stringify(outputs), stored);
    });

    it("cancels the fallback render when a Jupyter renderer arrives", async (t) => {
      const result = Promise.withResolvers();
      const request = t.mock.method(lumine.tools.markdown, "renderAsync", () => result.promise);
      view = mount([{ output_type: "display_data", data: { "text/markdown": "$x$" } }]);
      const { signal } = request.mock.calls[0].arguments[1];
      setRenderer(fakeService());
      flush(view);
      assert.equal(signal.aborted, true);
      result.resolve("<strong>late</strong>");
      await globalThis.flushMicrotasks(4);
      assert.equal(view.element.querySelector(".service-rendered").textContent, "display_data");
      assert.equal(view.element.querySelector("strong"), null);
    });

    it("uses the plain fallback for oversized rich output before joining its lines", (t) => {
      const source = Array(33).fill("x".repeat(32768));
      source.join = t.mock.fn(() => {
        throw new Error("Unnecessary output allocation");
      });
      view = mount([
        {
          output_type: "display_data",
          data: { "text/latex": source, "text/plain": "fallback" },
        },
      ]);
      assert.equal(view.element.textContent, "fallback");
      assert.equal(source.join.mock.callCount(), 0);
    });

    it("renders a stream as plain text", () => {
      view = mount([{ output_type: "stream", name: "stdout", text: "hello" }]);

      assert.ok(view.element.querySelector(".output-stream.output-stdout"));
      assert.ok(view.element.textContent.includes("hello"));
    });

    it("strips ANSI escapes from fallback text without changing stored outputs", () => {
      const colored = "\u001b[30;43m[ppic:1]\u001b[0m";
      const outputs = [
        { output_type: "stream", name: "stdout", text: [colored, " plain"] },
        { output_type: "error", traceback: [colored, "\u001b[38;2;12;34;56mError\u001b[0m"] },
        { output_type: "execute_result", data: { "text/plain": colored } },
        { output_type: "unknown", text: colored },
      ];
      const stored = JSON.stringify(outputs);
      view = mount(outputs);
      assert.deepEqual(
        Array.from(view.element.querySelectorAll("pre"), (node) => node.textContent),
        ["[ppic:1] plain", "[ppic:1]\nError", "[ppic:1]", "[ppic:1]"],
      );
      assert.equal(JSON.stringify(outputs), stored);
    });

    it("renders an error as its traceback text", () => {
      view = mount([
        { output_type: "error", ename: "ValueError", evalue: "bad", traceback: ["Trace", "bad"] },
      ]);

      assert.ok(view.element.querySelector(".output-error").textContent.includes("Trace"));
    });

    it("falls back to name and value when an error has no traceback", () => {
      view = mount([{ output_type: "error", ename: "ValueError", evalue: "bad", traceback: [] }]);

      assert.ok(
        view.element.querySelector(".output-error").textContent.includes("ValueError: bad"),
      );
    });

    it("renders an image from its base64 data", () => {
      view = mount([{ output_type: "display_data", data: { "image/png": "AAAA" } }]);

      const img = view.element.querySelector("img.output-image");
      assert.equal(img.getAttribute("src"), "data:image/png;base64,AAAA");
      assert.equal(img.draggable, false);
    });

    it("renders a WebP image from its base64 data", () => {
      view = mount([{ output_type: "display_data", data: { "image/webp": "AAAA" } }]);

      const img = view.element.querySelector("img.output-image");
      assert.equal(img.getAttribute("src"), "data:image/webp;base64,AAAA");
      assert.equal(img.draggable, false);
    });

    it("shows the plain text of a bundle it cannot render richly", () => {
      view = mount([
        {
          output_type: "execute_result",
          data: { "text/html": "<b>rich</b>", "text/plain": "42" },
        },
      ]);

      assert.ok(view.element.querySelector(".output-text").textContent.includes("42"));
      assert.ok(!view.element.querySelector(".output-html"));
    });

    it("joins the string arrays Jupyter stores multi-line values as", () => {
      view = mount([{ output_type: "stream", name: "stdout", text: ["one\n", "two"] }]);

      assert.ok(view.element.textContent.includes("one"));
      assert.ok(view.element.textContent.includes("two"));
    });
  });

  describe("with the jupyter.output service", () => {
    let service;

    beforeEach(() => {
      service = fakeService();
      setRenderer(service);
    });

    it("renders every output through the service, normalized first", () => {
      view = mount([
        { output_type: "stream", name: "stdout", text: "hi" },
        { output_type: "display_data", data: { "text/plain": "42" } },
      ]);

      assert.equal(view.element.querySelectorAll(".service-rendered").length, 2);
      // Initialize and the sync flush each render, so per-output call counts
      // double; what matters is that everything went through, normalized.
      assert.ok(service.calls.length > 0);
      assert.equal(
        service.calls.every((output) => output._normalized),
        true,
      );
    });

    it("passes ANSI colors to the shared renderer without stripping or rewriting them", () => {
      const text = "\u001b[30;43m[ppic:1]\u001b[0m \u001b[38;2;12;34;56mRGB\u001b[0m";
      view = mount([{ output_type: "stream", name: "stdout", text }]);
      assert.ok(service.calls.length > 0);
      assert.equal(
        service.calls.every((output) => output.text === text),
        true,
      );
    });

    it("keeps each output's captured session generation across reruns and renderer replacement", (t) => {
      const cell = { id: "plot", source: "plot()" };
      const editor = { document: { cells: [cell] } };
      const session = { generation: 3 };
      const output = Object.freeze({
        output_type: "display_data",
        data: Object.freeze({ "text/plain": "plot" }),
        metadata: Object.freeze({}),
      });
      const serialized = JSON.stringify(output);
      let job;
      const capture = (record) => {
        job?.dispose();
        const target = { id: cell.id, source: cell.source, row: 0 };
        job = navigation.beginExecution(editor.document, target, session);
        navigation.recordOutput(editor.document, target, record);
      };
      const render = t.mock.method(service, "renderDisplay");
      try {
        capture(output);
        view = new OutputView({ outputs: [output], editor });
        flush(view);
        assert.equal(render.mock.calls.at(-1).arguments[1].kernelGeneration, 3);

        session.generation++;
        flush(view);
        assert.equal(render.mock.calls.at(-1).arguments[1].kernel, session);
        assert.equal(render.mock.calls.at(-1).arguments[1].kernelGeneration, 3);

        const rerun = Object.freeze({ ...output });
        capture(rerun);
        view.update({ outputs: [rerun] });
        flush(view);
        assert.equal(render.mock.calls.at(-1).arguments[1].kernelGeneration, 4);

        setRenderer(null);
        flush(view);
        assert.equal(view.element.querySelector(".output-text").textContent, "plot");
        const replacement = fakeService();
        const replacedRender = t.mock.method(replacement, "renderDisplay");
        setRenderer(replacement);
        flush(view);
        assert.equal(replacedRender.mock.calls.at(-1).arguments[1].kernel, session);
        assert.equal(replacedRender.mock.calls.at(-1).arguments[1].kernelGeneration, 4);
        assert.equal(JSON.stringify(output), serialized);
        assert.equal(JSON.stringify(rerun), serialized);
      } finally {
        job?.dispose();
      }
    });

    it("upgrades an already-mounted view when the service arrives", () => {
      setRenderer(null);
      view = mount([{ output_type: "stream", name: "stdout", text: "hi" }]);
      assert.ok(!view.element.querySelector(".service-rendered"));

      setRenderer(service);
      flush(view);

      assert.ok(view.element.querySelector(".service-rendered"));
    });

    it("degrades to the fallback when the service goes away", () => {
      view = mount([{ output_type: "stream", name: "stdout", text: "hi" }]);
      assert.ok(view.element.querySelector(".service-rendered"));

      setRenderer(null);
      flush(view);

      assert.ok(!view.element.querySelector(".service-rendered"));
      assert.ok(view.element.querySelector(".output-stream"));
    });
  });

  describe("the wrapper this package owns", () => {
    it("keeps one entry per output, indexed for selection", () => {
      view = mount([
        { output_type: "stream", name: "stdout", text: "a" },
        { output_type: "stream", name: "stdout", text: "b" },
      ]);

      const entries = view.element.querySelectorAll(".jupyter-output");
      assert.equal(entries.length, 2);
      assert.equal(entries[1].getAttribute("data-output-index"), "1");
    });

    it("applies the maximum height it is given, and drops it again", () => {
      view = mount([{ output_type: "stream", name: "stdout", text: "a" }], 120);
      const outputs = () => view.element.querySelector(".jupyter-outputs");

      assert.equal(outputs().style.maxHeight, "120px");
      assert.equal(outputs().style.overflowY, "auto");

      view.update({ maxHeight: 0 });
      flush(view);

      assert.equal(outputs().style.maxHeight, "");
    });

    it("replaces its content when the outputs change", () => {
      view = mount([{ output_type: "stream", name: "stdout", text: "first" }]);
      assert.ok(view.element.textContent.includes("first"));

      view.update({ outputs: [{ output_type: "stream", name: "stdout", text: "second" }] });
      flush(view);

      assert.ok(view.element.textContent.includes("second"));
      assert.ok(!view.element.textContent.includes("first"));
    });
  });
});
