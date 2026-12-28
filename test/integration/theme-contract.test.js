const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

describe("notebook surface theme ownership", () => {
  it("spaces rich outputs while keeping streams flush", (t) => {
    const stylesheet = lumine.themes.requireStylesheet(
      path.join(__dirname, "../..", "styles", "main.css"),
    );
    t.after(() => stylesheet.dispose());
    const host = document.createElement("div");
    host.className = "jupyter-view";
    host.innerHTML =
      '<div class="jupyter-outputs"><div class="jupyter-output output-display_data"></div><div class="jupyter-output output-display_data"></div><div class="jupyter-output output-stream"></div></div>';
    globalThis.attachToDOM(host);
    assert.deepEqual(
      [...host.firstElementChild.children].map((output) => getComputedStyle(output).marginTop),
      ["0px", "4px", "0px"],
    );
  });

  it("keeps execution details in the UI text palette", () => {
    const stylesheet = lumine.themes.requireStylesheet(
      path.join(__dirname, "../..", "styles", "main.css"),
    );
    const host = document.createElement("div");
    host.className = "jupyter-view";
    host.style.cssText = "--text-color-subtle: rgb(90,100,110);";
    host.innerHTML =
      '<div class="cell-gutter"><span class="cell-number">1</span><span class="execution-count">2</span><span class="cell-timer">3s</span></div>';
    globalThis.attachToDOM(host);
    try {
      for (const label of host.querySelector(".cell-gutter").children)
        assert.equal(getComputedStyle(label).color, "rgb(90, 100, 110)");
    } finally {
      host.remove();
      stylesheet.dispose();
    }
  });
  it("keeps cell content readable with independent UI and syntax palettes", () => {
    const stylesheet = lumine.themes.requireStylesheet(
      path.join(__dirname, "../..", "styles", "main.css"),
    );
    const container = document.createElement("div");
    container.className = "jupyter-view";
    container.style.cssText =
      "--syntax-text-color: rgb(10,20,30); --syntax-background-color: rgb(240,230,220); --text-color: rgb(200,210,220); --tool-panel-background-color: rgb(50,60,70);";
    container.innerHTML =
      '<div class="jupyter-cell"><div class="cell-gutter">Gutter</div><div class="cell-content"><div class="markdown-rendered">Markdown</div><div class="jupyter-outputs"><pre>Output</pre></div></div></div>';
    globalThis.attachToDOM(container);
    try {
      const cell = container.querySelector(".jupyter-cell");
      assert.equal(getComputedStyle(cell).backgroundColor, "rgb(240, 230, 220)");
      assert.equal(getComputedStyle(cell).color, "rgb(10, 20, 30)");
      assert.equal(
        getComputedStyle(container.querySelector(".jupyter-outputs pre")).color,
        "rgb(10, 20, 30)",
      );
      const gutter = container.querySelector(".cell-gutter");
      assert.equal(getComputedStyle(gutter).color, "rgb(200, 210, 220)");
      assert.equal(getComputedStyle(gutter).backgroundColor, "rgb(50, 60, 70)");
      cell.classList.add("dragging");
      const draggingBackground = getComputedStyle(cell).backgroundColor;
      container.style.setProperty("--text-color", "rgb(100,110,120)");
      assert.equal(getComputedStyle(cell).backgroundColor, draggingBackground);
      container.style.setProperty("--syntax-background-color", "rgb(210,220,230)");
      assert.notEqual(getComputedStyle(cell).backgroundColor, draggingBackground);
    } finally {
      container.remove();
      stylesheet.dispose();
    }
  });
});
