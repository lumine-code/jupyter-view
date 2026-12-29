/** @jsx etch.dom */
const etch = require("@lumine-code/etch");
const { escapeHtml, renderMarkdown, renderPlainMarkdown, renderLatex } = require("./markdown");

// Keep ordinary Markdown synchronous for cell measurement. Only materialized
// cells submit work, and unrelated parent updates reuse the completed markup.
class NotebookText {
  constructor(props) {
    this.setSource(props);
    etch.initialize(this);
  }

  setSource(props) {
    const previous = this.props;
    this.props = props;
    const changed =
      !previous ||
      previous.format !== props.format ||
      (previous.source !== props.source && !previous.source.equals?.(props.source));
    if (changed || props.deferred) {
      this.controller?.abort();
      this.controller = null;
    }
    let source;
    if (changed) {
      source = props.source.toString();
      if (props.format === "markdown" && !lumine.tools.markdown.mayContainMath(source)) {
        this.preview = null;
        this.html = renderPlainMarkdown(source);
      } else {
        this.preview = escapeHtml(source.slice(0, 2048).toWellFormed());
        this.html = null;
      }
    }
    // Drop both the serialized SVG and its DOM when leaving the viewport.
    // The parent preserves the measured height. Keep only a bounded preview
    // and rematerialize from the immutable source snapshot when needed.
    const release = props.deferred && this.preview !== null && this.html !== null;
    if (release) this.html = null;
    if (!props.deferred && this.html === null && !this.controller) {
      this.controller = new AbortController();
      this.typeset(source ?? props.source.toString(), this.controller.signal);
    }
    return (
      changed ||
      release ||
      previous.onClick !== props.onClick ||
      previous.className !== props.className
    );
  }

  async typeset(source, signal) {
    const render = this.props.format === "latex" ? renderLatex : renderMarkdown;
    let html;
    try {
      html = await render(source, signal);
    } catch (error) {
      if (!signal.aborted) throw error;
      return;
    }
    if (signal.aborted) return;
    this.controller = null;
    this.html = html;
    return etch.update(this);
  }

  render() {
    return (
      <div
        className={this.props.className}
        style={this.html === null ? { whiteSpace: "pre-wrap" } : {}}
        innerHTML={this.html ?? this.preview}
        onClick={this.props.onClick}
      />
    );
  }

  update(props) {
    if (this.setSource(props)) return etch.update(this);
  }

  destroy() {
    this.controller?.abort();
    return etch.destroy(this);
  }
}

module.exports = NotebookText;
