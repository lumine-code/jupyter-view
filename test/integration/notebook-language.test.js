const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  getGrammarForLanguage,
  getGrammarScopesForLanguage,
  getNotebookLanguage,
  inferLanguageFromKernelName,
  languageIdForGrammar,
  normalizeLanguage,
} = require("../../lib/document/notebook-language");

// The persistence contract for per-cell grammars: whatever id
// languageIdForGrammar hands out, getGrammarForLanguage must resolve back to
// the very same scope — a plain id where one round-trips, the scope name
// verbatim where none does.

describe("notebook language mapping", () => {
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-python");
    await lumine.packages.activatePackage("language-ipython");
    await lumine.packages.activatePackage("language-json");
  });

  it("normalizes VS Code spellings onto the table's ids", () => {
    assert.equal(normalizeLanguage("shellscript"), "shell");
    assert.equal(normalizeLanguage("PowerShell"), "pwsh");
  });

  it("uses kernelspec language before stale language_info and syntax hints", () => {
    assert.equal(
      getNotebookLanguage({
        kernelspec: { name: "ir", language: "R" },
        language_info: {
          name: "python",
          codemirror_mode: "julia",
          mimetype: "text/x-python",
          file_extension: ".py",
        },
      }),
      "r",
    );
  });

  it("falls through language_info fields in their declared order", () => {
    assert.equal(
      getNotebookLanguage({
        language_info: {
          name: "Julia",
          codemirror_mode: "python",
          mimetype: "text/x-rsrc",
          file_extension: ".r",
        },
      }),
      "julia",
    );
    assert.equal(
      getNotebookLanguage({
        language_info: { codemirror_mode: { name: "C++" }, mimetype: "text/x-python" },
      }),
      "cpp",
    );
    assert.equal(getNotebookLanguage({ language_info: { file_extension: ".jl" } }), "julia");
  });

  it("recognizes versioned kernelspec names before falling back to python", () => {
    assert.equal(inferLanguageFromKernelName({ name: "python-3.13" }), "python");
    assert.equal(inferLanguageFromKernelName({ name: "ir-4.5" }), "r");
    assert.equal(inferLanguageFromKernelName({ name: "julia-1.11" }), "julia");
    assert.equal(inferLanguageFromKernelName({ name: "xeus-cpp17" }), "cpp");
    assert.equal(getNotebookLanguage({ kernelspec: { name: "custom-runtime" } }), "python");
  });

  it("resolves a stored scope name verbatim", () => {
    assert.deepEqual(getGrammarScopesForLanguage("source.weird.thing"), ["source.weird.thing"]);
  });

  it("prefers a plain id that round-trips to the same grammar", () => {
    const json = lumine.grammars.grammarForScopeName("source.json");
    assert.equal(languageIdForGrammar(json), "json");
    assert.equal(getGrammarForLanguage("json"), json);
  });

  it("reserves the IPython document grammar for its own explicit scope", () => {
    const ipy = lumine.grammars.grammarForScopeName("source.python.ipy");
    assert.equal(languageIdForGrammar(ipy), "source.python.ipy");
    assert.equal(getGrammarForLanguage("python").scopeName, "source.python");
  });

  it("falls back to the scope name when no id resolves back", () => {
    assert.equal(
      languageIdForGrammar({ scopeName: "source.no.such.language" }),
      "source.no.such.language",
    );
    assert.equal(languageIdForGrammar(null), null);
  });
});
