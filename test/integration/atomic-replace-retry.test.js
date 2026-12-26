const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("node:os");
const path = require("node:path");

describe("notebook atomic replacement under a Windows file lock", () => {
  let directory, editor, filePath;

  beforeEach(async (t) => {
    for (const method of ["openExternal", "openPath", "showItemInFolder", "openApplication"])
      t.mock.method(lumine.shell, method, async () => {});
    t.mock.method(lumine.application, "openWindow", async () => {});
    for (const name of ["language-json", "language-python", "language-text"])
      await (
        await lumine.packages.activatePackage(name)
      ).resourceLoadPromise;
    const pack = await lumine.packages.activatePackage("jupyter-view");
    directory = await fs.promises.realpath(
      fs.mkdtempSync(path.join(os.tmpdir(), "notebook-replace-owned-")),
    );
    filePath = path.join(directory, "notebook.ipynb");
    fs.writeFileSync(
      filePath,
      JSON.stringify({
        nbformat: 4,
        nbformat_minor: 5,
        metadata: {},
        cells: [
          {
            id: "owned",
            cell_type: "code",
            source: ["original"],
            metadata: {},
            outputs: [],
            execution_count: null,
          },
        ],
      }),
    );
    editor = await pack.mainModule.openNotebook(filePath);
    await editor._sourceEditorSetupPromise;
  });

  afterEach(async () => {
    editor?.destroy();
    await lumine.packages.deactivatePackage("jupyter-view");
    await lumine.fileWatchClient.settlePendingTeardown();
    const relative = path.relative(await fs.promises.realpath(os.tmpdir()), directory);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative))
      throw new Error("Unsafe notebook replacement scratch");
    fs.rmSync(directory, { recursive: true, force: true });
    directory = editor = filePath = null;
  });

  function ownedRename(t, behavior) {
    const rename = fs.promises.rename.bind(fs.promises);
    const calls = [];
    t.mock.method(fs.promises, "rename", async (from, to) => {
      if (to !== filePath || path.dirname(from) !== directory) return rename(from, to);
      calls.push({ from, to });
      return behavior(calls.length, () => rename(from, to));
    });
    return calls;
  }

  function locked(code, message) {
    return Object.assign(new Error(message), { code });
  }

  it("finishes the captured save after a transient Windows replacement lock", async (t) => {
    const calls = ownedRename(t, (attempt, rename) => {
      if (attempt <= 2) throw locked("EPERM", "Owned transient replacement lock");
      return rename();
    });
    editor.document.updateCellSource(0, "accepted snapshot", editor);
    const saving = editor.save();
    editor.document.updateCellSource(0, "later unsaved edit", editor);
    const saved = await saving;
    if (process.platform === "win32") {
      assert.equal(saved, true);
      assert.deepEqual(JSON.parse(fs.readFileSync(filePath, "utf8")).cells[0].source, [
        "accepted snapshot",
      ]);
      assert.equal(new Set(calls.map(({ from }) => from)).size, 1);
      assert.equal(
        calls.every(({ to }) => to === filePath),
        true,
      );
    } else {
      assert.equal(saved, false);
      assert.equal(calls.length, 1);
      assert.deepEqual(JSON.parse(fs.readFileSync(filePath, "utf8")).cells[0].source, ["original"]);
    }
    assert.equal(editor.document.getCell(0).source, "later unsaved edit");
    assert.equal(editor.document.isModified(), true);
    assert.deepEqual(fs.readdirSync(directory), ["notebook.ipynb"]);
  });

  it("preserves the target and reports the first error after a permanent lock", async (t) => {
    const original = fs.readFileSync(filePath);
    const errors = t.mock.method(lumine.notifications, "addError");
    const calls = ownedRename(t, (attempt) => {
      throw locked(
        attempt === 1 ? "EACCES" : "EBUSY",
        attempt === 1 ? "Owned first lock" : "Owned later lock",
      );
    });
    editor.document.updateCellSource(0, "unsaved replacement", editor);
    assert.equal(await editor.save(), false);
    assert.ok(calls.length > 0);
    assert.ok(calls.length <= 5);
    assert.equal(new Set(calls.map(({ from }) => from)).size, 1);
    assert.deepEqual(fs.readFileSync(filePath), original);
    assert.deepEqual(fs.readdirSync(directory), ["notebook.ipynb"]);
    assert.equal(editor.document.isModified(), true);
    assert.equal(errors.mock.calls.at(-1).arguments[1].detail, "Owned first lock");
  });

  it("keeps the ordinary native atomic save path", async (t) => {
    const calls = ownedRename(t, (_attempt, rename) => rename());
    editor.document.updateCellSource(0, "ordinary snapshot", editor);
    assert.equal(await editor.save(), true);
    assert.equal(calls.length, 1);
    assert.deepEqual(JSON.parse(fs.readFileSync(filePath, "utf8")).cells[0].source, [
      "ordinary snapshot",
    ]);
    assert.deepEqual(fs.readdirSync(directory), ["notebook.ipynb"]);
    assert.equal(editor.document.isModified(), false);
  });
});
