const fs = require("fs");
const os = require("os");
const path = require("path");
const NotebookDocumentRegistry = require("../lib/notebook-document-registry");
const main = require("../lib/main");

describe("package restoration lifecycle", () => {
  it("restores the document registry before pane deserialization", async () => {
    const sourceRegistry = new NotebookDocumentRegistry();
    const sourceDocument = await sourceRegistry.createUntitledDocument();
    sourceDocument.updateCellSource(0, "print('restored')");
    const documentId = sourceDocument.id;
    const packageState = { documents: sourceRegistry.serialize() };
    sourceRegistry.destroy();

    const previousRegistry = main.documentRegistry;
    const previousEditors = main.notebookEditors;
    const previousScrollmaps = main.notebookScrollmaps;
    let editor;

    try {
      main.documentRegistry = null;
      main.notebookEditors = new Set();
      main.notebookScrollmaps = new Map();
      main.initialize();
      main.restoreSessionState(packageState);

      editor = main.deserializeNotebookEditor({
        documentId,
        viewState: { activeCellIndex: 0 },
      });
      await editor._loadingPromise;

      expect(editor._loadError).toBeNull();
      expect(editor.document).toBeDefined();
      expect(editor.document.id).toBe(documentId);
      expect(editor.document.getCell(0).source).toBe("print('restored')");
    } finally {
      if (editor && !editor._destroyed) editor.destroy();
      main.documentRegistry?.destroy();
      main.documentRegistry = previousRegistry;
      main.notebookEditors = previousEditors;
      main.notebookScrollmaps = previousScrollmaps;
    }
  });

  it("recaptures two restoring views and their unsaved notebook before hydration finishes", async () => {
    const pack = await lumine.packages.activatePackage("jupyter-view");
    const notebookView = pack.mainModule;
    const registry = notebookView.getDocumentRegistry();
    const source = await registry.createUntitledDocument();
    const documentId = source.id;
    source.updateCellSource(0, "first = 1");
    source.insertCell(1, "code");
    source.updateCellSource(1, "second = 2");
    const documents = registry.serialize();
    source.destroy();
    notebookView.restoreSessionState({ documents });

    const NotebookDocument = require("../lib/notebook-document");
    const initialize = NotebookDocument.prototype.initializeFromData;
    let releaseHydration;
    const hydration = new Promise((resolve) => (releaseHydration = resolve));
    const initializeFromData = spyOn(NotebookDocument.prototype, "initializeFromData").and.callFake(
      async function (data) {
        await hydration;
        return initialize.call(this, data);
      },
    );

    const pending = [0, 1].map((activeCellIndex) =>
      notebookView.deserializeNotebookEditor({ documentId, viewState: { activeCellIndex } }),
    );
    let restored = [];
    try {
      await lumine.workspace.open(pending[0]);
      await lumine.workspace.open(pending[1], { split: "right" });
      expect(pending.every((editor) => editor.document === null)).toBe(true);
      expect(initializeFromData).toHaveBeenCalledTimes(1);

      const state = JSON.parse(JSON.stringify(await lumine.captureState()));
      const savedDocuments = state.documentStates["jupyter-view"].documents;
      expect(Object.keys(savedDocuments)).toEqual([documentId]);
      const { fromNotebook } = require("../lib/cell-source");
      expect(
        savedDocuments[documentId].notebookData.cells.map((cell) => fromNotebook(cell).toString()),
      ).toEqual(["first = 1", "second = 2"]);
      await lumine.deserialize(state);

      const NotebookEditor = require("../lib/jupyter-notebook-editor");
      restored = lumine.workspace.getPaneItems().filter((item) => item instanceof NotebookEditor);
      expect(restored.length).toBe(2);
      expect(restored.every((editor) => editor.document === null)).toBe(true);
      expect(restored.some((editor) => pending.includes(editor))).toBe(false);

      releaseHydration();
      await Promise.all(restored.map((editor) => editor._loadingPromise));
      expect(restored.map((editor) => editor.activeCellIndex).sort()).toEqual([0, 1]);
      expect(restored[0].document).toBe(restored[1].document);
      expect(restored[0].document.id).toBe(documentId);
      expect(restored[0].document.cells.map((cell) => cell.source)).toEqual([
        "first = 1",
        "second = 2",
      ]);
      expect(initializeFromData).toHaveBeenCalledTimes(1);
    } finally {
      releaseHydration();
      const views = [...pending, ...restored];
      await Promise.all(views.map((editor) => editor._loadingPromise));
      for (const editor of views) editor.destroy();
    }
  });

  it("feeds a restored notebook's cells to the language-server bridge without an edit", async () => {
    // The user's startup flow: an unmodified notebook restores by reading the
    // disk after the pane item and the bridge already exist. The servers must
    // receive the loaded cells with no keystroke involved.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jv-restore-"));
    const filePath = path.join(dir, "restored.ipynb");
    fs.writeFileSync(
      filePath,
      JSON.stringify({
        cells: [
          { cell_type: "markdown", id: "m1", metadata: {}, source: ["# hi\n"] },
          {
            cell_type: "code",
            id: "c1",
            metadata: {},
            outputs: [],
            execution_count: null,
            source: ["import os\n"],
          },
        ],
        metadata: {},
        nbformat: 4,
        nbformat_minor: 5,
      }),
    );

    const sourceRegistry = new NotebookDocumentRegistry();
    const sourceDocument = await sourceRegistry.getOrCreateDocument(filePath);
    const documentId = sourceDocument.id;
    const packageState = { documents: sourceRegistry.serialize() };
    sourceRegistry.destroy();

    const previousRegistry = main.documentRegistry;
    const previousEditors = main.notebookEditors;
    const previousScrollmaps = main.notebookScrollmaps;
    let editor;
    let serviceDisposable;

    try {
      main.documentRegistry = null;
      main.notebookEditors = new Set();
      main.notebookScrollmaps = new Map();
      main.initialize();
      main.restoreSessionState(packageState);

      const opened = [];
      serviceDisposable = main.consumeIde({
        adaptersForNotebook: () => [],
        openNotebookDocument(descriptor) {
          const bridge = {
            descriptor,
            updates: [],
            attached: Promise.resolve(),
            updateCells(cells) {
              this.updates.push(cells);
              return Promise.resolve();
            },
            didSave() {},
            dispose() {},
          };
          opened.push(bridge);
          return bridge;
        },
      });

      editor = main.deserializeNotebookEditor({
        documentId,
        viewState: { activeCellIndex: 0 },
      });
      await editor._loadingPromise;
      await new Promise((resolve) => requestAnimationFrame(() => resolve()));

      expect(editor._loadError).toBeNull();
      expect(opened.length).toBe(1);
      const cellsSeen = opened[0].updates.length
        ? opened[0].updates[opened[0].updates.length - 1]
        : opened[0].descriptor.cells;
      expect(cellsSeen.map((cell) => cell.kind)).toEqual(["markup", "code"]);
      expect(cellsSeen[1].text).toBe("import os\n");
    } finally {
      serviceDisposable?.dispose();
      if (editor && !editor._destroyed) editor.destroy();
      main.documentRegistry?.destroy();
      main.documentRegistry = previousRegistry;
      main.notebookEditors = previousEditors;
      main.notebookScrollmaps = previousScrollmaps;
      await lumine.fileWatchClient.settlePendingTeardown();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
