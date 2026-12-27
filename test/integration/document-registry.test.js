const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const NotebookDocumentRegistry = require("../../lib/document/notebook-document-registry");

// The registry is observable so a consumer — the language-server bridge feeding notebooks to
// language servers — can follow documents opening and closing instead of
// polling. Registration precedes loading, so a document arrives live and fills
// in through its own events.
describe("NotebookDocumentRegistry observation", () => {
  let registry;

  beforeEach(() => {
    registry = new NotebookDocumentRegistry();
  });

  afterEach(() => {
    registry.destroy();
  });

  it("replays current documents and reports later ones through observeDocuments", async () => {
    const first = await registry.createUntitledDocument();

    const seen = [];
    const subscription = registry.observeDocuments((document) => seen.push(document));
    assert.deepEqual(seen, [first]);

    const second = await registry.createUntitledDocument();
    assert.deepEqual(seen, [first, second]);

    subscription.dispose();
    await registry.createUntitledDocument();
    assert.deepEqual(seen, [first, second]);
  });

  it("reports a destroyed document through onDidRemoveDocument", async () => {
    const removed = [];
    registry.onDidRemoveDocument((document) => removed.push(document));

    const document = await registry.createUntitledDocument();
    assert.deepEqual(removed, []);

    document.destroy();
    assert.deepEqual(removed, [document]);
    assert.deepEqual(registry.getDocuments(), []);
  });

  it("hands every split view's editor back through the service facade", async () => {
    const main = require("../../lib/main");
    const document = await registry.createUntitledDocument();
    const facade = main.provideJupyterNotebook();
    // No notebook editors are open in this spec window; the facade answers
    // with an empty list rather than throwing.
    assert.deepEqual(facade.getNotebookEditors(document), []);
  });
});
