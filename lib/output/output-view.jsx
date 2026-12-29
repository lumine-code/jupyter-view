/** @jsx etch.dom */
/**
 * OutputView - renders the outputs stored in a notebook cell.
 *
 * The rendering itself comes from jupyter-repl's `jupyter.output` service —
 * one implementation, one copy of the heavy renderers, shared by the whole
 * family. Without the service, core still renders Markdown and LaTeX beside
 * the built-in plain text, images, streams and errors.
 */

const etch = require("@lumine-code/etch");
const Anser = require("anser");
const outputRenderer = require("../output-renderer");
const { optionsForOutput } = require("./traceback-navigation");
const { MAX_RICH_SOURCE_UNITS, richOutput } = require("../presentation/markdown");
const NotebookText = require("../presentation/notebook-text");

function asText(value) {
  if (Array.isArray(value)) return value.join("");
  return value == null ? "" : String(value);
}

function asPlainText(value) {
  return Anser.ansiToText(asText(value));
}

const FALLBACK_IMAGE_MIMES = ["image/webp", "image/png", "image/jpeg", "image/gif"];

function renderFallbackOutput(output) {
  if (output.output_type === "stream") {
    return (
      <pre className={`output-stream output-${output.name || "stream"}`}>
        {asPlainText(output.text)}
      </pre>
    );
  }
  if (output.output_type === "error") {
    const traceback =
      output.traceback && output.traceback.length
        ? output.traceback
        : [`${output.ename || "Error"}: ${output.evalue || ""}`];
    return <pre className="output-error">{asPlainText(traceback.join("\n"))}</pre>;
  }
  if (output.output_type === "display_data" || output.output_type === "execute_result") {
    const data = output.data || {};
    const rich = richOutput(data);
    if (rich && rich.size <= MAX_RICH_SOURCE_UNITS)
      return (
        <NotebookText
          className={`output-${rich.format}`}
          format={rich.format}
          source={asText(rich.source)}
        />
      );
    const imageMime = FALLBACK_IMAGE_MIMES.find((mime) => data[mime]);
    if (imageMime) {
      const src = `data:${imageMime};base64,${asText(data[imageMime]).replace(/\s/g, "")}`;
      return <img className="output-image" src={src} draggable={false} />;
    }
    if (data["text/plain"]) {
      return <pre className="output-text">{asPlainText(data["text/plain"])}</pre>;
    }
    if (rich) return <pre className="output-text">{asText(rich.source)}</pre>;
    return null;
  }
  if (output.text) {
    return <pre className="output-text">{asPlainText(output.text)}</pre>;
  }
  return null;
}

function renderOutput(output, editor, service) {
  try {
    require("./output-budget").measure(output);
  } catch {
    return (
      <div className="text-warning">
        This output exceeds the rendering budget. Its complete stored data is preserved; open the
        notebook as text to inspect it.
      </div>
    );
  }
  if (!service) {
    return renderFallbackOutput(output);
  }
  return service.renderDisplay(
    service.normalizeOutput(output),
    editor ? optionsForOutput(editor, output) : {},
  );
}

class OutputView {
  constructor(props) {
    this.props = props;
    etch.initialize(this);

    // Re-render when the service arrives or goes away: a notebook restored at
    // startup can beat jupyter-repl's activation by a frame.
    this.serviceSubscription = outputRenderer.onDidChange(() => etch.update(this));

    // Block image drag-and-drop from outputs (catches imgs embedded in
    // text/html outputs that don't go through the image MIME branch).
    this.element.addEventListener("dragstart", (event) => {
      if (event.target?.tagName === "IMG") event.preventDefault();
    });
  }

  render() {
    const { outputs, maxHeight } = this.props;
    const renderer = outputRenderer.get();
    const style = maxHeight > 0 ? { maxHeight: `${maxHeight}px`, overflowY: "auto" } : {};

    return (
      <div className="jupyter-output-container">
        <div
          className="jupyter-outputs"
          style={style}
          attributes={{ "data-scroll-wheel": maxHeight > 0 ? "" : undefined }}
        >
          {(outputs || []).map((output, index) => (
            <OutputEntry
              key={index}
              index={index}
              output={output}
              text={output.output_type === "stream" ? output.text : undefined}
              editor={this.props.editor}
              renderer={renderer}
            />
          ))}
        </div>
      </div>
    );
  }

  update(props) {
    this.props = { ...this.props, ...props };
    return etch.update(this);
  }

  destroy() {
    this.serviceSubscription.dispose();
    return etch.destroy(this);
  }
}

class OutputEntry {
  constructor(props) {
    this.props = props;
    etch.initialize(this);
  }

  render() {
    const { index, output, editor, renderer } = this.props;
    return (
      <div
        className={`jupyter-output output-${output.output_type || "unknown"}`}
        attributes={{ "data-output-index": String(index) }}
      >
        {renderOutput(output, editor, renderer)}
      </div>
    );
  }

  update(props) {
    const { output, text, editor, renderer } = this.props;
    this.props = props;
    // A stream is merged in place. Other outputs are installed as whole records.
    if (
      props.output !== output ||
      props.text !== text ||
      props.editor !== editor ||
      props.renderer !== renderer
    ) {
      return etch.update(this);
    }
  }

  destroy() {
    return etch.destroy(this);
  }
}

module.exports = OutputView;
