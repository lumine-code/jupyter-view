const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const PresentationFrames = require("../../lib/presentation-frames");

describe("Notebook presentation frames", () => {
  function nativeWindow(t) {
    return {
      callbacks: [],
      requestAnimationFrame(callback) {
        return this.callbacks.push(callback);
      },
      cancelAnimationFrame: t.mock.fn(),
    };
  }

  it("moves a pending layout callback to the new window without losing or repeating it", (t) => {
    const first = nativeWindow(t);
    const second = nativeWindow(t);
    const element = { ownerDocument: { defaultView: first } };
    const frames = new PresentationFrames(element);
    const callback = t.mock.fn();
    frames.request(callback);
    element.ownerDocument = { defaultView: second };
    frames.didAttachToWindow();
    assert.deepEqual(
      first.cancelAnimationFrame.mock.calls.map((call) => call.arguments),
      [[1]],
    );
    assert.equal(second.callbacks.length, 1);
    first.callbacks[0](10000);
    assert.equal(callback.mock.callCount(), 0);
    second.callbacks[0](42);
    assert.deepEqual(
      callback.mock.calls.map((call) => call.arguments),
      [[42]],
    );
    frames.destroy();
  });

  it("cancels a retained request through its current owner after migration", (t) => {
    const first = nativeWindow(t);
    const second = nativeWindow(t);
    const element = { ownerDocument: { defaultView: first } };
    const frames = new PresentationFrames(element);
    const callback = t.mock.fn();
    const request = frames.request(callback);
    element.ownerDocument = { defaultView: second };
    frames.didAttachToWindow();
    frames.cancel(request);
    assert.deepEqual(
      second.cancelAnimationFrame.mock.calls.map((call) => call.arguments),
      [[1]],
    );
    second.callbacks[0](42);
    assert.equal(callback.mock.callCount(), 0);
    frames.destroy();
  });

  it("keeps independent requests and their ordering on a repeated attachment", (t) => {
    const window = nativeWindow(t);
    const frames = new PresentationFrames({ ownerDocument: { defaultView: window } });
    const events = [];
    frames.request((time) => events.push(["scroll", time]));
    frames.request((time) => events.push(["reveal", time]));
    frames.didAttachToWindow();
    assert.equal(window.callbacks.length, 2);
    for (const deliver of window.callbacks) deliver(31);
    assert.deepEqual(events, [
      ["scroll", 31],
      ["reveal", 31],
    ]);
    assert.ok(frames.pending.size === 0);
    frames.destroy();
  });

  it("retires every pending frame when the notebook is destroyed", (t) => {
    const window = nativeWindow(t);
    const frames = new PresentationFrames({ ownerDocument: { defaultView: window } });
    const callback = t.mock.fn();
    const onCancel = t.mock.fn();
    frames.request(callback, onCancel);
    frames.request(callback, onCancel);
    frames.destroy();
    for (const frame of window.callbacks) frame(0);
    assert.equal(window.cancelAnimationFrame.mock.callCount(), 2);
    assert.equal(callback.mock.callCount(), 0);
    assert.equal(onCancel.mock.callCount(), 2);
    assert.equal(frames.request(callback, onCancel), null);
    assert.equal(onCancel.mock.callCount(), 3);
  });

  it("releases the request when the target window cannot schedule a frame", (t) => {
    const window = nativeWindow(t);
    const frames = new PresentationFrames({ ownerDocument: { defaultView: window } });
    t.mock.method(window, "requestAnimationFrame", () => {
      throw new Error("window closed");
    });
    const cancel = t.mock.fn();
    assert.throws(
      () => frames.request(() => {}, cancel),
      (error) => error instanceof Error && error.message === "window closed",
    );
    assert.ok(frames.pending.size === 0);
    frames.destroy();
    assert.equal(cancel.mock.callCount(), 1);
  });
});
