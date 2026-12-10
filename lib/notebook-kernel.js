const { Disposable, Emitter } = require("lumine");
const ServiceStack = require("./service-stack");

const emitter = new Emitter();
const providers = new ServiceStack();

module.exports = {
  consume(provider) {
    const edge = { provider };
    const subscription = provider.onDidChangeKernelState(() => {
      if (providers.current === edge) emitter.emit("did-change");
    });
    providers.add(edge);
    try {
      emitter.emit("did-change");
    } catch (error) {
      providers.delete(edge);
      subscription.dispose();
      throw error;
    }

    return new Disposable(() => {
      const active = providers.current === edge;
      providers.delete(edge);
      try {
        subscription.dispose();
      } finally {
        if (active) emitter.emit("did-change");
      }
    });
  },

  getEdge() {
    return providers.current;
  },

  onDidChange(callback) {
    return emitter.on("did-change", callback);
  },
};
