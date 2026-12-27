const { snapshot } = require("../cells/cell-source");
const { renderMarkdown } = require("../presentation/markdown");

function captureOutput(output) {
  if (output.text) return { text: snapshot(output.text) };
  if (output.data?.["text/html"]) return { html: snapshot(output.data["text/html"]) };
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

async function renderHtml({ title, cells }, signal) {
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
          if (output?.html) lines.push(output.html);
          else if (output?.text)
            lines.push(
              snapshot([
                "<pre>",
                await output.text.mapChunks(escapeHtmlChunk, { signal }),
                "</pre>",
              ]),
            );
        }
        lines.push("</div>");
      }
    } else if (type === "markdown") {
      if (source.length <= 1024 * 1024)
        lines.push(`<div class="cell-markdown">${renderMarkdown(source.toString())}</div>`);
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
