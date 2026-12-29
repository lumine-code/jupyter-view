# jupyter-view

Open and edit Jupyter notebooks.

The Metadata panel shows the current notebook format, kernel, language and cell counts, along with its backing JSON source properties. Values follow unsaved document changes.

## Features

- **Notebook editing**: open and edit `.ipynb` files with command/edit modes and keyboard-driven navigation; preserve UTF-8 source and LF or CRLF on save.
- **Cell operations**: insert, delete, move, merge, cut, copy, paste, duplicate, change type, and reorder cells by drag and drop, with multi-cell selection and buffer-based undo/redo.
- **Rich output**: render text, images, SVG, HTML, LaTeX, markdown, Plotly and Vega with ANSI color; follow Python traceback frames to their source with stable cell identity and source-change guards.
- **Cell grammars**: uses original language packages, selects body syntax for cell magics, and preserves manual grammar choices in the metadata VS Code reads.
- **Execution integration**: run cells through the jupyter-repl kernel engine via the `jupyter.adapter` service, with per-cell run buttons and live execution status. Cells whose grammar is None are skipped until a grammar is restored.
- **Language servers**: feeds open notebooks to the language servers ide runs, so completions, hover, diagnostics, and navigation work inside cells with cross-cell context.
- **Editor integrations**: search and replace cell source, expose linter diagnostics and navigation headings, and show selection and diagnostics on the scrollbar.
- **Source and export**: open notebooks as plain JSON from the notebook or tree view, and export Python scripts or HTML.
- **MCP automation**: let connected assistants read, create, open, edit and save live notebooks, with bounded output reads, revision guards, retry-safe edits and cancellable change waits.

![Basedpyright underlines a type error inside a notebook cell and explains it in a hover.](.github/demo.png)

## Installation

To install `jupyter-view` search for it in the Install pane of the Lumine settings, or run the command `lumine --install lumine-code/jupyter-view`.

## Commands

Commands available in `lumine-workspace`:

- `jupyter-view:toggle`: hide or show the active notebook, or start a new one,
- `jupyter-view:new-notebook`: create a new notebook.

Commands available in `.jupyter-notebook-container`:

- `jupyter-view:run-cell`: run the selected cell in the notebook's kernel,
- `jupyter-view:run-cell-and-move-down`: run the selected cell and move on to the next,
- `jupyter-view:move-down-and-run-cell` (`Alt-J Down`): move to the next existing cell and run it, staying there. At the last cell, leave the notebook unchanged,
- `jupyter-view:run-all`: run every cell in the notebook,
- `jupyter-view:clear-output`: clear active cell output,
- `jupyter-view:clear-all-outputs`: clear all outputs,
- `jupyter-view:insert-cell-above`: insert cell above,
- `jupyter-view:insert-cell-below`: insert cell below,
- `jupyter-view:insert-cell-below-and-edit`: insert cell below and enter edit mode,
- `jupyter-view:insert-cell-below-and-extend-selection`: insert cell below and extend the selection to it,
- `jupyter-view:insert-cell-above-and-extend-selection`: insert cell above and extend the selection to it,
- `jupyter-view:delete-cell`: delete cell,
- `jupyter-view:move-cell-up`: move cell up,
- `jupyter-view:move-cell-down`: move cell down,
- `jupyter-view:change-cell-to-code`: change to code cell,
- `jupyter-view:change-cell-to-markdown`: change to markdown cell,
- `jupyter-view:change-cell-to-raw`: change to raw cell,
- `jupyter-view:toggle-cell-output`: toggle output visibility,
- `jupyter-view:toggle-cell-input`: toggle input visibility,
- `jupyter-view:export-to-python`: export to Python script,
- `jupyter-view:export-to-html`: export to HTML,
- `jupyter-view:enter-edit-mode`: enter edit mode,
- `jupyter-view:enter-command-mode`: enter command mode,
- `jupyter-view:focus-previous-cell`: focus previous cell,
- `jupyter-view:focus-next-cell`: focus next cell,
- `jupyter-view:focus-first-cell`: focus first cell,
- `jupyter-view:focus-last-cell`: focus last cell,
- `jupyter-view:select-previous-cell`: extend selection to previous cell,
- `jupyter-view:select-next-cell`: extend selection to next cell,
- `jupyter-view:save`: save notebook,
- `jupyter-view:save-as`: save notebook as,
- `jupyter-view:undo-cell-operation`: undo the latest notebook edit,
- `jupyter-view:redo-cell-operation`: redo the latest notebook edit,
- `jupyter-view:cut-cell`: cut cell,
- `jupyter-view:copy-cell`: copy cell,
- `jupyter-view:paste-cell-below`: paste cell below,
- `jupyter-view:paste-cell-above`: paste cell above,
- `jupyter-view:duplicate-cell`: duplicate cell,
- `jupyter-view:merge-cell-below`: merge with cell below,
- `jupyter-view:scroll-up` and `jupyter-view:scroll-down`: use Alt+Page Up or Alt+Page Down to scroll the notebook without changing the active cell,
- `jupyter-view:scroll-up-precisely` and `jupyter-view:scroll-down-precisely`: add Shift for a quarter of the normal step and speed.

