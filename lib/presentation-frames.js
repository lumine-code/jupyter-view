const { AnimationFrame } = require("lumine");

class PresentationFrames {
  constructor(element) {
    this.element = element;
    this.pending = new Set();
    this.destroyed = false;
  }

  request(callback, onCancel) {
    if (this.destroyed) {
      onCancel?.();
      return null;
    }
    // Layout, scrolling and cursor placement are independent requests.
    const request = { frame: new AnimationFrame(), callback, onCancel };
    this.pending.add(request);
    this.schedule(request);
    return request;
  }

  schedule(request) {
    const window = this.element.ownerDocument.defaultView;
    if (!window) return this.cancel(request);
    try {
      request.frame.schedule(window, (timestamp) => {
        if (this.pending.delete(request)) request.callback(timestamp);
      });
    } catch (error) {
      this.cancel(request);
      throw error;
    }
  }

  cancel(request) {
    if (!this.pending.delete(request)) return;
    request.frame.dispose();
    request.onCancel?.();
  }

  didAttachToWindow() {
    for (const request of this.pending) this.schedule(request);
  }

  destroy() {
    this.destroyed = true;
    for (const request of this.pending) this.cancel(request);
  }
}

module.exports = PresentationFrames;
