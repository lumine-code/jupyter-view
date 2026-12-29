const MAX_RICH_SOURCE_UNITS = 1024 * 1024;

// Use the Jupyter MIME order for the two formats that core can render.
// Notebook JSON permits a string or an array of line fragments.
function richOutput(data) {
  for (const format of ["markdown", "latex"]) {
    const source = data?.["text/" + format];
    if (typeof source === "string" && source.length) return { format, source, size: source.length };
    if (Array.isArray(source) && source.every((part) => typeof part === "string")) {
      const size = source.reduce((sum, part) => sum + part.length, 0);
      if (size) return { format, source, size };
    }
  }
  return null;
}

function escapeHtml(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

// Notebook content is untrusted. Resolve resources relative to the notebook.
const markdownOptions = {
  renderMode: "fragment",
  sanitize: true,
  breaks: true,
  handleFrontMatter: false,
  transformImageLinks: false,
  transformLegacyLinks: false,
  transformNonFqdnLinks: false,
};

function renderPlainMarkdown(source) {
  try {
    return lumine.tools.markdown.render(source, markdownOptions);
  } catch {
    return escapeHtml(source);
  }
}

async function renderMarkdown(source, signal) {
  signal?.throwIfAborted();
  try {
    const html = await lumine.tools.markdown.renderAsync(source || "", {
      ...markdownOptions,
      math: true,
      signal,
    });
    signal?.throwIfAborted();
    return html;
  } catch {
    signal?.throwIfAborted();
    return escapeHtml(source);
  }
}

async function renderLatex(source, signal) {
  signal?.throwIfAborted();
  try {
    const runs = await lumine.tools.math.renderLatexRuns(source, { signal });
    signal?.throwIfAborted();
    // Keep source labels for accessible and portable output. Literal text
    // from a notebook always goes through textContent in the core helper.
    return runs.map((run) => lumine.tools.math.createElement(run).outerHTML).join("");
  } catch {
    signal?.throwIfAborted();
    return `<pre>${escapeHtml(source)}</pre>`;
  }
}

module.exports = {
  escapeHtml,
  renderMarkdown,
  renderPlainMarkdown,
  renderLatex,
  richOutput,
  MAX_RICH_SOURCE_UNITS,
};
