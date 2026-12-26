const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "../..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
const exists = (rel) => fs.existsSync(path.join(root, rel));

// Guards for the CSON -> JSON and Less -> CSS modernization and the jupyter.*
// service rebrand.
describe("jupyter-view package assets", () => {
  it("ships keymaps and menus as JSON, not CSON", () => {
    assert.equal(exists("keymaps/main.json"), true);
    assert.equal(exists("menus/main.json"), true);
    assert.equal(exists("keymaps/jupyter-next.cson"), false);
    assert.equal(exists("menus/jupyter-next.cson"), false);
  });

  it("parses the keymap and menu, and every menu entry uses `command`", () => {
    // The editor loads keymaps through season, which tolerates comments, so
    // JSON.parse alone is the wrong reader.
    const keymap = JSON.parse(read("keymaps/main.json").replace(/^\s*\/\/.*$/gm, ""));
    assert.notEqual(keymap[".jupyter-notebook"], undefined);
    // alt-j n creates a notebook while leaving global New… (launcher:new) available.
    assert.equal(keymap["lumine-workspace"]["alt-j n"], "jupyter-view:new-notebook");
    // The run bindings are this package's own commands, which route through
    // jupyter-repl's execution service and its adapter integration.
    assert.equal(keymap[".jupyter-notebook"]["ctrl-enter"], "jupyter-view:run-cell");
    assert.equal(keymap[".jupyter-notebook"]["shift-enter"], "jupyter-view:run-cell-and-move-down");
    assert.equal(keymap[".jupyter-notebook"]["alt-j down"], "jupyter-view:move-down-and-run-cell");

    const menu = JSON.parse(read("menus/main.json"));
    assert.equal(Array.isArray(menu.menu), true);
    assert.ok(!JSON.stringify(menu).includes('"commands"'));
  });

  it("leaves notebook source grammar ownership to language-json", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.ok(!pkg.files.includes("grammars"));
    assert.equal(exists("grammars/jupyter.json"), false);
  });

  it("ships a CSS stylesheet built on custom properties, not Less", () => {
    assert.equal(exists("styles/main.css"), true);
    assert.equal(exists("styles/jupyter-next.less"), false);
    const css = read("styles/main.css");
    assert.ok(css.includes("var(--"));
    assert.ok(!css.includes('@import "ui-variables"'));
    const cssWithoutComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
    assert.doesNotMatch(cssWithoutComments, /\bfade\(|\baverage\(|\blighten\(/);
  });

  it("provides the jupyter.* services and keeps keywords clear of the name", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.equal(pkg.name, "jupyter-view");
    assert.notEqual(pkg.providedServices["jupyter.adapter"], undefined);
    assert.notEqual(pkg.providedServices["jupyter.notebook"], undefined);
    assert.equal(pkg.providedServices["hydrogen-adapter"], undefined);
    assert.equal(pkg.providedServices["jupyter"], undefined);
    // "jupyter" is a substring of the package name, so it is not a keyword.
    assert.ok(!pkg.keywords.includes("jupyter"));
  });
});
