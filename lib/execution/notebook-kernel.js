const { Disposable, Emitter, ServiceSelection } = require("lumine");

const emitter = new Emitter();
const providers = new ServiceSelection();
let announcedEdge = null;

function getEdge() {
  return providers.current ?? null;
}

function announce(edge) {
  announcedEdge = edge;
  emitter.emit("did-change");
}

function notifySelectionChange() {
  const edge = getEdge();
  // The hub can retire an edge before its cleanup reaches this consumer.
  if (edge !== announcedEdge) announce(edge);
}

module.exports = {
  consume(provider, delivery) {
    const edge = { provider };
    const subscription = provider.onDidChangeKernelState(() => {
      if (getEdge() === edge) announce(edge);
    });
    const registration = providers.add(edge, delivery);
    try {
      notifySelectionChange();
    } catch (error) {
      registration.dispose();
      announcedEdge = getEdge();
      subscription.dispose();
      throw error;
    }

    return new Disposable(() => {
      registration.dispose();
      try {
        subscription.dispose();
      } finally {
        notifySelectionChange();
      }
    });
  },

  getEdge,

  onDidChange(callback) {
    return emitter.on("did-change", callback);
  },
};
