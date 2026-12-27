/**
 * CellModel - Data model for individual notebook cells
 */

const { Emitter } = require("lumine");
const Anser = require("anser");
const cellSource = require("./cell-source");

function asPlainText(value) {
  const text = cellSource.snapshot(value || "").toString();
  return Anser.ansiToText(text).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

const streamStates = new WeakMap();

function streamText(value) {
  return cellSource.snapshot(value || "").toString();
}

function writeStream(state, text) {
  let start = 0;
  while (start < text.length) {
    let end = start;
    while (end < text.length && text[end] !== "\r" && text[end] !== "\n") end++;
    const piece = text.slice(start, end);
    if (piece) {
      state.line =
        state.line.slice(0, state.cursor) + piece + state.line.slice(state.cursor + piece.length);
      state.cursor += piece.length;
    }
    if (text[end] === "\n") {
      state.committed += state.line + "\n";
      state.line = "";
      state.cursor = 0;
    } else if (text[end] === "\r") {
      state.cursor = 0;
    }
    start = end + 1;
  }
}

function stateForStream(output) {
  let state = streamStates.get(output);
  if (!state) {
    state = { committed: "", line: "", cursor: 0 };
    streamStates.set(output, state);
    writeStream(state, streamText(output.text));
  }
  return state;
}

function updateStreamText(output, additionalText = "") {
  const state = stateForStream(output);
  writeStream(state, additionalText);
  output.text = state.committed + state.line;
}

function getOutputText(output) {
  if (!output) return "";
  if (output.output_type === "stream") {
    return asPlainText(output.text);
  }
  if (output.output_type === "error") {
    return asPlainText(
      [output.ename, output.evalue, ...(output.traceback || [])]
        .filter(Boolean)
        .flatMap((part, index) => (index ? ["\n", part] : [part])),
    );
  }
  const data = output.data || {};
  const text = data["text/plain"] || data["text/html"] || data["text/markdown"];
  return asPlainText(text);
}

class CellModel {
  #outputs;
  #sourceSnapshot;
  #sourceMutationGuard = null;
  constructor({ id, type, source, outputs, executionCount, metadata, attachments }) {
    this.id = id;
    this.type = type || "code";
    this.source = source || "";
    this.sourceRevision = 0;
    this.outputs = outputs || [];
    this.executionCount = executionCount;
    this.setMetadataFromNotebook(metadata);
    this.attachments = attachments;
    this.outputVisible = true;
    this.inputVisible = true;
    this.status = null; // null | "running"
    this.startTime = null;
    this.lastRunTime = null;
    this.lastRunTimeText = null;
    this._clearOnNextOutput = false;
    this.emitter = new Emitter();
  }

  _emitChange(category, reason) {
    this.emitter.emit("did-change", { category, reason });
  }

  setRunning() {
    // Defer flipping status to "running" so cells that finish in <50ms never
    // show the loader — avoids a visible flash on instant cells.  startTime is
    // recorded immediately so lastRunTime stays accurate.
    this.startTime = performance.now();
    this.lastRunTime = null;
    this.lastRunTimeText = null;
    if (this._runningTimer) clearTimeout(this._runningTimer);
    this._runningTimer = setTimeout(() => {
      this._runningTimer = null;
      if (this.startTime === null) return;
      this.status = "running";
      this._emitChange("transient", "running-status");
    }, 50);
  }

  clearRunning() {
    if (this._runningTimer) {
      clearTimeout(this._runningTimer);
      this._runningTimer = null;
    }
    // If execution finished without producing any output, the scheduled clear
    // is still pending: flush its output wipe now so we don't leave stale
    // previous-run outputs lingering after the cell has visibly completed.
    // executionCount is *not* touched: the new run's count was set via
    // setExecutionCount before clearRunning ran, and that's what we want to
    // keep displayed.
    const clearedPendingOutputs = !!this._pendingClearTimer;
    if (this._pendingClearTimer) {
      clearTimeout(this._pendingClearTimer);
      this._pendingClearTimer = null;
      this._pendingClearOptions = null;
      this.outputs = [];
    }
    if (this.startTime !== null) {
      this.lastRunTime = performance.now() - this.startTime;
    }
    this.status = null;
    this.startTime = null;
    this._emitChange(
      clearedPendingOutputs ? "runtime" : "transient",
      clearedPendingOutputs ? "clear-outputs" : "running-status",
    );
  }

  resetTimer() {
    if (this._runningTimer) {
      clearTimeout(this._runningTimer);
      this._runningTimer = null;
    }
    this.status = null;
    this.startTime = null;
    this.lastRunTime = null;
    this.lastRunTimeText = null;
    this._emitChange("transient", "runtime-timer");
  }

  setLastRunTime(lastRunTime, lastRunTimeText = null) {
    this.lastRunTime = lastRunTime;
    this.lastRunTimeText = lastRunTimeText;
    this._emitChange("transient", "runtime-timer");
  }

  setType(type) {
    this.#sourceMutationGuard?.();
    if (["code", "markdown", "raw"].includes(type)) {
      this.type = type;
      if (type !== "code") {
        this.outputs = [];
        this.executionCount = null;
      }
      this._emitChange("history", "cell-type");
    }
  }

  setSource(source) {
    this.source = source;
    this.sourceRevision++;
    this._emitChange("history", "cell-source");
  }

  get source() {
    return this.#sourceSnapshot.toString();
  }

  set source(value) {
    this.#sourceMutationGuard?.();
    this.#sourceSnapshot = cellSource.snapshot(value);
  }

  getSourceSnapshot() {
    return this.#sourceSnapshot;
  }

  setMetadataFromNotebook(metadata, preserveOutputStatus = false) {
    this.metadata = metadata || {};
    const marker = this.metadata.jupyter_view?.output_incomplete;
    if (!preserveOutputStatus) this.outputIncomplete = typeof marker === "string" ? marker : null;
    if (marker !== undefined) {
      const plugin = { ...this.metadata.jupyter_view };
      delete plugin.output_incomplete;
      this.metadata = { ...this.metadata };
      if (Object.keys(plugin).length) this.metadata.jupyter_view = plugin;
      else delete this.metadata.jupyter_view;
    }
  }

  getSourceText(maxLength = Infinity) {
    if (!this.#sourceSnapshot.canMaterialize(maxLength))
      throw Object.assign(
        new RangeError(
          "Notebook cell source exceeds the requested string budget; use its immutable source snapshot.",
        ),
        { code: "ERR_NOTEBOOK_SOURCE_LIMIT" },
      );
    return this.source;
  }

  setSourceMutationGuard(guard) {
    this.#sourceMutationGuard?.();
    this.#sourceMutationGuard = guard;
  }

  /**
   * The cell's own language id, when a grammar was picked for it explicitly.
   * Stored under metadata.vscode.languageId — the key VS Code reads and
   * writes for per-cell language overrides — so it survives the file.
   */
  getLanguage() {
    return this.metadata?.vscode?.languageId || null;
  }

  setLanguage(languageId) {
    this.#sourceMutationGuard?.();
    const normalized = languageId || null;
    if (this.getLanguage() === normalized) return;

    if (normalized) {
      this.metadata = {
        ...this.metadata,
        vscode: { ...this.metadata?.vscode, languageId: normalized },
      };
    } else {
      const vscode = { ...this.metadata?.vscode };
      delete vscode.languageId;
      this.metadata = { ...this.metadata };
      if (Object.keys(vscode).length > 0) {
        this.metadata.vscode = vscode;
      } else {
        delete this.metadata.vscode;
      }
    }
    this._emitChange("history", "cell-language");
  }

  setExecutionCount(count) {
    this.executionCount = count;
    this._emitChange("runtime", "execution-count");
  }

  get outputs() {
    return this.#outputs;
  }

  set outputs(outputs) {
    if (this.#outputs === outputs) return;
    this.#outputs = outputs;
    this.outputBudget?.replace(this);
  }

  /**
   * Add output to the cell. Adjacent streams with the same name are merged.
   */
  addOutput(output) {
    if (this.outputIncomplete && !this.hasPendingClear() && !this._clearOnNextOutput) return false;
    const budget = require("../output/output-budget");
    let cost;
    try {
      cost = budget.assertOutput(this, output);
    } catch (error) {
      // Cancel a pending clear so a rejected first output cannot erase the
      // complete result from the preceding execution.
      clearTimeout(this._pendingClearTimer);
      this._pendingClearTimer = null;
      this._pendingClearOptions = null;
      this._clearOnNextOutput = false;
      this.outputIncomplete = error.message;
      lumine.notifications.addError("Notebook output is incomplete", {
        detail: error.message,
        dismissable: true,
      });
      this._emitChange("runtime", "output-incomplete");
      return false;
    }
    this._flushPendingClear();
    this.outputIncomplete = null;
    if (this._clearOnNextOutput) {
      this._clearOnNextOutput = false;
      this.outputs = [];
    }
    const previous = this.outputs[this.outputs.length - 1];
    if (
      previous &&
      previous.output_type === "stream" &&
      output?.output_type === "stream" &&
      previous.name === output.name
    ) {
      updateStreamText(previous, streamText(output.text));
      this.outputBudget?.accept(this, budget.measure(previous) - cost.previousUnits, 0);
    } else if (output) {
      if (output.output_type === "stream") updateStreamText(output);
      this.outputs.push(output);
      this.outputBudget?.accept(
        this,
        output.output_type === "stream" ? budget.measure(output) : cost.incoming,
        1,
      );
    }

    this._emitChange("runtime", "cell-output");
    return true;
  }

  /**
   * Handle a kernel clear_output message (IPython.display.clear_output).
   * Only wipes outputs: execution count and runtime status stay intact.
   * With wait=true the clear is deferred until the next output arrives,
   * so live-updating loops don't flicker.
   */
  applyClearOutput(wait = false) {
    if (wait) {
      this._clearOnNextOutput = true;
      return;
    }
    this._clearOnNextOutput = false;
    this.outputIncomplete = null;
    this._flushPendingClear();
    this.outputs = [];
    this._emitChange("runtime", "clear-outputs");
  }

  clearOutputs(options = {}) {
    this.outputIncomplete = null;
    if (this._pendingClearTimer) {
      clearTimeout(this._pendingClearTimer);
      this._pendingClearTimer = null;
      this._pendingClearOptions = null;
    }
    this._clearOnNextOutput = false;
    this.outputs = [];
    this.executionCount = null;
    if (!options.preserveRuntime) {
      this.status = null;
      this.startTime = null;
      this.lastRunTime = null;
      this.lastRunTimeText = null;
    }
    this._emitChange("runtime", "clear-outputs");
  }

  // Defer wiping the *previous run's* outputs so instant cells don't flash
  // an empty output area between "previous outputs" and "new outputs".  The
  // new run's executionCount is set independently via setExecutionCount and
  // must not be touched here, otherwise the new [N] indicator gets nulled
  // back to empty.  If new output arrives before the timer fires, addOutput
  // flushes the wipe synchronously so the new output replaces (not appends
  // to) the previous run.  If the timer fires with no new output, the wipe
  // happens at the scheduled time.
  scheduleClearOutputs(options = {}, delayMs = 50) {
    if (this._pendingClearTimer) clearTimeout(this._pendingClearTimer);
    this._pendingClearOptions = options;
    this._pendingClearTimer = setTimeout(() => {
      this._pendingClearTimer = null;
      this._pendingClearOptions = null;
      this.outputs = [];
      this._emitChange("runtime", "clear-outputs");
    }, delayMs);
  }

  _flushPendingClear() {
    if (!this._pendingClearTimer) return;
    clearTimeout(this._pendingClearTimer);
    this._pendingClearTimer = null;
    this._pendingClearOptions = null;
    this.outputs = [];
  }

  hasPendingClear() {
    return this._pendingClearTimer !== null && this._pendingClearTimer !== undefined;
  }

  toggleOutputVisibility() {
    this.outputVisible = !this.outputVisible;
    this._emitChange("transient", "output-visibility");
  }

  toggleInputVisibility() {
    this.inputVisible = !this.inputVisible;
    this._emitChange("transient", "input-visibility");
  }

  getDisplaySource() {
    return this.source;
  }

  hasOutput() {
    return this.outputs && this.outputs.length > 0;
  }

  /**
   * Get plain text representation of outputs
   */
  getOutputText() {
    return cellSource
      .snapshot(
        (this.outputs || [])
          .map(getOutputText)
          .filter(Boolean)
          .flatMap((part, index) => (index ? ["\n", part] : [part])),
      )
      .toString();
  }

  /**
   * Convert cell to notebook JSON format
   */
  toJSON({ textSnapshots = false, sourceObjects = false } = {}) {
    const cell = {
      id: this.id,
      cell_type: this.type,
      metadata: this.metadata,
      ...(textSnapshots
        ? { sourceSnapshot: this.getSourceSnapshot() }
        : {
            source: sourceObjects
              ? this.getSourceSnapshot().length
                ? [this.getSourceSnapshot()]
                : []
              : cellSource.notebookSource(this.getSourceSnapshot()),
          }),
    };

    if (this.type === "code") {
      if (this.outputIncomplete)
        cell.metadata = {
          ...cell.metadata,
          jupyter_view: {
            ...cell.metadata?.jupyter_view,
            output_incomplete: this.outputIncomplete,
          },
        };
      cell.execution_count = this.executionCount;
      cell.outputs = (this.outputs || []).map((output) => {
        // Jupyter's transient display IDs belong to the live session, never
        // the notebook file. Preserve them on the runtime output for updates.
        const persistentOutput = { ...output };
        delete persistentOutput.transient;
        return persistentOutput;
      });
    } else if (this.attachments !== undefined) {
      cell.attachments = this.attachments;
    }

    return cell;
  }

  onDidChange(callback) {
    return this.emitter.on("did-change", callback);
  }

  destroy() {
    this.#sourceMutationGuard?.();
    this.outputBudget?.remove(this);
    this.outputBudget = null;
    clearTimeout(this._runningTimer);
    clearTimeout(this._pendingClearTimer);
    this._runningTimer = null;
    this._pendingClearTimer = null;
    this.emitter.dispose();
  }
}

module.exports = CellModel;
