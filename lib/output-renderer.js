const { Disposable, Emitter } = require("lumine");
const ServiceStack = require("./service-stack");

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
const providers = new ServiceStack();

function get() {
  return providers.current?.provider ?? null;
}

function notify(previous) {
  if (get() !== previous) emitter.emit("did-change");
}

module.exports = {
  consume(provider) {
    const edge = { provider };
    const previous = get();
    providers.add(edge);
    try {
      notify(previous);
    } catch (error) {
      providers.delete(edge);
      throw error;
    }

    return new Disposable(() => {
      const previous = get();
      providers.delete(edge);
      notify(previous);
    });
  },

  clear() {
    const previous = get();
    providers.clear();
    notify(previous);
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
