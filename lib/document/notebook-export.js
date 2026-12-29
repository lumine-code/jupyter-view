const { snapshot } = require("../cells/cell-source");
const { PER_DOCUMENT } = require("../output/output-budget");
const {
  MAX_RICH_SOURCE_UNITS,
  renderMarkdown,
  renderLatex,
  richOutput,
} = require("../presentation/markdown");

function captureOutput(output) {
  if (output.text) return { text: snapshot(output.text) };
  if (output.data?.["text/html"]) return { html: snapshot(output.data["text/html"]) };
  const rich = richOutput(output.data);
  if (rich) return { format: rich.format, text: snapshot(rich.source) };
  if (output.data?.["text/plain"]) return { text: snapshot(output.data["text/plain"]) };
  return null;
}

function captureNotebook(document, title, includeOutputs) {
  return {
    title,
    filePath: document.filePath,
    cells: document.cells.map((cell) => ({
      type: cell.type,
      source: cell.getSourceSnapshot(),
      executionCount: cell.executionCount,
      // Adjacent stream messages can update a record already in this array.
      outputs: includeOutputs && cell.type === "code" ? cell.outputs.map(captureOutput) : [],
    })),
  };
}

async function renderPython({ title, cells }, signal) {
  const lines = [
    "#!/usr/bin/env python",
    "# -*- coding: utf-8 -*-",
    "",
    `# Exported from: ${title}`,
    "",
  ];
  for (const [index, cell] of cells.entries()) {
    signal.throwIfAborted();
    if (cell.type === "code") {
      lines.push(`# In[${cell.executionCount || index + 1}]:`, cell.source, "");
    } else if (cell.type === "markdown") {
      lines.push(
        snapshot("# ").replace(2, 2, await cell.source.mapChunks(commentMarkdown, { signal })),
        "",
      );
    }
  }
  return joinLines(lines);
}

async function renderHtml({ title, cells }, signal, remainingExpansion = PER_DOCUMENT) {
  // A notebook can contain thousands of individually small equations. Bound
  // their combined expansion and keep the original text on the chunked path.
  async function renderRich(source, format) {
    if (source.length > MAX_RICH_SOURCE_UNITS || remainingExpansion <= 0) return null;
    const render = format === "markdown" ? renderMarkdown : renderLatex;
    const html = await render(source.toString(), signal);
    signal.throwIfAborted();
    remainingExpansion -= Math.max(0, html.length - source.length);
    return remainingExpansion >= 0 ? html : null;
  }

  const escapedTitle = escapeHtmlChunk(title);
  const lines = [
    "<!DOCTYPE html>",
    "<html><head>",
    '<meta charset="utf-8">',
    `<title>${escapedTitle}</title>`,
    "<style>",
    "body { font-family: sans-serif; max-width: 900px; margin: 0 auto; padding: 20px; }",
    ".cell { margin: 10px 0; border: 1px solid #ddd; border-radius: 4px; }",
    ".cell-code { background: #f5f5f5; padding: 10px; font-family: monospace; white-space: pre-wrap; }",
    ".cell-markdown { padding: 10px; }",
    ".cell-output { padding: 10px; border-top: 1px solid #ddd; background: #fff; }",
    ".execution-count { color: #888; font-size: 12px; padding: 5px 10px; }",
    "</style>",
    "</head><body>",
    `<h1>${escapedTitle}</h1>`,
  ];

  for (const { type, source, executionCount, outputs } of cells) {
    signal.throwIfAborted();
    lines.push('<div class="cell">');
    if (type === "code") {
      if (executionCount) lines.push(`<div class="execution-count">In [${executionCount}]:</div>`);
      lines.push(
        snapshot([
          '<div class="cell-code">',
          await source.mapChunks(escapeHtmlChunk, { signal }),
          "</div>",
        ]),
      );

      if (outputs.length) {
        lines.push('<div class="cell-output">');
        for (const output of outputs) {
          signal.throwIfAborted();
          if (output?.html) lines.push(output.html);
          else if (output?.text) {
            const html = output.format && (await renderRich(output.text, output.format));
            if (html != null) lines.push(`<div>${html}</div>`);
            else
              lines.push(
                snapshot([
                  "<pre>",
                  await output.text.mapChunks(escapeHtmlChunk, { signal }),
                  "</pre>",
                ]),
              );
          }
        }
        lines.push("</div>");
      }
    } else if (type === "markdown") {
      const html = await renderRich(source, "markdown");
      if (html != null) lines.push(`<div class="cell-markdown">${html}</div>`);
      else
        lines.push(
          snapshot([
            '<pre class="cell-markdown-source">',
            await source.mapChunks(escapeHtmlChunk, { signal }),
            "</pre>",
          ]),
        );
    }
    lines.push("</div>");
  }
  signal.throwIfAborted();
  lines.push("</body></html>");
  return joinLines(lines);
}

function joinLines(lines) {
  return snapshot(lines.flatMap((line, index) => (index ? ["\n", line] : [line])));
}

function commentMarkdown(text) {
  return text.replace(/\n/g, "\n# ");
}

function escapeHtmlChunk(text) {
  const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;" };
  return text.replace(/[&<>"']/g, (character) => entities[character]);
}

module.exports = { captureNotebook, renderHtml, renderPython };
