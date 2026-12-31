const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { NotebookChrome, showChrome } = require("../../lib/presentation/notebook-chrome");

// The pane's loading and failure states were HTML strings assigned to the
// container's innerHTML, and the failure one interpolated the error message —
// so a message carrying markup was parsed as markup rather than shown.

describe("notebook chrome", () => {
  let chrome;

  afterEach(() => {
    chrome?.destroy();
    chrome = null;
  });

  it("shows a loading placeholder", () => {
    chrome = new NotebookChrome();

    assert.equal(chrome.element.classList.contains("jupyter-notebook-loading"), true);
    assert.ok(chrome.element.querySelector(".loading-spinner-small"));
    assert.ok(chrome.element.textContent.includes("Loading notebook"));
  });

  it("shows why a notebook could not be opened", () => {
    chrome = new NotebookChrome({ error: "No document" });

    assert.equal(chrome.element.classList.contains("error-message"), true);
    assert.equal(chrome.element.textContent, "Failed to load notebook: No document");
  });

  it("shows markup in an error message as text", () => {
    chrome = new NotebookChrome({ error: "<img src=x onerror=alert(1)>" });

    assert.equal(chrome.element.querySelector("img"), null);
    assert.ok(chrome.element.textContent.includes("<img src=x onerror=alert(1)>"));
  });

  it("replaces whatever the container held", () => {
    const container = document.createElement("div");
    container.innerHTML = "<span>stale</span>";

    chrome = showChrome(container);

    assert.ok(!container.textContent.includes("stale"));
    assert.ok(container.querySelector(".jupyter-notebook-loading"));
  });
});
