const { Disposable, Emitter, ServiceSelection } = require("lumine");

/**
 * The `jupyter.output` service, held where the views can reach it.
 *
 * jupyter-repl owns the renderers (and the heavy dependencies behind them —
 * MathJax, plotly, vega); this package renders stored notebook outputs through
 * that service instead of carrying drifting copies. The service can arrive
 * after a notebook is already on screen and go away when jupyter-repl
 * deactivates, so views subscribe and re-render on both edges.
 */
const emitter = new Emitter();
let selection = new ServiceSelection();
let announced = null;

function get() {
  return selection.current ?? null;
}

function notify() {
  const renderer = get();
  // The hub retires a delivery before calling its cleanup. Keep the last
  // announced renderer so views repaint even if get() already found a fallback.
  if (renderer === announced) return;
  announced = renderer;
  emitter.emit("did-change");
}

module.exports = {
  consume(provider, delivery) {
    const owner = selection;
    const edge = owner.add(provider, delivery);
    try {
      notify();
    } catch (error) {
      edge.dispose();
      if (selection === owner) announced = get();
      throw error;
    }

    return new Disposable(() => {
      edge.dispose();
      if (selection === owner) notify();
    });
  },

  clear() {
    selection.dispose();
    selection = new ServiceSelection();
    notify();
  },

  get,

  /**
   * Invoke the callback when the service arrives or goes away.
   * @param {Function} callback
   * @returns {Disposable}
   */
  onDidChange(callback) {
    return emitter.on("did-change", callback);
  },
};