Notebook scrolling in both command mode and cell editing uses **Scroll Step Distance**, **Scroll Step Duration** and **Smooth Scrolling** under **Core**. Cell text editors inherit these settings unless overridden in **Editor** or for a language.

Commands available in `.jupyter-output-container`:

- `jupyter-view:copy-output-selection`: copy the selected output text to the clipboard.

Use **Open…** in the tree view to choose Jupyter View or Text Editor for a notebook, or **New…** to create a notebook in the workspace center.

## Usage

Write inline math as `$x^2$` in Markdown cells. Use `$$` delimiters or a fenced `math` block for display equations. Lumine renders formulas locally with MathJax. Saved Markdown and LaTeX outputs also work without a running kernel or the Jupyter REPL package. HTML export embeds the rendered formulas as SVG for offline viewing.

HTML export renders up to 1 Mi UTF-16 units of source per Markdown cell or Markdown or LaTeX output. It allows up to 24 Mi additional UTF-16 units of generated markup across the notebook. Entries over these limits retain their source as escaped text.

## Services

- `launcher.provider`: provided to create new notebook items through Launcher.
- `background-tips.provider`: provided to explain notebook editing in an empty workspace.
- `mcp.tools`: provided to expose live notebook reads, cell operations, save/open/create and bounded change waits to connected MCP clients.
- `jupyter.adapter`: provided to describe notebook targets and route session results back into the dispatched notebook.
- [`jupyter.notebook`](docs/jupyter.notebook.md): provided to expose notebook documents, their editors, and the active notebook item to packages that need notebook-aware behavior.
- `search.adapter`: provided to let the search-panel package find and replace cell source in the active notebook.
- `linter.adapter`: provided to map linter diagnostics from the backing editor onto the visible notebook cells.
- `linter.ui`: provided to receive linter message updates so notebook scrollmap markers stay in sync with diagnostics.
- `navigation.adapter`: provided to show notebook markdown headings as a document outline, activating and revealing the cell on selection.
- `ide`: consumed to open notebooks on the language-server hub — each code cell becomes its own document for servers that understand notebooks, such as Basedpyright and Ruff.
- `autocomplete.watch-editor`: consumed to keep autocomplete active in notebook cell editors.
- `linter.editors`: consumed to register the backing source editor for linting, since only pane items are linted on their own, and each cell editor render-only so projected diagnostics draw inside the cells.
- `linter.lint`: consumed to refresh a notebook's backing editor when language server coverage changes.
- `jupyter.output`: consumed to render rich output with Jupyter REPL. Without it, notebooks still display Markdown, LaTeX, text, images and errors.
- `jupyter.execution`: consumed to execute captured notebook targets with separate acceptance and completion.
- `jupyter.kernel`: consumed to interrupt, restart, or shut down the kernel serving a notebook.
- `scrollmap.widget`: consumed to render notebook scrollmap markers in a standalone scrollbar widget.

## Integration

### `jupyter.notebook`

The service exposes `getActiveNotebook()` and `getDocumentRegistry()`. Consume it from your `package.json`:

```json
{
  "consumedServices": {
    "jupyter.notebook": {
      "versions": {
        "^1.0.0": "consumeJupyterNotebook"
      }
    }
  }
}
```

### `search.adapter`

While a notebook is the active pane item, `search-panel:show`, `search-panel:find-next`, `search-panel:find-previous`, `search-panel:replace-current`, and `search-panel:replace-all` operate on cell source:

- Search scans all cells and reports the total match count in the find panel.
- Navigation enters edit mode, scrolls to the matching cell, focuses its editor, and selects the current match so typing can immediately replace it.
- Markdown cells are searched by source text; navigation switches a rendered markdown cell to edit mode before selecting the text.
- Replace works across code, markdown, and raw cells and updates the notebook document model.

The adapter implements `search.adapter@2.0.0`. It searches immutable cell sources cooperatively, reports a lower bound while counting and an exact total on completion, and retains only the current result for decoration. Navigation can find a nearby result before counting completes. Replacement prepares every target cell first, validates source revisions and marker state, and publishes all cell roots and notebook model sources before notifying observers. Cancellation before publication preserves every cell; an observer failure after publication is reported as a committed edit.

Navigation headings use bounded title previews (256 UTF-16 units) and a presentation budget of 5,000 headings or 16 ms per collection. An incomplete outline contains an explicit “Outline incomplete” entry; these presentation limits do not change cell text or search coverage.

## Contributing

Got ideas to make this package better, found a bug, or want to help add new features? Just drop your thoughts on GitHub. Any feedback is welcome!
