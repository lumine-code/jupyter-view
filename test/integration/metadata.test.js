const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
describe("notebook metadata", () => {
  let registry, editor;

  beforeEach(async () => {
    for (const name of ["language-json", "language-python", "language-gfm", "language-text"]) {
      const pack = await lumine.packages.activatePackage(name);
      await pack.resourceLoadPromise;
    }
    const Registry = require("../../lib/notebook-document-registry");
    registry = new Registry();
    editor = await registry.buildEditor(null);
    await editor._sourceEditorSetupPromise;
  });

  afterEach(() => {
    editor?.destroy();
    registry?.destroy();
  });

  it("uses live unsaved notebook metadata and counts without exposing arbitrary JSON", async (t) => {
    const changes = t.mock.fn();
    const lease = editor.onDidChangeMetadata(changes);
    try {
      editor.document.updateMetadata({
        kernelspec: { display_name: "Test kernel", language: "python" },
        language_info: { name: "python", version: "3.14" },
        private_data: { large: "must not appear" },
      });
      editor.document.insertCell(1, "markdown");
      const [notebook] = await editor.getMetadata();
      assert.equal(notebook.id, "notebook");
      assert.equal(notebook.rows.find((row) => row.id === "kernel").value, "Test kernel");
      assert.equal(notebook.rows.find((row) => row.id === "language-version").value, "3.14");
      assert.equal(notebook.rows.find((row) => row.id === "cells").value, 2);
      assert.equal(notebook.rows.find((row) => row.id === "markdown-cells").value, 1);
      assert.ok(!JSON.stringify(notebook).includes("must not appear"));
      assert.ok(changes.mock.callCount() > 0);
      lease.dispose();
      changes.mock.resetCalls();
      editor.document.updateMetadata({});
      assert.equal(changes.mock.callCount(), 0);
    } finally {
      lease.dispose();
    }
  });

  it("labels backing source sections and invalidates when their metadata changes", async (t) => {
    const sections = await editor.getMetadata();
    assert.equal(
      sections.some((section) => section.id.startsWith("notebook-source-")),
      true,
    );
    assert.equal(
      sections
        .filter((section) => section.id.startsWith("notebook-source-"))
        .every((section) => section.title.startsWith("Notebook source · ")),
      true,
    );
    const changed = t.mock.fn();
    const lease = editor.onDidChangeMetadata(changed);
    try {
      editor.sourceEditor.setGrammar(lumine.grammars.nullGrammar);
      assert.ok(changed.mock.callCount() > 0);
    } finally {
      lease.dispose();
    }
  });

  it("discards a source metadata read after its item closes and respects aborts", async (t) => {
    let release;
    t.mock.method(
      editor.sourceEditor,
      "getMetadata",
      (
        (value) => () =>
          value
      )(new Promise((resolve) => (release = resolve))),
    );
    const reading = editor.getMetadata();
    editor.destroy();
    release([{ id: "text", title: "Text", rows: [] }]);
    assert.deepEqual(await reading, []);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(editor.getMetadata({ signal: controller.signal }));
  });

  it("releases a cancelled metadata reader while another reader awaits the same source", async (t) => {
    const source = Promise.withResolvers();
    t.mock.method(
      editor.sourceEditor,
      "getMetadata",
      (
        (value) => () =>
          value
      )(source.promise),
    );
    const controller = new AbortController();
    const first = editor.getMetadata({ signal: controller.signal });
    const second = editor.getMetadata();
    const reason = new Error("Metadata view closed");
    controller.abort(reason);
    await assert.rejects(
      first,
      (
        (expected) => (error) =>
          isDeepStrictEqual(error, expected)
      )(reason),
    );
    source.resolve([{ id: "text", title: "Text", rows: [] }]);
    assert.deepEqual(
      (await second).map((section) => section.id),
      ["notebook", "notebook-source-text"],
    );
  });
});
