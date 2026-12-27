const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { TextBuffer } = require("lumine");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

describe("notebook source JSON codec", () => {
  const directories = [];
  // Snapshot mapping can yield whenever its time budget expires.
  beforeEach(() => {});
  afterEach(() => {
    for (const directory of directories.splice(0)) {
      fs.unlinkSync(path.join(directory, "text.json"));
      fs.rmdirSync(directory);
    }
  });
  const codec = () => require("../../lib/document/notebook-json");
  const root = (text) => {
    const buffer = new TextBuffer(text);
    const source = buffer.getTextSnapshot();
    buffer.destroy();
    return source;
  };
  const plain = (value) => {
    if (value && typeof value.subtext === "function") return value.toString();
    if (Array.isArray(value)) return value.map(plain);
    if (value && typeof value === "object")
      return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, plain(child)]));
    return value;
  };

  it("matches native boxed primitives, toJSON keys, omissions and sparse array values", async () => {
    function values() {
      const callable = () => {};
      callable.toJSON = (key) => `function:${key}`;
      const number = new Number(2);
      number.valueOf = () => 7;
      const string = new String("initial");
      string.toString = () => "converted";
      const array = [undefined, () => {}, Symbol("x")];
      array.length++;
      array.push({
        toJSON(key) {
          return key;
        },
      });
      return {
        number,
        string,
        boolean: new Boolean(false),
        date: new Date("2020-01-02T03:04:05Z"),
        invalidDate: new Date(NaN),
        nan: NaN,
        infinity: Infinity,
        negativeZero: -0,
        omit: {
          toJSON() {
            return undefined;
          },
        },
        callable,
        nested: {
          toJSON(key) {
            return {
              key,
              answer: 42,
              toJSON() {
                return "wrong second invocation";
              },
            };
          },
        },
        absent: undefined,
        functionValue() {},
        symbol: Symbol("omitted"),
        array,
      };
    }
    const expected = JSON.parse(JSON.stringify(values()));
    assert.deepEqual(JSON.parse((await codec().stringifySource(values())).toString()), expected);
    assert.deepEqual(
      JSON.parse((await codec().stringifySource(codec().captureValue(values()))).toString()),
      expected,
    );
    assert.equal(await codec().stringifySource(undefined), undefined);
    assert.equal(codec().stringifySmall(new String("x".repeat(200000))), null);
    await assert.rejects(codec().stringifySource({ bigint: Object(1n) }), TypeError);
  });

  it("does not inspect unrelated non-enumerable metadata accessors while recognizing sources", async () => {
    const metadata = { ordinary: true };
    Object.defineProperty(metadata, "chunks", {
      get() {
        throw new Error("Not a text source");
      },
    });
    assert.deepEqual(JSON.parse((await codec().stringifySource({ metadata })).toString()), {
      metadata: { ordinary: true },
    });
    assert.deepEqual(codec().captureValue({ metadata }), { metadata: { ordinary: true } });
  });

  it("captures repeated getters independently and retains immutable source roots", async () => {
    let count = 0;
    const shared = {
      get value() {
        return ++count;
      },
    };
    const source = root("old source");
    const input = { a: shared, b: shared, cells: [{ source }], metadata: { state: "old" } };
    const captured = codec().captureValue(input);
    input.metadata.state = "new";
    assert.equal(captured.a.value, 1);
    assert.equal(captured.b.value, 2);
    assert.equal(captured.cells[0].source, source);
    assert.equal(
      JSON.parse((await codec().stringifySource(captured)).toString()).metadata.state,
      "old",
    );
  });

  it("preserves own prototype keys and ignores spoofed wrapper tags", async () => {
    const metadata = JSON.parse('{"__proto__":{"kept":true},"constructor":"ordinary"}');
    const expected = { metadata: { ...metadata } };
    let tagReads = 0;
    Object.defineProperty(metadata, Symbol.toStringTag, {
      get() {
        tagReads++;
        return "Number";
      },
    });
    const captured = codec().captureValue({ metadata });
    assert.equal(Object.getPrototypeOf(captured.metadata), Object.prototype);
    assert.deepEqual(captured, expected);
    assert.deepEqual(JSON.parse(codec().stringifySmall(captured)), expected);
    assert.deepEqual(JSON.parse((await codec().stringifySource(captured)).toString()), expected);
    assert.equal(tagReads, 0);
  });

  it("reuses escaped immutable sources while recapturing nested metadata", async (t) => {
    const text = '😀\r\n"\\\u0000\ud800';
    const source = root(text);
    const proto = Object.getPrototypeOf(source);
    const stringify = proto.toString;
    let reads = 0;
    t.mock.method(proto, "toString", function (...args) {
      if (this === source) reads++;
      return stringify.apply(this, args);
    });
    const metadata = { nested: { state: "first" } };
    const cell = { source: [source], metadata };
    const first = codec().captureValue({ cells: [cell] });
    metadata.nested.state = "second";
    const second = codec().captureValue({ cells: [cell] });
    for (const [captured, state] of [
      [first, "first"],
      [second, "second"],
    ]) {
      const encoded = await codec().stringifySource(captured, { lineEnding: "\r\n" });
      assert.deepEqual(JSON.parse(encoded.toString()).cells[0], {
        source: [text],
        metadata: { nested: { state } },
      });
    }
    assert.equal(reads, 1);
  });

  it("round trips source arrays, escapes, CRLF, split Unicode and lone surrogates", async () => {
    const text = "a".repeat(32767) + '\ud83d\ude00\r\n\r\t\0\\"\ud800x\udc00';
    const first = root(text.slice(0, 32768));
    const source = first.replace(first.length, first.length, text.slice(32768));
    const input = {
      cells: [{ source }, { source: [source.subtext(0, 32768), source.subtext(32768)] }],
      metadata: { source: ["ordinary", 42] },
    };
    const encoded = await codec().stringifySource(input, { lineEnding: "\r\n" });
    const native = JSON.parse(encoded.toString());
    assert.equal(native.cells[0].source, text);
    assert.equal(native.cells[1].source.join(""), text);
    const decoded = await codec().parseSource(encoded);
    assert.equal(decoded.cells[0].source.toString(), text);
    assert.equal(decoded.cells[1].source.map((part) => part.toString()).join(""), text);
    assert.deepEqual(decoded.metadata.source, ["ordinary", 42]);
    assert.deepEqual(
      plain(await codec().parseSource('{"__proto__":{"safe":true},"a":1,"a":2}')),
      JSON.parse('{"__proto__":{"safe":true},"a":1,"a":2}'),
    );
  });

  it(
    "handles sparse sources beyond the runtime string limit without flattening",
    { timeout: 15000 },
    async () => {
      let source = root("a".repeat(32768));
      while (source.length <= require("node:buffer").constants.MAX_STRING_LENGTH)
        source = source.replace(source.length, source.length, source);
      const cache = new WeakMap();
      const encoded = await codec().stringifySource({ cells: [{ source }] }, { cache, indent: 0 });
      assert.ok(encoded.length > source.length);
      assert.equal(encoded.slice(0, 21), '{"cells":[{"source":"');
      const decoded = await codec().parseSource(encoded);
      assert.equal(decoded.cells[0].source.length, source.length);
      assert.equal(decoded.cells[0].source.equals(source), true);
      assert.equal(codec().stringifySmall({ cells: [{ source }] }), null);
    },
  );

  it(
    "keeps source chunk counts outside the metadata value budget",
    { timeout: 15000 },
    async () => {
      const json = root('{"cells":[{"source":[' + '"",'.repeat(1000000) + '"x"]}]}');
      const decoded = await codec().parseSource(json);
      assert.equal(decoded.cells[0].source[0].toString(), "x");
    },
  );

  it("rejects invalid source types and malformed JSON without partial results", async () => {
    for (const source of [null, false, 12, {}, [12], [[]], [{}]])
      await assert.rejects(
        codec().parseSource(JSON.stringify({ cells: [{ source }] })),
        SyntaxError,
      );
    for (const text of [
      "",
      "[1,]",
      '{"a":1,}',
      '{"a" 1}',
      '"\\u12x4"',
      '"\\x20"',
      '"unterminated',
      '"a\nb"',
      "true false",
      "01",
      "1.",
      "NaN",
      "[}",
    ])
      await assert.rejects(codec().parseSource(text), SyntaxError);
    const hugeNumber = '{"number":1' + "0".repeat(10000) + "}";
    assert.deepEqual(await codec().parseSource(hugeNumber), JSON.parse(hugeNumber));
  });

  it("enforces metadata/depth and encoder option budgets explicitly", async () => {
    let deep = {};
    for (let i = 0; i < 260; i++) deep = { next: deep };
    assert.throws(
      () => codec().captureValue(deep),
      (error) => error.code === "ERR_NOTEBOOK_METADATA_LIMIT",
    );
    await assert.rejects(codec().stringifySource({ metadata: "x".repeat(32 * 1024 * 1024 + 1) }), {
      code: "ERR_NOTEBOOK_METADATA_LIMIT",
    });
    for (const options of [
      { indent: -1 },
      { indent: 11 },
      { indent: 1.5 },
      { lineEnding: "bad" },
      { sortKeys: "yes" },
      { cache: new Map() },
    ])
      await assert.rejects(codec().stringifySource({}, options), TypeError);
    const cyclic = {};
    cyclic.self = cyclic;
    await assert.rejects(codec().stringifySource(codec().captureValue(cyclic)), TypeError);
  });

  it("cancels encoding, decoding and file reads while preserving input", async () => {
    const controller = new AbortController();
    controller.abort();
    const source = root("a".repeat(200000));
    await assert.rejects(
      codec().stringifySource({ cells: [{ source }] }, { signal: controller.signal }),
    );
    await assert.rejects(
      codec().parseSource('{"cells":[{"source":"a"}]}', { signal: controller.signal }),
    );
    let checks = 0;
    const encoded = await codec().stringifySource({ cells: [{ source }] });
    await assert.rejects(codec().parseSource(encoded, { isCurrent: () => ++checks < 4 }), {
      name: "AbortError",
    });
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lumine-notebook-json-")),
      file = path.join(directory, "text.json");
    const text = "a".repeat(65535) + "😀é\r\n";
    directories.push(directory);
    fs.writeFileSync(file, text);
    assert.equal((await codec().readFileSource(file)).toString(), text);
    await assert.rejects(codec().readFileSource(file, { signal: controller.signal }));
    assert.equal(source.length, 200000);
  });
});
