const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

if (process.platform === "linux")
  describe("native POSIX file ownership", () => {
    let main, directory, editors, ImageNavigator, navigators;

    beforeEach(async (t) => {
      for (const method of ["openExternal", "openPath", "showItemInFolder", "openApplication"])
        t.mock.method(lumine.shell, method, async () => {});
      t.mock.method(lumine.application, "openWindow", async () => {});
      for (const name of ["language-json", "language-python", "language-text"])
        await (
          await lumine.packages.activatePackage(name)
        ).resourceLoadPromise;
      main = (await lumine.packages.activatePackage("jupyter-view")).mainModule;
      const imageRoot = process.env.LUMINE_TEST_IMAGE_EDITOR_PATH;
      if (!imageRoot || !path.isAbsolute(imageRoot))
        throw new Error("Owned Image Editor checkout required");
      ImageNavigator = require(path.join(imageRoot, "lib/navigation"));
      directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "posix-ownership-owned-")));
      editors = [];
      navigators = [];
    });

    afterEach(async () => {
      for (const editor of editors) editor.destroy();
      for (const navigator of navigators) navigator.destroy?.();
      await lumine.packages.deactivatePackage("jupyter-view");
      await lumine.fileWatchClient.settlePendingTeardown();
      const relative = path.relative(fs.realpathSync(os.tmpdir()), directory);
      if (!relative || relative.startsWith("..") || path.isAbsolute(relative))
        throw new Error("Unsafe POSIX scratch");
      fs.rmSync(directory, { recursive: true, force: true });
      main = directory = editors = ImageNavigator = null;
    });

    function imageNavigator() {
      // Current navigation consumes a directory service. Feed real native
      // filenames to both versions; the historical constructor ignores this
      // option and retains its own directory reader and path ownership bug.
      const navigator = new ImageNavigator({
        listDirectoryFiles: async (folder) =>
          (await fs.promises.readdir(folder)).map((name) => path.join(folder, name)),
      });
      navigators.push(navigator);
      return navigator;
    }

    function notebook(name, source) {
      const file = path.join(directory, name);
      fs.writeFileSync(
        file,
        JSON.stringify({
          nbformat: 4,
          nbformat_minor: 5,
          metadata: {},
          cells: [
            {
              id: "owned",
              cell_type: "code",
              source: [source],
              metadata: {},
              outputs: [],
              execution_count: null,
            },
          ],
        }),
      );
      return file;
    }

    async function open(file) {
      const editor = await main.openNotebook(file);
      editors.push(editor);
      await lumine.workspace.open(editor);
      await editor._sourceEditorSetupPromise;
      return editor;
    }

    it("opens two case-distinct notebook files as their own documents", async () => {
      const upper = notebook("A.ipynb", "upper source");
      const lower = notebook("a.ipynb", "lower source");
      assert.notEqual(fs.statSync(upper).ino, fs.statSync(lower).ino);
      const first = await open(upper);
      const second = await open(lower);
      assert.equal(second.getPath(), lower);
      assert.notEqual(second.document, first.document);
      assert.equal(second.document.getCell(0).source, "lower source");
    });

    it("locates both case-distinct image filenames in the native folder listing", async () => {
      const upper = path.join(directory, "A.png");
      const lower = path.join(directory, "a.png");
      fs.writeFileSync(upper, "owned upper listing entry");
      fs.writeFileSync(lower, "owned lower listing entry");
      assert.notEqual(fs.statSync(upper).ino, fs.statSync(lower).ino);
      const navigator = imageNavigator();
      const first = await navigator.getFileList(upper);
      const second = await navigator.getFileList(lower);
      assert.equal(first.files[first.currentIndex], upper);
      assert.equal(second.files[second.currentIndex], lower);
    });

    it("keeps ordinary distinct notebook and image filenames", async () => {
      const first = await open(notebook("first.ipynb", "first source"));
      const second = await open(notebook("second.ipynb", "second source"));
      assert.notEqual(second.document, first.document);
      assert.equal(second.document.getCell(0).source, "second source");
      const image = path.join(directory, "first.png");
      fs.writeFileSync(image, "owned ordinary listing entry");
      const listing = await imageNavigator().getFileList(image);
      assert.equal(listing.files[listing.currentIndex], image);
    });
  });
