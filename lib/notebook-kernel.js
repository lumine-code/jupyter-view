const { Disposable, Emitter } = require("lumine");

const emitter = new Emitter();
let activeEdge = null;

module.exports = {
  consume(provider) {
    const edge = { provider };
    const subscription = provider.onDidChangeKernelState(() => {
      if (activeEdge === edge) emitter.emit("did-change");
    });
    activeEdge = edge;
    emitter.emit("did-change");

    return new Disposable(() => {
      subscription.dispose();
      if (activeEdge !== edge) return;
      activeEdge = null;
      emitter.emit("did-change");
    });
  },

  getEdge() {
    return activeEdge;
  },

  onDidChange(callback) {
    return emitter.on("did-change", callback);
  },
};
