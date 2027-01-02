import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { load, loadAll, loadJSON, dump, version, events } from "../src/index.js";

// The cross-runtime event fixture set (leptris/yeptris#886 item 5):
// canonical inputs + their expected normalized event sequences, one
// vocabulary shared with the ruby/py/rs faces. The vocabulary is
// documented as data in the file itself.
const FIXTURES = JSON.parse(
  readFileSync(new URL("./fixtures/events.json", import.meta.url), "utf8"));

test("version reports the engine", async () => {
  const v = await version();
  assert.match(v, /^0\.6\.\d+/);
});

test("load: block map to a JS object", async () => {
  const doc = await load("name: yeptris\nlangs:\n- c\n- rust\n");
  assert.deepEqual(doc, { name: "yeptris", langs: ["c", "rust"] });
});

test("load: nested + flow + scalars", async () => {
  const doc = await load(
    "meta:\n  star: true\n  count: 42\n  pi: 3.5\n  none: null\nflow: [1, 2]\n");
  assert.deepEqual(doc, {
    meta: { star: true, count: 42, pi: 3.5, none: null },
    flow: [1, 2],
  });
});

test("load: malformed input carries line/column", async () => {
  await assert.rejects(
    () => load("a: [1,\n"),
    (e) => e.name === "YamlError" && e.line >= 1);
});

// ---- strict-JSON text: the native floor (#86) ----------------------------
//
// JSON is a subset of YAML 1.2, so load(json) has to answer the tree
// JSON.parse answers — and no route through the wasm boundary builds
// JavaScript values faster than V8's own parser (0.6.110's engine JSON
// wire sat at 0.33x on the 2.3 MB audit fixture). The parse is the
// probe: what it refuses is not JSON and rides the engine route.

test("load: strict-JSON text answers exactly what JSON.parse answers", async () => {
  const text = '{"b":1,"1":2,"a":3,"__proto__":{"x":1},"big":1e400,"neg":0,' +
               '"esc":"\\n\\u00e9\\ud83d\\ude00"}';
  const mine = await load(text);
  const native = JSON.parse(text);
  assert.equal(JSON.stringify(mine), JSON.stringify(native));
  // V8's own key order (integer-like keys first), its own spelling of
  // the specials — the same builder produced both trees
  assert.deepEqual(Object.keys(mine), Object.keys(native));
  assert.equal(Object.getPrototypeOf(mine), Object.prototype);
  assert.ok(Object.prototype.hasOwnProperty.call(mine, "__proto__"));
  assert.equal(mine.big, Infinity);
  assert.equal(mine.neg, 0);
  assert.equal(mine.esc, native.esc);
  assert.deepEqual(await loadAll(text), [native]);
  // a validation gate still runs first, on the engine's parse
  await assert.rejects(
    () => load('{"a":1,"a":2}', { schema: "core" }),
    (e) => e.name === "ValidationError" && e.diagnostics[0].keyword === "duplicateKey");
  assert.deepEqual(
    (await load('{"a":1,"a":2}', { schema: "core", collect: true })).document,
    { a: 2 });
  // padded, and scalar-rooted
  assert.deepEqual(await load(' \n{"a": [1, {"b": null}]}\n\t'), { a: [1, { b: null }] });
  assert.equal(await load("42"), 42);
  assert.equal(await load("true"), true);
  assert.equal(await load("null"), null);
  assert.equal(await load('"x"'), "x");
  assert.deepEqual(await loadAll("42"), [42]);
  // nesting past the engine's own cap answers the tree (0.6.110 raised
  // YamlError there; V8 reads it)
  const deep = "[".repeat(1500) + "1" + "]".repeat(1500);
  let v = await load(deep);
  let depth = 0;
  while (Array.isArray(v)) {
    depth++;
    v = v[0];
  }
  assert.equal(depth, 1500);
  assert.equal(v, 1);
});

test("load: what JSON.parse refuses rides the engine route unchanged", async () => {
  // YAML, and the JSON look-alikes YAML accepts
  assert.deepEqual(await load("a: 1\nb:\n- x\n"), { a: 1, b: ["x"] });
  assert.deepEqual(await load("{a: 1}"), { a: 1 });
  assert.deepEqual(await load("[1, 2,]"), [1, 2]);
  assert.deepEqual(await load("- 1\n---\n- 2\n"), [1]); // the FIRST document
  assert.deepEqual(await loadAll("- 1\n---\n- 2\n"), [[1], [2]]);
  assert.deepEqual(await load("﻿{\"a\":1}"), { a: 1 }); // the engine strips a BOM
  // an empty / comment-only stream answers the engine's empty output —
  // which meets JSON.parse's own SyntaxError, as it always has
  await assert.rejects(() => load(""), SyntaxError);
  await assert.rejects(() => load("# just a comment\n"), SyntaxError);
  await assert.rejects(() => load("a: [1,\n"), (e) => e.name === "YamlError" && e.line >= 1);
  await assert.rejects(() => load("{"), (e) => e.name === "YamlError" && e.line >= 1);
  await assert.rejects(() => loadAll("a: [1,\n"), (e) => e.name === "YamlError");
  // a non-string input is refused the way it always was (the crossing's
  // own TypeError — JSON.parse's ToString coercion never gets a chance)
  await assert.rejects(() => load(42), TypeError);
});

// ---- multi-document streams (loadAll) ----

test("loadAll: a multi-document stream yields every document", async () => {
  assert.deepEqual(await loadAll("a: 1\n---\nb: 2\n"), [{ a: 1 }, { b: 2 }]);
});

test("loadAll: a single-document stream yields a length-1 array", async () => {
  assert.deepEqual(await loadAll("name: yeptris\n"), [{ name: "yeptris" }]);
});

test("loadAll: empty and comment-only streams yield an empty array", async () => {
  // the engine answers a content-less stream with zero documents
  assert.deepEqual(await loadAll(""), []);
  assert.deepEqual(await loadAll("# just a comment\n"), []);
});

test("loadAll: empty documents ride the stream as null", async () => {
  assert.deepEqual(await loadAll("---\n---\n"), [null, null]);
  assert.deepEqual(await loadAll("a: 1\n---\n"), [{ a: 1 }, null]);
  assert.deepEqual(await loadAll("a: 1\n--- # explicit\n---\nb: 2\n"),
                   [{ a: 1 }, null, { b: 2 }]);
});

test("loadAll: scalars, sequences and styles mirror load()", async () => {
  assert.deepEqual(await loadAll("1\n---\n2\n---\n3\n"), [1, 2, 3]);
  assert.deepEqual(await loadAll("- 1\n- 2\n---\n- 3\n"), [[1, 2], [3]]);
  // plain typed vs quoted/tagged forced-string, block scalars kept
  assert.deepEqual(
    await loadAll('a: !!str 42\n---\nb: "42"\n---\nc: |\n  l1\n'),
    [{ a: "42" }, { b: "42" }, { c: "l1\n" }]);
});

test("loadAll: aliases project to null and anchors drop (the JSON law)", async () => {
  // the JSON projection dereferences aliases to null (bounded — the
  // emitter's emit_alias_ex law); anchors spell nothing in JSON
  const src = "a: &x 1\nb: *x\nc:\n- k\n- *x\n";
  assert.deepEqual(await load(src), { a: 1, b: null, c: ["k", null] });
  assert.deepEqual(await loadAll(src), [{ a: 1, b: null, c: ["k", null] }]);
});

test("loadAll: options is accepted and reserved", async () => {
  assert.deepEqual(await loadAll("a: 1\n", {}), [{ a: 1 }]);
});

test("loadAll: malformed input carries line/column", async () => {
  await assert.rejects(
    () => loadAll("a: [1,\n---\nb: 2\n"),
    (e) => e.name === "YamlError" && e.line >= 1);
});

test("load: a multi-document stream answers with the FIRST document", async () => {
  // pinned: load() is the single-document form and json.h's contract
  // is "serializes the document's FIRST document". Before the fix the
  // multi-doc forest serialized EMPTY and load() died in JSON.parse
  // with a raw SyntaxError (not a YamlError).
  assert.deepEqual(await load("a: 1\n---\nb: 2\n"), { a: 1 });
  assert.equal(await loadJSON("a: 1\n---\nb: 2\n"), '{"a":1}');
});

test("loadJSON: byte-minimal JSON (#86)", async () => {
  // no padding space after ':' and none between members — the shape
  // JSON.stringify answers (0.6.110 wrote `{"a": 1}`)
  assert.equal(await loadJSON('{ "a" : [1, 2] , "b" : {} }'), '{"a":[1,2],"b":{}}');
  assert.equal(await loadJSON('{\n  "a": 1,\n  "b": [\n    1,\n    2\n  ]\n}\n'), '{"a":1,"b":[1,2]}');
  // no trailing newline either (the engine's render closes with one)
  assert.equal(await loadJSON("a: 1\n"), '{"a":1}');
  // a text that already carries no insignificant whitespace IS its own
  // compact form: the caller's own string answers
  const minimal = '{"a":[1,2],"b":{}}';
  assert.equal(await loadJSON(minimal), minimal);
  // the value is the document's, whichever door answered
  const floats = await loadJSON("- 1.50\n- 1e-7\n");
  assert.deepEqual(JSON.parse(floats), [1.5, 1e-7]);
  assert.ok(!floats.includes(" "), "YAML in: the compact render");
  // strict-JSON text keeps the document's OWN spelling (escapes, number
  // text) — the same value, where the engine's render would re-print it
  assert.equal(await loadJSON("[1.50, 1e-7]"), "[1.50,1e-7]");
  assert.equal(await loadJSON(String.raw`{"a":"A\n"}`), String.raw`{"a":"A\n"}`);
});

test("loadJSON: malformed input carries the engine's line/column", async () => {
  await assert.rejects(
    () => loadJSON("a: [1,\n"),
    (e) => e.name === "YamlError" && e.line >= 1);
});

test("dump: JSON value to canonical YAML", async () => {
  const yaml = await dump({ name: "yeptris", langs: ["c", "rust"] });
  const back = await load(yaml);
  assert.deepEqual(back, { name: "yeptris", langs: ["c", "rust"] });
});

test("dump: JSON text to canonical YAML", async () => {
  const yaml = await dump('{"a": {"b": [true, null]}}');
  const back = await load(yaml);
  assert.deepEqual(back, { a: { b: [true, null] } });
});

// ---- dump options (js-yaml parity over emit.h's yeptris_emit_options) ----

// BLOCK is the default (#86): the shape js-yaml answers. 0.6.110 emitted
// flow style — the JSON wire's recorded styles, re-emitted — at 2.7x
// js-yaml's bytes on a 2.9 MB document, with no way to ask for block.
test("dump: BLOCK style is the default (js-yaml's shape)", async () => {
  assert.equal(await dump({ name: "yeptris", langs: ["c", "rust"] }),
               "name: yeptris\nlangs:\n- c\n- rust\n");
  assert.equal(await dump('{"a": {"b": [true, null]}}'), "a:\n  b:\n  - true\n  - null\n");
  // the value door and the JSON-text door answer the same bytes
  assert.equal(await dump({ a: [1, { b: [[2], 3] }], c: {}, d: [] }),
               await dump('{"a":[1,{"b":[[2],3]}],"c":{},"d":[]}'));
});

test("dump: scalar styles — plain where it re-parses as the same string", async () => {
  // typed words take single quotes (a plain `true` would re-parse as a
  // bool); the empty string takes quotes; syntax-unsafe plains are
  // demoted by the emitter; line breaks answer a literal block
  const doc = {
    s: "x", t: "true", n: 42, f: 1.5, b: false, z: null, e: "", m: "a: b",
    q: "it's", ml: "l1\nl2", nul: "null", hex: "0x1F", date: "2023-01-02",
  };
  const yaml = await dump(doc);
  assert.equal(
    yaml,
    "s: x\n" +
    "t: 'true'\n" +
    "n: 42\n" +
    "f: 1.5\n" +
    "b: false\n" +
    "z: null\n" +
    "e: ''\n" +
    "m: 'a: b'\n" +
    "q: it's\n" +
    "ml: |-\n" +
    "  l1\n" +
    "  l2\n" +
    "nul: 'null'\n" +
    "hex: '0x1F'\n" +
    "date: 2023-01-02\n");
  assert.deepEqual(await load(yaml), doc);
});

test("dump: flow: true is the 0.6.110 flow form", async () => {
  // flow collections, double-quoted keys and strings — what the default
  // answered before #86 (js-yaml's flowLevel: 0)
  const doc = { name: "yeptris", langs: ["c", "rust"] };
  const flow = await dump(doc, { flow: true });
  assert.equal(flow, '{"name": "yeptris", "langs": ["c", "rust"]}\n');
  assert.equal(flow, await dump(doc, { flow: true, lineWidth: 80 }));
  assert.equal(await dump(doc, { flow: false }), await dump(doc));
});

test("dump: JSON text takes the block door, YAML text the fidelity door", async () => {
  // JSON is what `dump(text)` documents; it answers block style now
  assert.equal(await dump("[1, 2]"), "- 1\n- 2\n");
  assert.equal(await dump('"hi"'), "hi\n");
  assert.equal(await dump("42"), "42\n");
  // YAML text (undocumented, long accepted) keeps 0.6.110's answer
  // byte for byte: recorded styles re-emitted
  assert.equal(await dump("a:\n- 1\nb: [x, y]\n"), "a:\n- 1\nb: [x, y]\n");
  assert.equal(await dump("a: 'x'\n"), "a: 'x'\n");
  assert.equal(await dump("a: !!str 1\n"), "a: !!str 1\n");
  assert.equal(await dump("a: &x 1\nb: *x\n"), "a: &x 1\nb: *x\n");
});

// 13 flow items: the emitter folds past a line's width, so the default
// (80) wraps while a huge width cannot
const LONG_ROW = {
  k: ["aaaa", "bbbb", "cccc", "dddd", "eeee", "ffff", "gggg", "hhhh",
      "iiii", "jjjj", "kkkk", "llll", "mmmm"],
};

test("dump: lineWidth folds flow collections past the column", async () => {
  const folded = await dump(LONG_ROW, { flow: true }); // the 80 default folds
  const wide = await dump(LONG_ROW, { flow: true, lineWidth: 100000 });
  assert.notEqual(folded, wide, "the default must fold a long flow seq");
  assert.ok(folded.includes("\n"), "the folded form carries newlines");
  // the emitter always writes a trailing newline — strip it before
  // judging interior folds
  assert.ok(!wide.trimEnd().includes("\n"), "a huge width must not fold");
  assert.deepEqual(await load(folded), LONG_ROW, "folded form re-parses");
  assert.deepEqual(await load(wide), LONG_ROW, "unfolded form re-parses");
});

test("dump: lineWidth -1 disables folding (js-yaml's unlimited)", async () => {
  const unlim = await dump(LONG_ROW, { flow: true, lineWidth: -1 });
  assert.equal(unlim, await dump(LONG_ROW, { flow: true, lineWidth: 100000 }));
});

test("dump: a narrower width folds tighter", async () => {
  const narrow = await dump(LONG_ROW, { flow: true, lineWidth: 20 });
  const folded = await dump(LONG_ROW, { flow: true }); // the 80 default
  assert.ok(
    narrow.split("\n").length > folded.split("\n").length,
    `width 20 must fold tighter than 80:\n${narrow}`);
  assert.deepEqual(await load(narrow), LONG_ROW, "the tight fold re-parses");
});

test("dump: lineWidth rides the block door too (long plain scalars)", async () => {
  // in block style the width is the fold column of a long plain scalar
  // (the engine's block_fold; its default is the engine's to pick)
  const doc = { d: "word ".repeat(40).trim() };
  const unlim = await dump(doc, { lineWidth: -1 });
  assert.ok(!unlim.trimEnd().includes("\n"), "-1 never folds a block scalar");
  assert.deepEqual(await load(unlim), doc);
  assert.deepEqual(await load(await dump(doc)), doc);
  assert.equal(await dump(doc, { lineWidth: 40 }), await dump(doc, { lineWidth: 40, flow: false }));
});

test("dump: canonical rides the engine's fixed form", async () => {
  const doc = { a: 1, b: "x", c: [1, 2] };
  const canon = await dump(doc, { canonical: true });
  assert.notEqual(canon, await dump(doc), "canonical differs from block style");
  assert.ok(canon.includes("{"), "canonical spells flow collections");
  assert.ok(canon.includes('"x"'), "canonical quotes strings");
  // the canonical law: a parse of the output re-serializes byte-identically
  assert.equal(await dump(await load(canon), { canonical: true }), canon);
  // flow does not reshape the fixed form
  assert.equal(await dump(doc, { canonical: true, flow: true }), canon);
});

test("dump: default options match the no-options dump byte-for-byte", async () => {
  // the wasm bridge's defaults are the library defaults: the options
  // call must be a drop-in for the plain one
  const doc = { a: [1, 2], b: { c: null }, d: "x".repeat(200) };
  assert.equal(await dump(doc, {}), await dump(doc));
  assert.equal(await dump(doc, { lineWidth: 80 }), await dump(doc));
  assert.equal(await dump(doc, { flow: false }), await dump(doc));
  assert.equal(await dump(doc, null), await dump(doc));
});

test("dump: option validation", async () => {
  // known keys are typed strictly
  await assert.rejects(() => dump({}, { lineWidth: "80" }), TypeError);
  await assert.rejects(() => dump({}, { lineWidth: 1.5 }), TypeError);
  await assert.rejects(() => dump({}, { lineWidth: 0 }), TypeError);
  await assert.rejects(() => dump({}, { lineWidth: -2 }), TypeError);
  await assert.rejects(() => dump({}, { canonical: 1 }), TypeError);
  await assert.rejects(() => dump({}, { flow: 1 }), TypeError);
  await assert.rejects(() => dump({}, { flow: "yes" }), TypeError);
  // indent/flowLevel have no engine option: rejected, never ignored
  await assert.rejects(() => dump({}, { indent: 4 }), TypeError);
  await assert.rejects(() => dump({}, { flowLevel: 1 }), TypeError);
});

test("dump: every non-string core word takes quotes — the resolver's productions", async () => {
  // resolve/core12.c's whole non-string vocabulary: each spelling below
  // re-parses as a typed value when written plain, so the dump must
  // quote it (the binding asks the engine's resolver, per word class)
  const words = [
    "null", "Null", "NULL", "~",
    "true", "True", "TRUE", "false", "False", "FALSE",
    "0", "7", "42", "-1", "+1", "007", "9223372036854775808",
    "0x1F", "0o17", "-0x1f", "+0o7",
    "1.5", ".5", "5.", "-.5", "1e3", "1E3", "1e+3", "1e-3", "-1.5e3", "0.0",
    ".inf", ".Inf", ".INF", "-.inf", "+.inf", ".nan", ".NaN", ".NAN",
  ];
  for (const w of words) {
    const yaml = await dump({ k: w });
    assert.equal(yaml, `k: '${w}'\n`, `value ${w}`);
    assert.deepEqual(await load(yaml), { k: w });
    assert.deepEqual(await load(await dump({ [w]: 1 })), { [w]: 1 }); // as a key
  }
  // and the look-alikes that ARE strings under the 1.2 core schema stay
  // plain (js-yaml's dumper quotes these out of 1.1 caution; its loader
  // reads them back as strings exactly like yeptris does)
  for (const w of ["yes", "no", "on", "off", "y", "n", "2023-01-02", "1_000", "0b101", "0X1F"]) {
    const yaml = await dump({ k: w });
    assert.equal(yaml, `k: ${w}\n`, `plain ${w}`);
    assert.deepEqual(await load(yaml), { k: w });
  }
});

test("dump: a non-printable byte takes double quotes wherever it sits", async () => {
  // the plain and single-quoted routes cannot spell these raw, and the
  // engine's plain-safety walk does not reject them for a BUILT scalar
  for (const cp of [0x01, 0x1f, 0x7f, 0x0b, 0x0c, 0x0d, 0x81, 0x85, 0xfeff, 0x2028, 0x2029,
                    0xfffe, 0xfdd0]) {
    for (const at of [0, 1, 7, 8, 12]) {
      const s = "abcdefghijklmnop".slice(0, at) + String.fromCodePoint(cp) +
                "abcdefghijklmnop".slice(at + 1);
      for (const doc of [{ k: s }, [s], { [s]: 1 }]) {
        const yaml = await dump(doc);
        assert.deepEqual(await load(yaml), doc, `U+${cp.toString(16)} at ${at}`);
        // the C0/C1 controls and DEL have no raw spelling at all
        if (cp < 0x20 || cp === 0x7f || (cp >= 0x80 && cp <= 0x9f)) {
          assert.ok(yaml.includes("\\"), `U+${cp.toString(16)} at ${at} is escaped`);
        }
      }
    }
  }
});

test("dump: line breaks answer a literal block; what cannot ride one takes double quotes", async () => {
  const doc = {
    a: "l1\nl2", b: "l1\n", c: "l1\n\n", d: "  l1\n  l2",
    f: "a\rb", g: "a\tb", h: "x\ty", i: "x\ny",
  };
  const yaml = await dump(doc);
  assert.equal(
    yaml,
    "a: |-\n  l1\n  l2\n" +
    "b: |\n  l1\n" +
    "c: |+\n  l1\n\n" +
    "d: |2-\n    l1\n    l2\n" + // the engine's libyaml indicator order: digit before chomp
    'f: "a\\rb"\n' +
    'g: "a\\tb"\n' +
    'h: "x\\ty"\n' + // a tab is not blockable: only the escape can carry it
    "i: |-\n  x\n  y\n");
  assert.deepEqual(await load(yaml), doc);
  // a blank before the break is the engine's own call: a literal block on
  // some engine pins, double quotes on others — either way it re-parses
  const spaced = await dump({ e: "l1 \nl2" });
  assert.deepEqual(await load(spaced), { e: "l1 \nl2" });
});

test("dump: YAML text that only looks like a JSON wire keeps the fidelity door", async () => {
  // the strict reader refuses each of these; the DOM alone cannot tell
  // the first from the JSON text "d" (a comment leaves no node)
  assert.equal(await dump('"d" # a comment\n'), '"d"\n');
  assert.equal(await dump('"d"\n---\n"e"\n'), '---\n"d"\n---\n"e"\n'); // two documents
  assert.equal(await dump('{"a": 1} # c\n'), '{"a": 1}\n');
});

test("dump: the block output round-trips byte-stably through load()", async () => {
  const doc = { a: [1, "true", { b: null, "": "~" }], "x: y": "z", ml: "l1\nl2\n" };
  const once = await dump(doc);
  assert.equal(await dump(await load(once)), once, "dump(load(dump(x))) == dump(x)");
  assert.deepEqual(await load(once), doc);
});

test("round trip: yaml -> js -> yaml -> js is stable", async () => {
  const src = "a:\n  b:\n  - 1\n  - x: y\n";
  const once = await load(src);
  const twice = await load(await dump(once));
  assert.deepEqual(twice, once);
});

// ---- the event face (the recorder's bulk drain) ----

for (const fixture of FIXTURES.cases) {
  test(`events fixture: ${fixture.name}`, async () => {
    if (fixture.error) {
      await assert.rejects(
        () => events(fixture.input),
        (e) =>
          e.name === "YamlError" &&
          e.line === fixture.error.line &&
          e.column === fixture.error.column);
    } else {
      assert.deepEqual(await events(fixture.input), fixture.events);
    }
  });
}

test("events: document boundaries match loadAll for every fixture", async () => {
  // the same law in both faces: one document-start per loadAll element
  for (const fixture of FIXTURES.cases) {
    if (fixture.error) continue;
    const evs = await events(fixture.input);
    const docs = evs.filter((e) => e.type === "document-start");
    const all = await loadAll(fixture.input);
    assert.equal(all.length, docs.length,
                 `${fixture.name}: document-start count != loadAll length`);
  }
});

test("events: stream-start is first and stream-end is last", async () => {
  for (const fixture of FIXTURES.cases) {
    if (fixture.error) continue;
    const evs = await events(fixture.input);
    assert.equal(evs[0].type, "stream-start", fixture.name);
    assert.equal(evs[evs.length - 1].type, "stream-end", fixture.name);
  }
});

test("events: every scalar names its resolved kind", async () => {
  // a sequence: keys are scalars too, so a map would fold them in
  const evs = await events("- 42\n- text\n- 1.5\n- true\n- null\n");
  const kinds = evs.filter((e) => e.type === "scalar").map((e) => e.tagId);
  assert.deepEqual(kinds, ["int", "str", "float", "bool", "null"]);
});

test("events: aliases carry the alias name and anchors the anchor", async () => {
  const evs = await events("a: &x 1\nb: *x\n");
  const anchor = evs.find((e) => e.anchor === "x");
  assert.equal(anchor.type, "scalar");
  assert.equal(anchor.value, "1");
  const alias = evs.find((e) => e.type === "alias");
  assert.equal(alias.value, "x");
  assert.equal(alias.tagId, undefined);
  assert.equal(alias.style, undefined);
});

test("events: options is accepted and reserved", async () => {
  // stream/doc/map start+end, two scalars
  assert.equal((await events("k: v\n", {})).length, 8);
});

test("events: survives heap growth mid-call (the views re-bind on growth)", async () => {
  // ALLOW_MEMORY_GROWTH swaps the wasm buffer on demand; the decoder
  // must fetch the exported views AFTER the wasm call, never hold a
  // stale one across calls. A multi-MB stream forces the growth.
  const big = "k: \"" + "x".repeat(2 * 1024 * 1024) + "\"\n";
  const evs = await events(big);
  const scalar = evs.find((e) => e.type === "scalar" && e.value && e.value.length > 1000);
  assert.equal(scalar.value.length, 2 * 1024 * 1024);
  assert.equal(scalar.style, "double");
});

test("events: the drain frees after every call (success and error)", async () => {
  const { wasmModule } = await import("../src/index.js");
  const mod = await wasmModule();
  await events("k: v\n");
  assert.equal(mod._yeptris_wasm_event_count(), 0, "drain not freed after events");
  assert.equal(mod._yeptris_wasm_event_records(), 0);
  await assert.rejects(() => events("k: [unclosed\n"));
  assert.equal(mod._yeptris_wasm_event_count(), 0, "drain not freed after an error");
});

test("module guard: the built dist carries every guarded export", async () => {
  const factory = (await import("../dist/yeptris.mjs")).default;
  const m = await factory();
  for (const fn of ["_yeptris_wasm_load", "_yeptris_wasm_load_all", "_yeptris_wasm_dump",
                    "_yeptris_wasm_dump_ex", "_yeptris_wasm_dump_block",
                    "_yeptris_wasm_json_compact",
                    "_yeptris_wasm_events", "_yeptris_wasm_event_records",
                    "_yeptris_wasm_event_count", "_yeptris_wasm_event_arena",
                    "_yeptris_wasm_event_arena_len", "_yeptris_wasm_events_free",
                    "_yeptris_wasm_validate", "_yeptris_wasm_json_schema_validate",
                    "_yeptris_wasm_schema_compile", "_yeptris_wasm_schema_validate",
                    "_yeptris_wasm_schema_free",
                    "_yeptris_wasm_plan_compile", "_yeptris_wasm_plan_free",
                    "_yeptris_wasm_plan_column_count", "_yeptris_wasm_plan_walk",
                    "_yeptris_wasm_plan_seq", "_yeptris_wasm_plan_rows",
                    "_yeptris_wasm_plan_kind", "_yeptris_wasm_plan_ints",
                    "_yeptris_wasm_plan_floats", "_yeptris_wasm_plan_strs",
                    "_yeptris_wasm_plan_nulls", "_yeptris_wasm_plan_walk_free",
                    "_yeptris_wasm_tape_parse", "_yeptris_wasm_tape_seq",
                    "_yeptris_wasm_tape_count", "_yeptris_wasm_tape_columns",
                    "_yeptris_wasm_tape_kinds", "_yeptris_wasm_tape_offs",
                    "_yeptris_wasm_tape_lens", "_yeptris_wasm_tape_convert",
                    "_yeptris_wasm_tape_free",
                    "_yeptris_wasm_out", "_yeptris_wasm_last_error", "_yeptris_wasm_free",
                    "_malloc"]) {
    assert.equal(typeof m[fn], "function", `${fn} must be exported`);
  }
});

test("module guard: the wrapper refuses an export-less module", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
  assert.match(src, /missing the wasm export/, "the loud-failure guard is present");
});

test("non-ASCII documents parse whole (byte length, not UTF-16 units)", async () => {
  // input.length counts UTF-16 code units; the wire needs UTF-8 bytes —
  // every non-ASCII document parsed truncated before the fix
  const doc = await load('name: "café"\nemoji: " rocket"\n');
  assert.deepEqual(doc, { name: "café", emoji: " rocket" });
  const big = 'k: "ééééé ' + "x".repeat(4000) + '"\n';
  const back = await load(big);
  assert.equal(back.k.length, 5 + 1 + 4000);
  assert.equal(back.k.endsWith("x"), true);
});

test("the wasm output buffer frees after every call", async () => {
  // the C side mallocs one output per successful call; nothing else
  // freed it — a long-running process grew the wasm heap by one output
  // per call. After a call the global must be back to NULL.
  const { wasmModule } = await import("../src/index.js");
  const mod = await wasmModule(); // THE instance load()/dump() share
  await load("k: v\n");
  assert.equal(mod._yeptris_wasm_out(), 0, "output buffer not freed after load");
  await dump('{"k":"v"}');
  assert.equal(mod._yeptris_wasm_out(), 0, "output buffer not freed after dump");
  // the #86 doors: the compaction door (both answers) and the block door
  await loadJSON('{"k":"v"}'); // already compact: nothing published
  assert.equal(mod._yeptris_wasm_out(), 0, "output buffer not freed after loadJSON (compact)");
  await loadJSON('{ "k": "v" }');
  assert.equal(mod._yeptris_wasm_out(), 0, "output buffer not freed after loadJSON (compacted)");
  await loadJSON("k: v\n"); // the YAML engine's door
  assert.equal(mod._yeptris_wasm_out(), 0, "output buffer not freed after loadJSON (YAML)");
  await dump({ k: "v" }); // the block door
  assert.equal(mod._yeptris_wasm_out(), 0, "output buffer not freed after the block dump");
  await dump("k: [v]\n"); // YAML text: the fidelity door
  assert.equal(mod._yeptris_wasm_out(), 0, "output buffer not freed after the fidelity dump");
  await assert.rejects(() => loadJSON("k: [unclosed\n")); // an ERROR call
  assert.equal(mod._yeptris_wasm_out(), 0);
  await assert.rejects(() => load("k: [unclosed\n")); // an ERROR call
  assert.equal(mod._yeptris_wasm_out(), 0);
});

// ---- the validate face (validate.h; the ruby/py parity ask) -------------
//
// Diagnostic values here are pinned from live engine probes — the same
// discipline the py face's test_validate.py used (its 25 tests pin the
// engine's real answers, not wished-for ones).

test("validate: a clean document answers [] (the family default)", async () => {
  const { validate, isValid } = await import("../src/index.js");
  assert.deepEqual(await validate("a: 1\nb: [x, y]\n"), []);
  assert.deepEqual(await validate("a: 1\n", {}), []); // empty options = the default walk
  assert.equal(await isValid("a: 1\n"), true);
  assert.equal(await isValid("a: 1\na: 2\n"), false);
});

test("validate: the duplicate-key diagnostic pins whole (code/keyword/path/line/col)", async () => {
  const { validate } = await import("../src/index.js");
  const [d] = await validate("a: 1\na: 2\n");
  assert.deepEqual(d, {
    code: 4, // YEPTRIS_DIAG_DUPLICATE_KEY
    keyword: "duplicateKey",
    path: [], // the mapping root carries the miss
    pointer: "",
    message: 'duplicate mapping key ("a")',
    line: 2, // the SECOND key's position, 1-based
    col: 1,
    offset: 5,
  });
});

test("validate: keys compare by canonical form (0o13 == 0xB)", async () => {
  const { validate } = await import("../src/index.js");
  const [d] = await validate("k: 0o13\nk: 0xB\n");
  assert.equal(d.code, 4);
  assert.equal(d.keyword, "duplicateKey");
  assert.equal(d.line, 2);
});

test("validate: an explicit tag contradicting content rides path /k", async () => {
  const { validate } = await import("../src/index.js");
  const [d] = await validate("k: !!int notanint\n");
  assert.equal(d.code, 1);
  assert.equal(d.keyword, "tag");
  assert.deepEqual(d.path, ["k"]);
  assert.equal(d.pointer, "/k");
  assert.equal(d.message, "explicit int tag on string content");
  assert.equal(d.line, 1);
  assert.equal(d.col, 10);
});

test("validate: schema json applies the spec 10.2 productions", async () => {
  const { validate } = await import("../src/index.js");
  // the example-10.8 law (engine #908): implicit no-production plains
  // are STRINGS in the 12_JSON family — `k: y` validates clean; the
  // jsonType diagnostic fires on EXPLICIT non-JSON tags
  assert.deepEqual(await validate("k: y\n", { schema: "json" }), []);
  const diags = await validate("a: !foo 1\n", { schema: "json" });
  const a = diags.find((d) => d.pointer === "/a");
  assert.ok(a, "the /a scalar is named");
  assert.equal(a.code, 3);
  assert.equal(a.keyword, "jsonType");
  // a non-string mapping key: the key resolves as an int (a JSON
  // production), so only the keyType miss rides — no jsonType rider
  const [key] = await validate("1: one\n", { schema: "json" });
  assert.equal(key.code, 2);
  assert.equal(key.keyword, "keyType");
  // the same document is CLEAN under the core walk — the knob is real
  assert.deepEqual(await validate("a: !foo 1\n", { schema: "core" }), []);
});

test("validate: json walk answers on non-JSON types, not block style (probe discipline)", async () => {
  // PINNED from live probes on the 0.6.60 engine (the example-10.8
  // law, engine #908): the json12 family walk diagnoses non-JSON
  // TYPES — an explicit non-JSON tag, a non-string key — while block
  // STYLE itself is clean: block mappings/sequences whose content is
  // JSON-typed pass, flow and block answer identically.
  const { validate } = await import("../src/index.js");
  assert.deepEqual(await validate("a: 1\n", { schema: "json" }), []);
  assert.deepEqual(await validate("outer:\n  inner: 1\n", { schema: "json" }), []);
  assert.deepEqual(await validate("- 1\n- 2\n", { schema: "json" }), []); // block seq: clean
  assert.deepEqual(await validate('{"a": 1}\n', { schema: "json" }), []); // flow: clean
  assert.deepEqual(
    (await validate("a: !foo 1\n", { schema: "json" })).map((d) => [d.code, d.pointer, d.line, d.col]),
    [[3, "/a", 1, 9]]);
});

test("validate: a multi-document stream's paths name their document", async () => {
  // the stream-attribution law (#885 items 4+5): "/0/a" is of
  // document 0 (0-based); single-document streams keep bare pointers.
  // the marker-line law (#915): a glued marker value ("--- a: 1",
  // "--- - 1") is a parse error at the mark — fixtures ride the
  // vertical-marker shape.
  const { validate } = await import("../src/index.js");
  const diags = await validate("---\na: !foo 1\n---\nb: 2\n", { schema: "json" });
  assert.deepEqual(diags.map((d) => d.pointer), ["/0/a"]);
  assert.deepEqual(diags[0].path, ["0", "a"]);
  assert.equal(diags[0].line, 2); // input-absolute marks
  // and a single-document stream stays unprefixed
  const solo = await validate("a: !foo 1\n", { schema: "json" });
  assert.deepEqual(solo.map((d) => d.pointer), ["/a"]);
  // the glued-marker shape itself is a PARSE error, not a diagnostic
  await assert.rejects(
    () => validate("--- a: 1\n--- a: y\n", { schema: "json" }),
    (e) => e.name === "YamlError" && e.line === 1 && e.column === 6);
});

test("validate: jsonSchema (2020-12) — required + minimum ride their paths", async () => {
  const { validate } = await import("../src/index.js");
  const schema = {
    type: "object",
    required: ["name"],
    properties: { name: { type: "string" }, age: { type: "integer", minimum: 10 } },
  };
  const diags = await validate("age: 3\n", { jsonSchema: schema });
  assert.deepEqual(diags, [
    {
      code: 6,
      keyword: "required",
      path: ["name"],
      pointer: "/name",
      message: 'missing required property "name"',
      line: 1,
      col: 1,
      offset: 0,
    },
    {
      code: 10,
      keyword: "minimum",
      path: ["age"],
      pointer: "/age",
      message: "3 is less than the minimum 10",
      line: 1,
      col: 6,
      offset: 5,
    },
  ]);
  // valid instance answers []
  assert.deepEqual(await validate('name: "x"\nage: 12\n', { jsonSchema: schema }), []);
});

test("validate: jsonSchema takes a string document too", async () => {
  const { validate } = await import("../src/index.js");
  const diags = await validate("k: notanint\n", {
    jsonSchema: '{"type":"object","properties":{"k":{"type":"integer"}}}',
  });
  assert.equal(diags[0].keyword, "type");
  assert.equal(diags[0].pointer, "/k");
  assert.equal(diags[0].message, "expected integer, got string");
});

test("validate: jsonSchema — nested paths, local $ref, unresolvable $ref", async () => {
  const { validate } = await import("../src/index.js");
  const nested = await validate('list: ["ok", 42]\n', {
    jsonSchema: { type: "object", properties: { list: { type: "array", items: { type: "string" } } } },
  });
  assert.equal(nested[0].pointer, "/list/1");
  assert.equal(nested[0].keyword, "type");
  assert.equal(nested[0].message, "expected string, got integer");

  const ref = await validate("n: -5\n", {
    jsonSchema: {
      $defs: { pos: { type: "integer", minimum: 1 } },
      properties: { n: { $ref: "#/$defs/pos" } },
    },
  });
  assert.equal(ref[0].keyword, "minimum");
  assert.equal(ref[0].pointer, "/n");

  const bad = await validate("n: 1\n", {
    jsonSchema: { properties: { n: { $ref: "#/nowhere" } } },
  });
  assert.equal(bad[0].code, 23); // YEPTRIS_DIAG_REF — a diagnostic, not an exception
  assert.equal(bad[0].keyword, "$ref");
  assert.match(bad[0].message, /does not resolve/);
});

test("validate: an unparseable stream throws YamlError, not ValidationError", async () => {
  const { validate, ValidationError } = await import("../src/index.js");
  await assert.rejects(() => validate("a: [1,\n"), (e) => {
    assert.equal(e.name, "YamlError");
    assert.ok(!(e instanceof ValidationError));
    assert.equal(e.diagnostics, undefined); // no report: the PARSE failed
    return true;
  });
});

test("validate: the options door is strict (unknown/mistyped/combined)", async () => {
  const { validate, compileSchema } = await import("../src/index.js");
  await assert.rejects(() => validate("a: 1\n", { bogus: 1 }), TypeError);
  await assert.rejects(() => validate("a: 1\n", { schema: "nope" }), TypeError);
  await assert.rejects(() => validate("a: 1\n", { schema: {} }), TypeError);
  await assert.rejects(() => validate("a: 1\n", { jsonSchema: 42 }), TypeError);
  await assert.rejects(
    () => validate("a: 1\n", { schema: "core", jsonSchema: { type: "object" } }),
    TypeError); // the doors are alternatives — refuse, never silently pick
  const s = await compileSchema({ type: "object" });
  await assert.rejects(
    () => validate("a: 1\n", { schema: s, jsonSchema: { type: "object" } }),
    TypeError);
  s.free();
});

// ---- the compiled schema economy ----------------------------------------

test("compileSchema: one compile, many validates (the economy)", async () => {
  const { compileSchema, validate } = await import("../src/index.js");
  const doc = {
    type: "object",
    required: ["name"],
    properties: { name: { type: "string" }, age: { type: "integer", minimum: 10 } },
  };
  const schema = await compileSchema(doc);
  assert.equal(schema.validate("age: 3\n").length, 2);
  // reuse: same handle, second stream
  assert.deepEqual(await schema.validate('name: "x"\n'), []);
  // the compiled door answers exactly like the one-shot jsonSchema door
  // over the same schema document
  assert.deepEqual(
    await schema.validate("age: 3\n"),
    await validate("age: 3\n", { jsonSchema: doc }));
  assert.equal(schema.isValid("name: x\n"), true);
  assert.equal(schema.isValid("age: 3\n"), false);
});

test("compileSchema: a YAML-shaped schema compiles (JSON is YAML flow)", async () => {
  const { compileSchema } = await import("../src/index.js");
  const s = await compileSchema("type: object\nrequired:\n- name\n");
  const diags = s.validate("age: 1\n");
  assert.equal(diags[0].keyword, "required");
  s.free();
});

test("compileSchema: bad bytes raise, never return a dead handle", async () => {
  const { compileSchema } = await import("../src/index.js");
  await assert.rejects(() => compileSchema(""), TypeError); // "hold no document"
  await assert.rejects(() => compileSchema(undefined), TypeError);
  await assert.rejects(() => compileSchema("{{{ not yaml"), (e) => {
    assert.equal(e.name, "YamlError"); // the engine's why rides last_error
    return true;
  });
});

test("Schema: direct construction is refused; free is idempotent; reuse after free throws", async () => {
  const { compileSchema, Schema } = await import("../src/index.js");
  assert.throws(() => new Schema(), TypeError);
  const s = await compileSchema({ type: "object" });
  assert.equal(s.freed, false);
  s.free();
  assert.equal(s.freed, true);
  s.free(); // idempotent — a second free is a no-op, not a double-free
  assert.throws(() => s.validate("k: v\n"), /freed/);
  assert.throws(() => s.isValid("k: v\n"), /freed/);
});

test("validate: a compiled Schema rides the schema: door", async () => {
  const { compileSchema, validate } = await import("../src/index.js");
  const s = await compileSchema({ type: "object", properties: { k: { type: "integer" } } });
  const diags = await validate("k: notanint\n", { schema: s });
  assert.equal(diags[0].keyword, "type");
  assert.deepEqual(await validate("k: 3\n", { schema: s }), []);
  s.free();
});

// ---- load/loadAll gates (validate BEFORE loading; collect) ---------------

test("load with a gate: diagnostics raise ValidationError carrying the whole report", async () => {
  const { load, ValidationError } = await import("../src/index.js");
  await assert.rejects(
    () => load("a: 1\na: 2\n", { schema: "core" }),
    (e) => {
      assert.ok(e instanceof ValidationError);
      assert.notEqual(e.name, "YamlError"); // the input PARSED — not a parse error
      assert.equal(e.diagnostics.length, 1);
      assert.equal(e.diagnostics[0].keyword, "duplicateKey");
      assert.match(e.message, /validation failed \(1 diagnostics\): duplicateKey/);
      return true;
    });
  // a clean document loads as usual — the gate is invisible when green
  assert.deepEqual(await load("a: 1\n", { schema: "core" }), { a: 1 });
});

test("load with collect: the document AND the whole report answer together", async () => {
  const { load } = await import("../src/index.js");
  const dirty = await load("a: 1\na: 2\n", { schema: "core", collect: true });
  assert.deepEqual(dirty.document, { a: 2 }); // the load still happened
  assert.equal(dirty.diagnostics.length, 1);
  const clean = await load("a: 1\n", { schema: "core", collect: true });
  assert.deepEqual(clean, { document: { a: 1 }, diagnostics: [] });
  // collect requires an armed gate — with nothing to collect it lies
  await assert.rejects(() => load("a: 1\n", { collect: true }), TypeError);
});

test("loadAll with a gate: the WHOLE stream validates before the parse", async () => {
  const { loadAll, ValidationError } = await import("../src/index.js");
  await assert.rejects(
    () => loadAll("---\na: !foo 1\n---\nb: 2\n", { schema: "json" }),
    (e) => {
      assert.ok(e instanceof ValidationError);
      assert.equal(e.diagnostics[0].pointer, "/0/a"); // document 0's miss
      return true;
    });
  // clean streams load as usual — block style is json-clean under the
  // example-10.8 law, and fixtures ride the vertical-marker shape
  // (the marker-line law: a glued marker value is a parse error)
  assert.deepEqual(await loadAll("---\n- 1\n---\n- 2\n", { schema: "json" }),
                   [[1], [2]]);
  assert.deepEqual(await loadAll("---\na: 1\n---\nb: 2\n", { schema: "core" }),
                   [{ a: 1 }, { b: 2 }]);
  // collect rides load() only — loadAll answers documents, not pairs
  await assert.rejects(
    () => loadAll("a: 1\n", { schema: "core", collect: true }), TypeError);
});

// ---- the Sync postures (init-then-work is synchronous) -------------------

test("sync before init is refused with the way out", async () => {
  // a FRESH module instance (the ?query specifier) — the file's other
  // tests have already initialized the shared one
  const fresh = await import("../src/index.js?uninitialized");
  assert.throws(() => fresh.loadSync("k: v\n"), /await init\(\) first/);
  assert.throws(() => fresh.validateSync("k: v\n"), /await init\(\) first/);
  assert.throws(() => fresh.dumpSync({}), /await init\(\) first/);
  assert.throws(() => fresh.versionSync(), /await init\(\) first/);
});

test("sync after init: every form answers like its async twin", async () => {
  const I = await import("../src/index.js");
  await I.init(); // idempotent; the async forms already ran, but be explicit

  assert.deepEqual(I.loadSync("k: v\n"), { k: "v" });
  assert.deepEqual(I.loadAllSync("a: 1\n---\nb: 2\n"), [{ a: 1 }, { b: 2 }]);
  assert.equal(I.loadJSONSync("a: 1\n"), await I.loadJSON("a: 1\n"));
  assert.equal(I.loadJSONSync("{ a: 1 }"), await I.loadJSON("{ a: 1 }"));
  assert.equal(I.dumpSync({ k: "v" }), await I.dump({ k: "v" }));
  assert.equal(I.dumpSync({ k: "v" }, { flow: true }), await I.dump({ k: "v" }, { flow: true }));
  assert.deepEqual(
    I.validateSync("a: 1\na: 2\n"),
    await I.validate("a: 1\na: 2\n"));
  assert.deepEqual(
    I.validateSync("k: y\n", { schema: "json" }),
    await I.validate("k: y\n", { schema: "json" }));
  assert.equal(I.isValidSync("a: 1\n"), true);
  assert.equal(I.isValidSync("a: 1\na: 2\n"), false);
  assert.equal(I.versionSync(), await I.version());
  assert.equal(I.eventsSync("k: v\n").length, (await I.events("k: v\n")).length);
  // the load gate + collect work synchronously too
  assert.throws(() => I.loadSync("a: 1\na: 2\n", { schema: "core" }), I.ValidationError);
  assert.deepEqual(
    I.loadSync("a: 1\na: 2\n", { schema: "core", collect: true }).diagnostics.length, 1);
});

test("sync compiled schema: compileSchemaSync reuses and frees like its twin", async () => {
  const I = await import("../src/index.js");
  await I.init();
  const s = I.compileSchemaSync({ type: "object", properties: { k: { type: "integer" } } });
  assert.deepEqual(s.validate("k: notanint\n").map((d) => d.keyword), ["type"]);
  assert.deepEqual(s.validate("k: 3\n"), []);
  s.free();
  assert.throws(() => s.validate("k: 3\n"), /freed/);
});

// ---- leak discipline across the new doors --------------------------------

test("the wasm output buffer frees after every validate call", async () => {
  const { wasmModule, compileSchema, validate } = await import("../src/index.js");
  const mod = await wasmModule();
  await validate("a: 1\na: 2\n"); // a diagnostic report
  assert.equal(mod._yeptris_wasm_out(), 0, "report not freed after validate");
  await validate("a: 1\n"); // an empty (valid) report
  assert.equal(mod._yeptris_wasm_out(), 0, "report not freed after a clean validate");
  await assert.rejects(() => validate("a: [1,\n")); // a parse failure
  assert.equal(mod._yeptris_wasm_out(), 0);
  const s = await compileSchema({ type: "object" });
  await s.validate("a: 1\na: 2\n");
  assert.equal(mod._yeptris_wasm_out(), 0, "report not freed after a schema validate");
  s.free();
});

// ---- the tolerant stream walk (eachDocument) ----

test("eachDocument: every valid document of a stream yields in order", async () => {
  const { eachDocument } = await import("../src/index.js");
  const items = [];
  for await (const it of eachDocument("--- 41\n--- \"42\"\n---\n")) items.push(it);
  assert.equal(items.length, 3);
  assert.deepEqual(items.map((i) => i.document), [41, "42", null]);
  assert.deepEqual(items.map((i) => i.index), [0, 1, 2]);
  assert.ok(items.every((i) => i.error === undefined));
});

test("eachDocument: keeps valid documents around a bad one", async () => {
  const { eachDocument } = await import("../src/index.js");
  const items = [];
  for await (const it of eachDocument("--- ok_one\n--- {{{{ bad\n--- ok_two\n")) {
    items.push(it);
  }
  assert.equal(items.length, 3);
  assert.equal(items[0].document, "ok_one");
  assert.equal(items[1].document, undefined);
  assert.ok(items[1].error instanceof Error);
  assert.equal(items[1].index, 1);
  assert.equal(items[1].error.line, 2); // the failed document's OWN geometry
  assert.ok(items[1].error.column > 0);
  assert.equal(items[2].document, "ok_two"); // the walk resumed past the bad frame
  assert.equal(items[2].index, 2);
});

test("eachDocument: the quoted-marker frame pins one failure + the raw tail", async () => {
  const { eachDocument } = await import("../src/index.js");
  const items = [];
  for await (const it of eachDocument("\"line one\n---\nline two\"\n")) items.push(it);
  // the grammar rejects the quoted scalar as ONE unit; the raw-marker
  // resync lands on the --- INSIDE the quoted text (the failed frame
  // has no scanner-defined extent), so the tail parses best-effort
  assert.equal(items.length, 2);
  assert.equal(items[0].document, undefined);
  assert.ok(items[0].error instanceof Error);
  assert.equal(items[1].document, "line two\"");
  assert.equal(items[1].index, 1);
});

test("eachDocument: a deep unrecoverable tail ends the walk", async () => {
  const { eachDocument } = await import("../src/index.js");
  // no second --- marker: the tail CONTINUES document 0, so the whole
  // input is one document that fails deep — one error item, index 0
  // (the rs face's pin)
  const deep = "--- [1]\n" + "[".repeat(1200) + "]".repeat(1200) + "\n";
  const items = [];
  for await (const it of eachDocument(deep)) items.push(it);
  assert.equal(items.length, 1);
  assert.equal(items[0].document, undefined);
  assert.ok(items[0].error instanceof Error);
  assert.equal(items[0].index, 0);
});

test("eachDocument: empty and comment streams yield nothing", async () => {
  const { eachDocument } = await import("../src/index.js");
  const a = [];
  for await (const it of eachDocument("")) a.push(it);
  const b = [];
  for await (const it of eachDocument("# just a comment\n")) b.push(it);
  assert.deepEqual([a.length, b.length], [0, 0]);
});

test("eachDocument: a depth failure surfaces as the failed frame's item", async () => {
  const { eachDocument } = await import("../src/index.js");
  const deep = "--- " + "[".repeat(1200) + "]".repeat(1200) + "\n";
  const items = [];
  for await (const it of eachDocument(deep)) items.push(it);
  assert.equal(items.length, 1);
  assert.equal(items[0].document, undefined);
  assert.equal(items[0].index, 0);
  assert.ok(items[0].error.line >= 1);
});

test("eachDocument: frames equal loadAll's documents on a valid stream", async () => {
  const { eachDocument, loadAll } = await import("../src/index.js");
  const src = "name: yeptris\nflow: [1, 2]\n---\n- a\n- b\n---\n~\n";
  const walked = [];
  for await (const it of eachDocument(src)) walked.push(it.document);
  assert.deepEqual(walked, await loadAll(src));
});

test("eachDocumentSync: the walk runs synchronously after init", async () => {
  const I = await import("../src/index.js");
  await I.init();
  const items = [...I.eachDocumentSync("--- 1\n--- {{{{ bad\n--- 3\n")];
  assert.equal(items.length, 3);
  assert.equal(items[0].document, 1);
  assert.equal(items[1].error instanceof Error, true);
  assert.equal(items[2].document, 3);
});

test("eachDocument: closed walks free their state (no retained wasm buffer)", async () => {
  const { wasmModule, eachDocument } = await import("../src/index.js");
  const mod = await wasmModule();
  for await (const _ of eachDocument("--- 1\n--- 2\n")) void _;
  // the walk is over: the shim closed its iterator — a raw next() is
  // refused with the ARG status, not a crash
  assert.notEqual(mod._yeptris_wasm_each_next(), 0);
  void eachDocument;
});

// ---- the options door (schema/max_depth — ruby/py parity) ----

test("eachDocument: the schema door retypes every frame (core vs json)", async () => {
  const { eachDocument } = await import("../src/index.js");
  // the face default rides the engine's 1.2 core resolver (the NULL
  // opts contract); the json family is the parse resolver's kind —
  // it has no True/FALSE/~ productions, so those plain scalars stay
  // strings while the JSON ones (true, 1.5) type identically
  const src = "--- True\n--- FALSE\n--- ~\n--- true\n--- 1.5\n";
  const core = [];
  for await (const it of eachDocument(src)) core.push(it.document);
  assert.deepEqual(core, [true, false, null, true, 1.5]);
  const json = [];
  for await (const it of eachDocument(src, { schema: "json" })) json.push(it.document);
  assert.deepEqual(json, ["True", "FALSE", "~", true, 1.5]);
});

test("eachDocument: max_depth bounds each frame and the walk recovers", async () => {
  const { eachDocument } = await import("../src/index.js");
  const deep = "[".repeat(50) + "]".repeat(50);
  // the library default cap (0 rides it) parses the 50-deep frame
  const plain = [];
  for await (const it of eachDocument(`--- ${deep}\n`)) plain.push(it);
  assert.equal(plain.length, 1);
  assert.ok(Array.isArray(plain[0].document));
  assert.equal(plain[0].error, undefined);
  // max_depth 10 fails the deep frame as ITS OWN item — the why is
  // the engine's depth verdict — and the walk continues at the next
  // marker, keeping the valid tail (the ruby face's pin)
  const items = [];
  for await (const it of eachDocument(`--- ${deep}\n--- recovered\n`, { max_depth: 10 })) {
    items.push(it);
  }
  assert.equal(items.length, 2);
  assert.equal(items[0].document, undefined);
  assert.match(items[0].error.message, /depth/);
  assert.equal(items[0].index, 0);
  assert.equal(items[1].document, "recovered");
  assert.equal(items[1].index, 1);
});

test("eachDocument: an options object arms the door at the same defaults", async () => {
  const { eachDocument } = await import("../src/index.js");
  const src = "--- 41\n--- [1]\n---\n";
  const ride = [];
  for await (const it of eachDocument(src)) ride.push(it.document);
  const empty = [];
  for await (const it of eachDocument(src, {})) empty.push(it.document);
  const explicit = [];
  for await (const it of eachDocument(src, { schema: "core", max_depth: 0 })) {
    explicit.push(it.document);
  }
  const nulled = [];
  for await (const it of eachDocument(src, null)) nulled.push(it.document);
  // zeroed options are the parse defaults (parse.h): identical to the
  // NULL ride — the face's shipped v1 contract either way
  assert.deepEqual(empty, ride);
  assert.deepEqual(explicit, ride);
  assert.deepEqual(nulled, ride);
});

test("eachDocument: the options door is strict (unknown or mistyped keys throw)", async () => {
  const { eachDocument, eachDocumentSync, compileSchema } = await import("../src/index.js");
  const bad = (opts) => async () => {
    for await (const _ of eachDocument("--- 1\n", opts)) void _;
  };
  await assert.rejects(bad({ schema: "compat" }), /schema must be/);
  await assert.rejects(bad({ schema: 2 }), /schema must be/);
  await assert.rejects(bad({ schema: "core", jsonSchema: {} }), /not supported/);
  await assert.rejects(bad({ max_depth: 1.5 }), /max_depth/);
  await assert.rejects(bad({ max_depth: -1 }), /max_depth/);
  await assert.rejects(bad({ collect: true }), /not supported/);
  await assert.rejects(bad("core"), /must be an object/);
  // the compiled/JSON-Schema doors have no seat on the walk — the
  // iterator takes the resolver kind, not a schema document
  const s = await compileSchema({ type: "object" });
  await assert.rejects(bad({ schema: s }), /validate\(\)\/load\(\)/);
  s.free();
  // the Sync twin validates at call time
  assert.throws(() => eachDocumentSync("--- 1\n", { schema: "compat" }), /schema must be/);
  assert.throws(() => eachDocumentSync("--- 1\n", { max_depth: "10" }), /max_depth/);
});

test("eachDocumentSync: the options door rides synchronously", async () => {
  const I = await import("../src/index.js");
  await I.init();
  const items = [...I.eachDocumentSync("--- True\n--- {{{{ bad\n--- 3\n", { schema: "json" })];
  assert.equal(items[0].document, "True");
  assert.ok(items[1].error instanceof Error);
  assert.equal(items[2].document, 3);
});

test("eachDocument: the capability probe refuses options on a stale shim", async () => {
  const { eachDocument, eachDocumentSync, wasmModule } = await import("../src/index.js");
  const mod = await wasmModule();
  const realEx = mod._yeptris_wasm_each_open_ex;
  // the pre-door shim: the _ex export simply isn't there (the v1 open
  // keeps its frozen 2-param ABI). Hide the export and pin both
  // halves of the probe: the no-options walk keeps working (the v1
  // contract on the old era), the door refuses loudly instead of
  // pretending the options had a seat.
  mod._yeptris_wasm_each_open_ex = undefined;
  try {
    const items = [];
    for await (const it of eachDocument("--- 1\n--- 2\n")) items.push(it.document);
    assert.deepEqual(items, [1, 2]);
    await assert.rejects(
      async () => {
        for await (const _ of eachDocument("--- 1\n", { schema: "json" })) void _;
      },
      /options door/,
    );
    assert.throws(() => [...eachDocumentSync("--- 1\n", { max_depth: 5 })], /options door/);
  } finally {
    mod._yeptris_wasm_each_open_ex = realEx;
  }
  // the export is back: the door answers again
  const items = [];
  for await (const it of eachDocument("--- 0o7\n", { schema: "json" })) items.push(it.document);
  assert.deepEqual(items, ["0o7"]);
});

// ---- the streaming faces (Web Streams + async iterators; #101) ------------
//
// Web Streams + async iterators over the recorder's chunked feed: the
// recorder seals each document at its boundary (the DOCUMENT_END count
// of a feed's drain), the engine's stream iterator frames and
// materializes it, and the host's window carries only the current
// document. The law these tests pin: EVERY chunk split of the same
// bytes answers the same documents (and the same items, errors
// included) as the one-shot walk, and every wasm span frees on every
// path — a consumer's early break included.

const STREAM_OK = await (async () => {
  const { wasmModule } = await import("../src/index.js");
  try {
    const m = await wasmModule();
    return typeof m._yeptris_wasm_stream_open === "function";
  } catch {
    return false; // no buildable dist: every other test fails already
  }
})();
const STREAM_SKIP = !STREAM_OK &&
  "the loaded wasm predates the streaming faces (capability probe — rebuild with build.sh)";

const streamEnc = new TextEncoder();

/** A ReadableStream that enqueues `chunks` in order and closes. The
 * optional hooks let a test see the consumer's cancel/release. */
function streamOf(chunks, hooks = {}) {
  let i = 0;
  return new ReadableStream({
    pull(c) {
      hooks.pulls = (hooks.pulls ?? 0) + 1;
      if (i < chunks.length) c.enqueue(chunks[i++]);
      else c.close();
    },
    cancel(reason) {
      hooks.cancelled = true;
    },
  });
}

/** Fixed-size chunking of `bytes`. */
function fixedChunks(bytes, n) {
  const out = [];
  for (let i = 0; i < bytes.length; i += n) out.push(bytes.subarray(i, i + n));
  return out;
}

/** Every TWO-WAY split of `bytes` (one chunk boundary at each offset). */
function everySplit(bytes) {
  const out = [];
  for (let at = 1; at < bytes.length; at++) {
    out.push([bytes.subarray(0, at), bytes.subarray(at)]);
  }
  return out;
}

async function collectAll(gen) {
  const out = [];
  for await (const x of gen) out.push(x);
  return out;
}
const docsOf = (items) => items.map((i) => i.document);
const errsOf = (items) => items.map((i) => i.error !== undefined);

// The representative docs the chunk-boundary fuzz splits every way
// (the issue's acceptance list: multi-document YAML, anchors, a block
// scalar, JSON — plus the boundary shapes the framing must keep).
const STREAM_CORPUS = {
  "multi-document YAML": "name: yeptris\nflow: [1, 2]\n---\n- a\n- b\n---\n~\n",
  "anchors, aliases and merge": "base: &b {x: 1, y: [2, 3]}\nderived:\n  <<: *b\n  z: !custom \"q\"\nlist: [*b, *b]\n",
  "block scalar": "text: |\n  line one\n  line two\n\nfolded: >-\n  a\n  b\n---\nafter: 1\n",
  "strict JSON": '{"b":1,"1":2,"a":[true,false,null,1.5,"xé"],"esc":"\\n\\u00e9"}',
  "empty documents": "--- 1\n---\n---\n--- 'x'\n",
  "comments and directives": "%YAML 1.2\n---\na: 1\n# mid\n---\n# only comment\n---\nb: 2\n# trailing\n",
  "explicit ends": "a: 1\n...\n---\nb: 2\n...\n",
  "CRLF breaks": "a: 1\r\n---\r\nb: 2\r\n",
  "non-ASCII": 'nom: "café"\nemoji: " rocket"\n---\n"ünïcödé": [1, 2]\n',
  "multi-line flow": "a: [1,\n  2,\n  3]\n---\nb: {x: 1,\n  y: 2}\n",
  "UTF-8 BOM": "﻿a: 1\n---\nb: 2\n",
  "root block scalar": "--- |\n  text\n  more\n---\nb: 2\n",
};

// The tolerant-resync docs: the stream walk keeps the valid documents
// around a bad frame exactly like eachDocument(string).
const STREAM_TOLERANT = {
  "a bad middle frame": "--- ok_one\n--- {{{{ bad\n--- ok_two\n",
  "a bad first frame": "{{{{ bad\n--- ok_two\n",
  "a quoted marker": "\"line one\n---\nline two\"\n---\nok: 1\n",
  "a deep unrecoverable tail": "--- [1]\n" + "[".repeat(1200) + "]".repeat(1200) + "\n",
};

test("streams: every chunk split of a stream answers the one-shot walk's items",
  { skip: STREAM_SKIP }, async () => {
    const { eachDocument, loadAll, loadAllAsync, events, eachEvent } =
      await import("../src/index.js");
    for (const [name, src] of Object.entries(STREAM_CORPUS)) {
      const bytes = streamEnc.encode(src);
      const oneShot = await collectAll(eachDocument(src));
      const oneShotAll = await loadAll(src);
      const oneShotEvents = await events(src);
      const runs = [
        fixedChunks(bytes, 1),
        fixedChunks(bytes, 2),
        fixedChunks(bytes, 3),
        fixedChunks(bytes, 5),
        fixedChunks(bytes, 64),
        [bytes], // one chunk — the whole-buffer shape
        ...everySplit(bytes), // every two-way split
      ];
      for (const chunks of runs) {
        const items = await collectAll(eachDocument(streamOf(chunks)));
        assert.deepEqual(docsOf(items), docsOf(oneShot), `${name}: documents (${chunks.length} chunks)`);
        assert.deepEqual(errsOf(items), errsOf(oneShot), `${name}: error slots (${chunks.length} chunks)`);
        assert.deepEqual(items.map((i) => i.index), oneShot.map((i) => i.index), `${name}: indices`);
        // loadAllAsync is the same walk, all-or-nothing
        assert.deepEqual(await loadAllAsync(streamOf(chunks)), oneShotAll,
                         `${name}: loadAllAsync (${chunks.length} chunks)`);
        // eachEvent is the same drain as events(), chunk by chunk
        assert.deepEqual(await collectAll(eachEvent(streamOf(chunks))), oneShotEvents,
                         `${name}: eachEvent (${chunks.length} chunks)`);
      }
    }
  });

test("streams: the tolerant walk keeps valid documents around a bad frame at every split",
  { skip: STREAM_SKIP }, async () => {
    const { eachDocument } = await import("../src/index.js");
    for (const [name, src] of Object.entries(STREAM_TOLERANT)) {
      const bytes = streamEnc.encode(src);
      const oneShot = await collectAll(eachDocument(src));
      for (const chunks of [
        fixedChunks(bytes, 1),
        fixedChunks(bytes, 3),
        fixedChunks(bytes, 7),
        ...everySplit(bytes),
      ]) {
        const items = await collectAll(eachDocument(streamOf(chunks)));
        assert.deepEqual(docsOf(items), docsOf(oneShot), `${name}: documents`);
        assert.deepEqual(errsOf(items), errsOf(oneShot), `${name}: error slots`);
        assert.deepEqual(
          items.map((i) => (i.error ? [i.error.name, i.error.line, i.error.column] : null)),
          oneShot.map((i) => (i.error ? [i.error.name, i.error.line, i.error.column] : null)),
          `${name}: the failed frame's own line/column`,
        );
      }
    }
  });

test("streams: the exotic breaks (NEL/LS/PS, CRLF in quotes) never misalign the window",
  { skip: STREAM_SKIP }, async () => {
    const { eachDocument, loadAll, loadAllAsync } = await import("../src/index.js");
    const NEL = "", LS = " ", PS = " ";
    const cases = {
      "NEL breaks": `a: 1${NEL}---${NEL}b: 2${NEL}`,
      "LS breaks": `a: 1${LS}---${LS}b: 2${LS}`,
      "PS breaks": `a: 1${PS}---${PS}b: 2${PS}`,
      "LS inside a quoted scalar": `q: "x${LS}  y"${LS}---${LS}b: 2${LS}`,
      "CRLF inside a quoted scalar": 'q: "x\r\n  y"\r\n---\r\nb: 2\r\n',
      "a lone CR break": "a: 1\r---\rb: 2\r",
    };
    for (const [name, src] of Object.entries(cases)) {
      const bytes = streamEnc.encode(src);
      const want = await loadAll(src);
      for (const chunks of [fixedChunks(bytes, 1), fixedChunks(bytes, 2), fixedChunks(bytes, 5)]) {
        const items = await collectAll(eachDocument(streamOf(chunks)));
        assert.deepEqual(docsOf(items), want, `${name}: eachDocument`);
        assert.deepEqual(await loadAllAsync(streamOf(chunks)), want, `${name}: loadAllAsync`);
      }
    }
  });

test("streams: every input door (bytes, string, async iterable, sync iterable) answers alike",
  { skip: STREAM_SKIP }, async () => {
    const { eachDocument, loadAllAsync, loadAsync, eachEvent } = await import("../src/index.js");
    const src = "name: yeptris\nflow: [1, 2]\n---\n- a\n- b\n";
    const bytes = streamEnc.encode(src);
    const want = docsOf(await collectAll(eachDocument(src)));
    // factories: a generator/stream is single-use — each door is built
    // fresh per face
    const doors = {
      "Uint8Array": () => bytes,
      "ArrayBuffer": () => bytes.slice().buffer,
      "DataView": () => new DataView(bytes.slice().buffer),
      "string": () => src,
      "sync array of chunks": () => fixedChunks(bytes, 3),
      "async generator": () => (async function* () {
        for (const ch of fixedChunks(bytes, 4)) yield ch;
      })(),
      "async iterable object": () => ({
        [Symbol.asyncIterator]() {
          let i = 0;
          const chunks = fixedChunks(bytes, 2);
          return { next: async () => (i < chunks.length ? { value: chunks[i++], done: false } : { done: true }) };
        },
      }),
      "ReadableStream of string chunks": () => streamOf([...src].map((c) => c)),
      "async iterable of string chunks": () => (async function* () {
        for (const c of src.match(/.{1,5}/gs) ?? []) yield c;
      })(),
    };
    for (const [name, make] of Object.entries(doors)) {
      assert.deepEqual(docsOf(await collectAll(eachDocument(make()))), want, name);
      assert.deepEqual(await loadAllAsync(make()), want, `loadAllAsync: ${name}`);
    }
    assert.deepEqual(await loadAsync(streamOf(fixedChunks(bytes, 1))), want[0]);
    assert.equal((await collectAll(eachEvent(streamOf(fixedChunks(bytes, 2))))).length,
      (await collectAll(eachEvent(src))).length);
  });

test("streams: ReadableStream inputs that are Buffers (Node's chunk type) ride the same door",
  { skip: STREAM_SKIP }, async () => {
    const { loadAllAsync } = await import("../src/index.js");
    const src = "a: 1\n---\nb: 2\n";
    const buf = Buffer.from(src, "utf8");
    assert.deepEqual(await loadAllAsync(streamOf([buf.subarray(0, 5), buf.subarray(5)])),
      [{ a: 1 }, { b: 2 }]);
    assert.deepEqual(await loadAllAsync(buf), [{ a: 1 }, { b: 2 }]);
  });

test("streams: loadAllAsync is all-or-nothing (YamlError with line/column)",
  { skip: STREAM_SKIP }, async () => {
    const { loadAllAsync } = await import("../src/index.js");
    const src = "--- ok\n--- {{{{ bad\n--- ok_two\n";
    await assert.rejects(
      () => loadAllAsync(streamOf(fixedChunks(streamEnc.encode(src), 3))),
      (e) => e.name === "YamlError" && e.line >= 2 && e.column >= 1,
    );
    // an empty / comment-only stream answers []
    assert.deepEqual(await loadAllAsync(streamOf([])), []);
    assert.deepEqual(await loadAllAsync("# nothing\n"), []);
  });

test("streams: loadAsync answers the first document and releases the stream",
  { skip: STREAM_SKIP }, async () => {
    const { loadAsync } = await import("../src/index.js");
    const hooks = {};
    const chunks = fixedChunks(streamEnc.encode("a: 1\n---\nb: 2\n---\nc: 3\n"), 4);
    const first = await loadAsync(streamOf(chunks, hooks));
    assert.deepEqual(first, { a: 1 });
    assert.equal(hooks.cancelled, true, "the stream was cancelled at the first document");
    // a malformed LATER document is never read
    const bad = "a: 1\n---\n{{{{ bad\n";
    assert.deepEqual(await loadAsync(streamOf(fixedChunks(streamEnc.encode(bad), 2))), { a: 1 });
    // a malformed FIRST document raises with its position
    await assert.rejects(
      () => loadAsync(streamOf(fixedChunks(streamEnc.encode("a: [1,\n"), 2))),
      (e) => e.name === "YamlError" && e.line >= 1,
    );
    // an empty stream answers undefined
    assert.equal(await loadAsync(streamOf([])), undefined);
  });

test("streams: eachEvent yields the events() vocabulary and carries line/col on errors",
  { skip: STREAM_SKIP }, async () => {
    const { eachEvent, events } = await import("../src/index.js");
    // the cross-runtime fixture set: every valid case, chunked by hand
    for (const fixture of FIXTURES.cases) {
      if (fixture.error) continue;
      const bytes = streamEnc.encode(fixture.input);
      const got = await collectAll(eachEvent(streamOf(fixedChunks(bytes, 1))));
      assert.deepEqual(got, fixture.events, fixture.name);
      assert.deepEqual(got, await events(fixture.input), `${fixture.name}: equals events()`);
    }
    // the malformed fixture: the recorder's stream-global 1-based mark
    const bad = FIXTURES.cases.find((c) => c.error);
    await assert.rejects(
      () => collectAll(eachEvent(streamOf(fixedChunks(streamEnc.encode(bad.input), 2)))),
      (e) => e.name === "YamlError" && e.line === bad.error.line && e.column === bad.error.column,
    );
    // an error after a sealed document carries the position in the stream
    await assert.rejects(
      () => collectAll(eachEvent(streamOf(fixedChunks(
        streamEnc.encode("a: 1\n---\nb: [1,\n"), 3)))),
      (e) => e.name === "YamlError" && e.line >= 3,
    );
    // scalar values and tags ride the same normalized shapes
    const evs = await collectAll(eachEvent('k: 1\nf: 1.5\nb: true\nn: null\nq: "x"\n'));
    const kinds = evs.filter((e) => e.type === "scalar").map((e) => [e.value, e.tagId]);
    assert.deepEqual(kinds, [["k", "str"], ["1", "int"], ["f", "str"], ["1.5", "float"],
      ["b", "str"], ["true", "bool"], ["n", "str"], ["null", "null"], ["q", "str"], ["x", "str"]]);
  });

test("streams: an early break frees the recorder, cancels the reader and keeps the heap flat",
  { skip: STREAM_SKIP }, async () => {
    const { eachDocument, eachEvent, loadAsync, wasmModule } = await import("../src/index.js");
    const mod = await wasmModule();
    const src = "a: 1\n---\nb: 2\n---\nc: 3\n";
    const bytes = streamEnc.encode(src);
    const hooks = {};
    // warm up: the first walk grows the heap to its high-water mark
    for (let i = 0; i < 4; i++) {
      for await (const it of eachDocument(streamOf(fixedChunks(bytes, 2)))) void it;
    }
    const before = mod.HEAPU8.length;
    for (let i = 0; i < 100; i++) {
      const h = {};
      for await (const it of eachDocument(streamOf(fixedChunks(bytes, 2), h))) {
        void it;
        break; // break at the FIRST document — the generator's finally owns the frees
      }
      assert.equal(h.cancelled, true, "the reader was cancelled on the early break");
    }
    assert.equal(mod.HEAPU8.length, before,
      "the wasm heap grew across early-break stream walks (a recorder or framer leaked)");
    // the shim has 8 stream slots: 100 early breaks without a free would
    // have exhausted them long ago — the walk after them still answers
    const items = await collectAll(eachDocument(streamOf(fixedChunks(bytes, 3))));
    assert.deepEqual(docsOf(items), [{ a: 1 }, { b: 2 }, { c: 3 }]);
    // the same for eachEvent and loadAsync early releases
    for (let i = 0; i < 20; i++) {
      for await (const ev of eachEvent(streamOf(fixedChunks(bytes, 2)))) {
        void ev;
        break;
      }
      await loadAsync(streamOf(fixedChunks(bytes, 2)));
    }
    assert.equal(mod.HEAPU8.length, before, "the wasm heap grew across early-break eachEvent/loadAsync");
    // an early break inside a ReadableStream also reaches the source's cancel
    void hooks;
  });

test("streams: no heap growth after an early-break loop under --expose-gc",
  { skip: STREAM_SKIP || (globalThis.gc ? false : "run with --expose-gc for the RSS sanity") },
  async () => {
    const { eachDocument } = await import("../src/index.js");
    const bytes = streamEnc.encode("a: 1\n---\nb: 2\n");
    for (let i = 0; i < 10; i++) {
      for await (const it of eachDocument(streamOf(fixedChunks(bytes, 1)))) void it;
    }
    globalThis.gc();
    const before = process.memoryUsage().heapUsed;
    for (let i = 0; i < 100; i++) {
      for await (const it of eachDocument(streamOf(fixedChunks(bytes, 1)))) {
        void it;
        break;
      }
    }
    globalThis.gc();
    const grew = process.memoryUsage().heapUsed - before;
    assert.ok(grew < 32 * 1024 * 1024, `JS heap grew by ${grew} bytes across early-break walks`);
  });

test("streams: the options door rides the stream walk (schema, max_depth)",
  { skip: STREAM_SKIP }, async () => {
    const { eachDocument } = await import("../src/index.js");
    const src = "--- True\n--- FALSE\n--- ~\n--- true\n--- 1.5\n";
    const bytes = streamEnc.encode(src);
    const core = await collectAll(eachDocument(streamOf(fixedChunks(bytes, 2))));
    const coreString = await collectAll(eachDocument(src));
    assert.deepEqual(core, coreString);
    assert.deepEqual(docsOf(core), [true, false, null, true, 1.5]);
    const json = await collectAll(
      eachDocument(streamOf(fixedChunks(bytes, 2)), { schema: "json" }));
    assert.deepEqual(docsOf(json), docsOf(await collectAll(eachDocument(src, { schema: "json" }))));
    assert.deepEqual(docsOf(json), ["True", "FALSE", "~", true, 1.5]);
    // max_depth: the deep frame fails as ITS item and the walk continues
    const deep = "--- " + "[".repeat(50) + "]".repeat(50) + "\n--- recovered\n";
    const deepBytes = streamEnc.encode(deep);
    const capped = await collectAll(
      eachDocument(streamOf(fixedChunks(deepBytes, 5)), { max_depth: 10 }));
    const cappedString = await collectAll(eachDocument(deep, { max_depth: 10 }));
    assert.deepEqual(docsOf(capped), docsOf(cappedString));
    assert.equal(capped.length, 2);
    assert.ok(capped[0].error instanceof Error);
    assert.match(capped[0].error.message, /depth/);
    assert.equal(capped[1].document, "recovered");
    // the options door stays strict on the stream door too
    await assert.rejects(
      () => collectAll(eachDocument(streamOf(fixedChunks(bytes, 2)), { schema: "compat" })),
      /schema must be/);
  });

test("streams: two interleaved walks do not clobber each other",
  { skip: STREAM_SKIP }, async () => {
    const { eachDocument, eachEvent } = await import("../src/index.js");
    const a = "a1: 1\n---\na2: 2\n---\na3: 3\n";
    const b = "- b1\n---\n- b2\n";
    const ia = eachDocument(streamOf(fixedChunks(streamEnc.encode(a), 2)))[Symbol.asyncIterator]();
    const ib = eachDocument(streamOf(fixedChunks(streamEnc.encode(b), 3)))[Symbol.asyncIterator]();
    const gotA = [];
    const gotB = [];
    for (;;) {
      const [ra, rb] = await Promise.all([ia.next(), ib.next()]);
      if (!ra.done) gotA.push(ra.value.document);
      if (!rb.done) gotB.push(rb.value.document);
      if (ra.done && rb.done) break;
    }
    assert.deepEqual(gotA, [{ a1: 1 }, { a2: 2 }, { a3: 3 }]);
    assert.deepEqual(gotB, [["b1"], ["b2"]]);
    // an events walk interleaved with a document walk
    const ie = eachEvent(streamOf(fixedChunks(streamEnc.encode(a), 4)))[Symbol.asyncIterator]();
    const id = eachDocument(streamOf(fixedChunks(streamEnc.encode(b), 4)))[Symbol.asyncIterator]();
    const [evs, docs] = await Promise.all([
      (async () => { const o = []; for (;;) { const r = await ie.next(); if (r.done) break; o.push(r.value); } return o; })(),
      (async () => { const o = []; for (;;) { const r = await id.next(); if (r.done) break; o.push(r.value.document); } return o; })(),
    ]);
    assert.equal(evs.length, (await collectAll(eachEvent(a))).length);
    assert.deepEqual(docs, [["b1"], ["b2"]]);
  });

test("streams: input and chunk validation is loud", { skip: STREAM_SKIP }, async () => {
  const { eachDocument, loadAllAsync, eachEvent } = await import("../src/index.js");
  await assert.rejects(
    () => collectAll(eachDocument({})), /takes a string, Uint8Array/);
  await assert.rejects(() => loadAllAsync(42), /takes a string, Uint8Array/);
  await assert.rejects(
    () => collectAll(eachEvent(streamOf([42]))), /stream chunks must be Uint8Array/);
  await assert.rejects(
    () => collectAll(eachDocument(streamOf([{ nope: 1 }]))), /stream chunks must be Uint8Array/);
  await assert.rejects(
    () => collectAll(eachDocument(null)), /needs an input/);
});

test("streams: the capability probe refuses a stale dist", { skip: STREAM_SKIP }, async () => {
  const { eachDocument, loadAllAsync, eachEvent, wasmModule } = await import("../src/index.js");
  const mod = await wasmModule();
  const realOpen = mod._yeptris_wasm_stream_open;
  mod._yeptris_wasm_stream_open = undefined;
  try {
    await assert.rejects(
      () => collectAll(eachDocument(streamOf([streamEnc.encode("a: 1\n")]))),
      /streaming faces \(stale artifact\)/);
    await assert.rejects(() => loadAllAsync("a: 1\n"), /streaming faces/);
    await assert.rejects(() => collectAll(eachEvent("a: 1\n")), /streaming faces/);
    // the string one-shot walk is untouched by the probe
    const items = await collectAll(eachDocument("--- 1\n--- 2\n"));
    assert.deepEqual(docsOf(items), [1, 2]);
  } finally {
    mod._yeptris_wasm_stream_open = realOpen;
  }
  // the export is back: the stream faces answer again
  assert.deepEqual(await loadAllAsync(streamOf(fixedChunks(streamEnc.encode("a: 1\n"), 2))),
    [{ a: 1 }]);
});

test("streams: the built dist carries the streaming exports", async () => {
  const factory = (await import("../dist/yeptris.mjs")).default;
  const m = await factory();
  for (const fn of ["_yeptris_wasm_stream_open", "_yeptris_wasm_stream_feed",
                    "_yeptris_wasm_stream_sealed", "_yeptris_wasm_stream_count",
                    "_yeptris_wasm_stream_records", "_yeptris_wasm_stream_arena",
                    "_yeptris_wasm_stream_arena_len", "_yeptris_wasm_stream_close",
                    "_yeptris_wasm_frame_open", "_yeptris_wasm_frame_next",
                    "_yeptris_wasm_frame_live", "_yeptris_wasm_frame_index",
                    "_yeptris_wasm_frame_cursor", "_yeptris_wasm_frame_buffer",
                    "_yeptris_wasm_frame_buffer_len", "_yeptris_wasm_frame_close"]) {
    assert.equal(typeof m[fn], "function", `${fn} must be exported`);
  }
});

test("streams: a pull-driven ReadableStream walks a chain of documents",
  { skip: STREAM_SKIP }, async () => {
    const { eachDocument } = await import("../src/index.js");
    // the WHATWG stream machinery prefetches (its queue high-water
    // mark), so this pins the pull-driven door's correctness — the
    // per-chunk seal is the recorder feed's own contract (the fuzz
    // above proves the docs match at every split)
    const docs = ["--- one\n", "--- two\n", "--- three\n"];
    const chunks = docs.map((d) => streamEnc.encode(d));
    let next = 0;
    const rs = new ReadableStream({
      pull(c) {
        if (next < chunks.length) c.enqueue(chunks[next++]);
        else c.close();
      },
    });
    const got = await collectAll(eachDocument(rs));
    assert.deepEqual(docsOf(got), ["one", "two", "three"]);
  });

// ---- the plan face (plan.h; the compiled columnar walk) ------------------
//
// The rs face (yeptris-rs 0.6.78, src/lib.rs `pub mod plan`) is the
// reference shape: compile once from a strict-JSON spec, apply to a
// document in ONE C pass, read typed columns. Across the wasm boundary
// the walk is RETAINED state (the result borrows the document, the
// document borrows the input copy), and every accessor COPIES its
// answer out of the heap — nothing engine-owned survives free().

const PLAN_SPEC = JSON.stringify({
  kind: "seq",
  path: "items",
  children: [
    { name: "id", kind: "int" },
    { name: "score", kind: "float" },
    { name: "tag", kind: "str" },
    { name: "ok", kind: "bool" },
  ],
});

const PLAN_DOC = [
  "items:",
  "  - {id: 7, score: 0.5, tag: x, ok: true}",
  "  - {id: 9, score: 1.5, tag: y, ok: false}",
  "",
].join("\n");

test("compilePlan: one compile, many walks (the economy)", async () => {
  const { compilePlan } = await import("../src/index.js");
  const plan = await compilePlan(PLAN_SPEC);
  assert.equal(plan.columnCount, 4);
  const r1 = plan.walk(PLAN_DOC);
  assert.equal(r1.rows, 2);
  const r2 = plan.walk("items:\n  - {id: 1, score: 2.5, tag: z, ok: true}\n");
  assert.equal(r2.rows, 1);
  r1.free();
  r2.free();
  plan.free();
});

test("plan walk: typed columns pin the rs contract (bools read as 0/1)", async () => {
  const { compilePlan } = await import("../src/index.js");
  const plan = await compilePlan(PLAN_SPEC);
  const r = plan.walk(PLAN_DOC);
  assert.equal(r.kind(0), "int");
  assert.equal(r.kind(1), "float");
  assert.equal(r.kind(2), "str");
  assert.equal(r.kind(3), "bool");
  assert.deepEqual(r.ints(0), [7, 9]);
  assert.deepEqual(r.floats(1), [0.5, 1.5]);
  assert.deepEqual(r.strs(2), ["x", "y"]);
  assert.deepEqual(r.ints(3), [1, 0]); // bools read through ints (the engine's columnar contract)
  assert.deepEqual(Array.from(r.nulls(0)), [0, 0]);
  r.free();
  plan.free();
});

test("plan walk: null and missing leaves mark the slot null", async () => {
  const { compilePlan } = await import("../src/index.js");
  const plan = await compilePlan(
    JSON.stringify({ kind: "seq", path: "items", children: [{ name: "id", kind: "int" }] }));
  const r = plan.walk("items:\n  - {id: 7}\n  - {id: null}\n  - {id: 8}\n");
  assert.equal(r.rows, 3);
  assert.equal(r.ints(0)[0], 7);
  assert.equal(r.ints(0)[2], 8);
  assert.deepEqual(Array.from(r.nulls(0)), [0, 1, 0]);
  r.free();
  plan.free();
});

test("plan walk: a map-of-rows root walks the mapping values", async () => {
  const { compilePlan } = await import("../src/index.js");
  const plan = await compilePlan(
    JSON.stringify({ kind: "map", path: "rows", children: [{ name: "id", kind: "int" }] }));
  const r = plan.walk("rows:\n  r1: {id: 1}\n  r2: {id: 2}\n");
  assert.equal(r.rows, 2);
  assert.deepEqual(r.ints(0), [1, 2]);
  r.free();
  plan.free();
});

test("plan walk: a segmented path walks mapping by mapping", async () => {
  const { compilePlan } = await import("../src/index.js");
  const plan = await compilePlan(JSON.stringify({
    kind: "seq",
    path: ["outer", "items"],
    children: [{ name: "id", kind: "int" }],
  }));
  const r = plan.walk("outer:\n  items:\n    - id: 5\n    - id: 6\n");
  assert.equal(r.rows, 2);
  assert.deepEqual(r.ints(0), [5, 6]);
  r.free();
  plan.free();
});

test("plan walk: a shape disagreement raises, never lies", async () => {
  const { compilePlan } = await import("../src/index.js");
  const plan = await compilePlan(PLAN_SPEC);
  await assert.rejects(
    () => Promise.resolve().then(() => plan.walk("other: 1\n")),
    (e) => e.name === "YamlError");
  plan.free();
});

test("compilePlan: a malformed spec raises (bad JSON carries the byte)", async () => {
  const { compilePlan } = await import("../src/index.js");
  await assert.rejects(
    () => compilePlan('{"kind": '),
    // the engine's JSON walk positions by byte offset in the message
    // (line/col are 0 — that channel is the YAML reader's)
    (e) => e.name === "YamlError" && /byte 9/.test(e.message));
  // a spec that parses but names no engine kind is refused too
  await assert.rejects(
    () => compilePlan('{"kind": "table", "path": "items"}'),
    (e) => e.name === "YamlError");
});

test("Plan: direct construction is refused; free is idempotent; reuse after free throws", async () => {
  const { compilePlan, Plan } = await import("../src/index.js");
  assert.throws(() => new Plan(), TypeError);
  const plan = await compilePlan(PLAN_SPEC);
  const r = plan.walk(PLAN_DOC);
  assert.equal(plan.freed, false);
  plan.free();
  assert.equal(plan.freed, true);
  plan.free(); // idempotent
  assert.throws(() => plan.walk(PLAN_DOC), /freed/);
  // the result object is dead with the walk it came from: its accessors
  // refuse after the plan's walk state was released
  r.free();
  assert.equal(r.freed, true);
  r.free();
  assert.throws(() => r.rows, /freed/);
});

test("plan walk: a stale result refuses to answer (walk A, then walk B)", async () => {
  const { compilePlan } = await import("../src/index.js");
  const plan = await compilePlan(PLAN_SPEC);
  const a = plan.walk(PLAN_DOC);
  const b = plan.walk("items:\n  - {id: 1, score: 2.5, tag: z, ok: true}\n");
  // the walk is the shim's retained state: a's accessors would silently
  // answer b's data — they refuse instead
  assert.throws(() => a.rows, /stale/);
  assert.equal(b.rows, 1);
  assert.deepEqual(b.ints(0), [1]);
  b.free();
  a.free();
  plan.free();
});

test("plan walk: the retained state frees after every walk (success and error)", async () => {
  const { compilePlan, wasmModule } = await import("../src/index.js");
  const mod = await wasmModule();
  const plan = await compilePlan(PLAN_SPEC);
  const r = plan.walk(PLAN_DOC);
  r.free();
  assert.equal(mod._yeptris_wasm_plan_rows(), 0, "walk not freed after free()");
  assert.equal(mod._yeptris_wasm_plan_ints(0), 0);
  await assert.rejects(() => Promise.resolve().then(() => plan.walk("other: 1\n")));
  assert.equal(mod._yeptris_wasm_plan_rows(), 0, "walk not freed after an error");
  plan.free();
});

test("compilePlanSync + walk: the plan face rides synchronously after init", async () => {
  const { init, compilePlanSync } = await import("../src/index.js");
  await init();
  const plan = compilePlanSync(PLAN_SPEC);
  const r = plan.walk(PLAN_DOC);
  assert.equal(r.rows, 2);
  assert.deepEqual(r.ints(0), [7, 9]);
  r.free();
  plan.free();
});

// ---- the tape face (tape.h; the columnar JSON parse) ---------------------
//
// One fused strict walk appends ONE record per token — no DOM, no
// views: kinds/offs/lens columns, numbers recorded as spans, strings
// zero-copy into the caller's buffer. yeptris_tape_columns
// materializes the compat columns (the shim calls it before handing
// out pointers); yeptris_tape_convert converts the number spans
// (the authority for the lenient route's deferred NUM records too).

test("parseJsonTape: the record stream pins the strict walk", async () => {
  const { parseJsonTape, TAPE_KINDS } = await import("../src/index.js");
  const src = '{"a":"hi","n":2.5}';
  const tape = await parseJsonTape(src);
  assert.equal(tape.count, 7);
  const cols = tape.columns();
  assert.deepEqual(Array.from(cols.kinds), [
    TAPE_KINDS.doc,
    TAPE_KINDS["map-open"],
    TAPE_KINDS.str,
    TAPE_KINDS.str,
    TAPE_KINDS.str,
    TAPE_KINDS.float,
    TAPE_KINDS.close,
  ]);
  // the container links ride the off column (matching open/close)
  assert.equal(cols.offs[1], 6);
  assert.equal(cols.offs[6], 1);
  // the value span is zero-copy into the source: decode against it
  assert.equal(src.slice(cols.offs[3], cols.offs[3] + cols.lens[3]), "hi");
  tape.free();
});

test("tape convert: numbers convert dense and in tape order", async () => {
  const { parseJsonTape } = await import("../src/index.js");
  const tape = await parseJsonTape('{"i":3,"f":0.25,"j":7}');
  assert.deepEqual(tape.convert(), { ints: [3, 7], floats: [0.25] });
  tape.free();
});

test("tape convert: the [from,to) window slices by record index", async () => {
  const { parseJsonTape } = await import("../src/index.js");
  const tape = await parseJsonTape('{"i":3,"f":0.25,"j":7}');
  assert.deepEqual(tape.convert(4, tape.count), { ints: [7], floats: [0.25] });
  assert.deepEqual(tape.convert(0, 4), { ints: [3], floats: [] });
  tape.free();
});

test("parseJsonTape: scalar roots ride (a single record after the boundary)", async () => {
  const { parseJsonTape, TAPE_KINDS } = await import("../src/index.js");
  const num = await parseJsonTape("42");
  assert.equal(num.count, 2);
  assert.deepEqual(Array.from(num.columns().kinds), [TAPE_KINDS.doc, TAPE_KINDS.int]);
  assert.deepEqual(num.convert(), { ints: [42], floats: [] });
  num.free();
  const flag = await parseJsonTape("true");
  assert.deepEqual(Array.from(flag.columns().kinds), [TAPE_KINDS.doc, TAPE_KINDS.true]);
  assert.deepEqual(flag.convert(), { ints: [], floats: [] });
  flag.free();
});

test("parseJsonTape: malformed JSON raises (strict grammar enforced)", async () => {
  const { parseJsonTape } = await import("../src/index.js");
  // the engine's JSON walk positions by byte offset in the message
  // (line/col are 0 — that channel is the YAML reader's)
  await assert.rejects(
    () => parseJsonTape('{"a":'),
    (e) => e.name === "YamlError" && /byte 5/.test(e.message));
  // the strict route validates number grammar at parse: a malformed
  // span never reaches the tape
  await assert.rejects(() => parseJsonTape('{"a":1.2.3}'), (e) => e.name === "YamlError");
});

test("JsonTape: direct construction is refused; free is idempotent; reuse after free throws", async () => {
  const { parseJsonTape, JsonTape } = await import("../src/index.js");
  assert.throws(() => new JsonTape(), TypeError);
  const tape = await parseJsonTape('{"a":1}');
  assert.equal(tape.freed, false);
  tape.free();
  assert.equal(tape.freed, true);
  tape.free();
  assert.throws(() => tape.count, /freed/);
  assert.throws(() => tape.columns(), /freed/);
  assert.throws(() => tape.convert(), /freed/);
});

test("the tape frees its retained state after every parse (success and error)", async () => {
  const { parseJsonTape, wasmModule } = await import("../src/index.js");
  const mod = await wasmModule();
  const tape = await parseJsonTape('{"a":1}');
  tape.free();
  assert.equal(mod._yeptris_wasm_tape_count(), 0, "tape not freed after free()");
  await assert.rejects(() => parseJsonTape('{"a":'));
  assert.equal(mod._yeptris_wasm_tape_count(), 0, "tape not freed after an error");
});

test("parseJsonTapeSync: the tape face rides synchronously after init", async () => {
  const { init, parseJsonTapeSync } = await import("../src/index.js");
  await init();
  const tape = parseJsonTapeSync('{"k":[1,2]}');
  assert.deepEqual(tape.convert(), { ints: [1, 2], floats: [] });
  tape.free();
});

// ---- the tape's two boundary crossings (#78) -----------------------------
//
// INPUT: text rides ONE native TextEncoder.encodeInto (emscripten's
// lengthBytesUTF8 + stringToUTF8 were two per-character JS loops —
// 74% of the lane's self time, 800 of its 1100 us on the 186 KB users
// document); UTF-8 bytes ride one HEAPU8.set (no encode at all); the
// shim's owned twin retains the host's buffer as the tape's source
// copy (no wasm-side memcpy). STRINGS: strings() decodes the source
// ONCE and slices (the string door's own text is sliced without any
// decode); stringAt(i) decodes one span on demand. The two new exports
// ride the capability probe (the CBOR precedent): an older dist keeps
// parsing through the copying twin and refuses strings() by name.

const TAPE_SRC_OK = await (async () => {
  const { wasmModule } = await import("../src/index.js");
  try {
    const m = await wasmModule();
    return typeof m._yeptris_wasm_tape_source === "function" &&
      typeof m._yeptris_wasm_tape_parse_owned === "function";
  } catch {
    return false;
  }
})();
const TAPE_SRC_SKIP = !TAPE_SRC_OK &&
  "the loaded wasm predates the #78 doors (capability probe — rebuild with build.sh)";

// a non-ASCII document with every UTF-8 width: 2-byte (é), a surrogate
// pair (😀, 4 bytes / 2 units), 3-byte CJK, and escapes
const NON_ASCII = '{"k":"é😀汉字\\n\\u00e9","list":["日","😀","x"],"tail":"end"}';
const NON_ASCII_STRS = ["k", "é😀汉字\né", "list", "日", "😀", "x", "tail", "end"];

test("tape: the text crossing carries every UTF-8 width byte-exact (#78)", async () => {
  const { parseJsonTape, TAPE_KINDS } = await import("../src/index.js");
  const tape = await parseJsonTape(NON_ASCII);
  const cols = tape.columns();
  // the spans are BYTE offsets into the UTF-8 wire: "é" is 2 bytes,
  // the emoji 4, each CJK char 3 — the key "k" sits at byte 2, its
  // value at byte 6 and spans 2+4+6+2+6 = 20 bytes
  assert.equal(cols.offs[2], 2);
  assert.equal(cols.lens[2], 1);
  assert.equal(cols.offs[3], 6);
  assert.equal(cols.lens[3], 20);
  assert.equal(cols.kinds[3], TAPE_KINDS.str);
  assert.equal(tape._srcLen, new TextEncoder().encode(NON_ASCII).length);
  tape.free();
});

test("tape: the bytes door rides Uint8Array/Buffer/ArrayBuffer/DataView/typed views; strings still ride",
  async () => {
    const { parseJsonTape, parseJsonTapeSync, init } = await import("../src/index.js");
    const src = '{"a":"hi","n":2.5,"u":[1,2]}';
    const viaText = await parseJsonTape(src);
    const want = viaText.columns();
    const wantStrs = viaText.strings();
    const wantNums = viaText.convert();
    viaText.free();
    const u8 = new TextEncoder().encode(src);
    const ab = u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
    // a view at a byte OFFSET over a larger buffer: the door reads the
    // view's own bytes, never the whole backing buffer
    const padded = new Uint8Array(ab.byteLength + 8);
    padded.set(new Uint8Array(ab), 4);
    const inputs = [
      u8,
      Buffer.from(src), // fs hands these out
      ab,
      new DataView(ab),
      new DataView(padded.buffer, 4, ab.byteLength),
      new Uint8Array(padded.buffer, 4, ab.byteLength),
      new Uint8ClampedArray(padded.buffer, 4, ab.byteLength),
      padded.subarray(4, 4 + ab.byteLength),
    ];
    for (const input of inputs) {
      const tape = await parseJsonTape(input);
      const cols = tape.columns();
      assert.deepEqual(Array.from(cols.kinds), Array.from(want.kinds));
      assert.deepEqual(Array.from(cols.offs), Array.from(want.offs));
      assert.deepEqual(Array.from(cols.lens), Array.from(want.lens));
      assert.deepEqual(tape.strings(), wantStrs);
      assert.deepEqual(tape.convert(), wantNums);
      tape.free();
    }
    // bytes are not text and text is not bytes: numbers, null, undefined
    // are refused by name; malformed BYTES raise the parse error
    await assert.rejects(() => parseJsonTape(42), TypeError);
    await assert.rejects(() => parseJsonTape(null), TypeError);
    await assert.rejects(() => parseJsonTape(undefined), TypeError);
    await assert.rejects(
      () => parseJsonTape(new Uint8Array([0x7b, 0x22, 0x61, 0x22, 0x3a])),
      (e) => e.name === "YamlError" && /byte/.test(e.message));
    await init();
    const sync = parseJsonTapeSync(u8);
    assert.deepEqual(sync.convert(), wantNums);
    sync.free();
  });

test("tape: the bytes door decodes non-ASCII bytes like the text door", async () => {
  const { parseJsonTape } = await import("../src/index.js");
  // one live tape at a time (the retained-state law): read each tape
  // fully before the next parse
  const viaBytes = await parseJsonTape(new TextEncoder().encode(NON_ASCII));
  const bytesStrs = viaBytes.strings();
  const bytesOffs = Array.from(viaBytes.columns().offs);
  viaBytes.free();
  const viaText = await parseJsonTape(NON_ASCII);
  assert.deepEqual(bytesStrs, NON_ASCII_STRS);
  assert.deepEqual(viaText.strings(), NON_ASCII_STRS);
  assert.deepEqual(bytesOffs, Array.from(viaText.columns().offs));
  viaText.free();
});

test("tape strings(): dense in tape order, keys and values, escapes unescaped",
  async () => {
    const { parseJsonTape, TAPE_KINDS } = await import("../src/index.js");
    const src = '{"a":"hi","e":"q\\"\\\\\\b\\f\\n\\r\\t\\/\\u0041\\ud83d\\ude00",' +
      '"plain":"no escapes","empty":"","n":1,"b":true,"z":null}';
    const tape = await parseJsonTape(src);
    const cols = tape.columns();
    const strs = tape.strings();
    assert.deepEqual(strs, [
      "a", "hi", "e", 'q"\\\b\f\n\r\t/A😀', "plain", "no escapes", "empty", "", "n", "b", "z",
    ]);
    // the j-th str record IS strings[j]: cross-check the batch against
    // the lazy door for every str record
    let j = 0;
    for (let i = 0; i < cols.kinds.length; i++) {
      if (cols.kinds[i] !== TAPE_KINDS.str) continue;
      assert.equal(strs[j], tape.stringAt(i), `record ${i}`);
      j++;
    }
    assert.equal(j, strs.length);
    tape.free();
    // the same cross-check walks the non-ASCII byte->unit mapping
    const wide = await parseJsonTape(NON_ASCII);
    const wcols = wide.columns();
    const wstrs = wide.strings();
    let k = 0;
    for (let i = 0; i < wcols.kinds.length; i++) {
      if (wcols.kinds[i] !== TAPE_KINDS.str) continue;
      assert.equal(wstrs[k], wide.stringAt(i), `record ${i}`);
      k++;
    }
    assert.equal(k, wstrs.length);
    wide.free();
  });

test("tape stringAt(i): the lazy door names its refusals", async () => {
  const { parseJsonTape, TAPE_KINDS } = await import("../src/index.js");
  // records: doc, map-open, "a", "hi", "n", 2.5, close
  const tape = await parseJsonTape('{"a":"hi","n":2.5}');
  assert.equal(tape.stringAt(2), "a");
  assert.equal(tape.stringAt(3), "hi");
  assert.equal(tape.stringAt(4), "n");
  for (const i of [0, 1, 5, 6]) {
    assert.throws(() => tape.stringAt(i), (e) => e.name === "RangeError" && /not a str record/.test(e.message), `record ${i}`);
  }
  for (const i of [7, 100, -1, 1.5, NaN, "3"]) {
    assert.throws(() => tape.stringAt(i), RangeError, `index ${i}`);
  }
  assert.equal(tape.columns().kinds[5], TAPE_KINDS.float);
  tape.free();
  assert.throws(() => tape.stringAt(2), /freed/);
  const stale = await parseJsonTape('{"x":"y"}');
  const newer = await parseJsonTape('{"x":"z"}');
  assert.throws(() => stale.strings(), /stale/);
  assert.throws(() => stale.stringAt(2), /stale/);
  assert.equal(newer.strings()[1], "z");
  newer.free();
  assert.throws(() => newer.strings(), /freed/);
  assert.throws(() => newer.stringAt(2), /freed/);
});

test("tape: the owned twin retains the host buffer — no heap growth, the error path frees too",
  { skip: TAPE_SRC_SKIP },
  async () => {
    const { parseJsonTape, wasmModule } = await import("../src/index.js");
    const m = await wasmModule(); // THE instance every face shares
    // a document large enough that a leaked buffer per parse (the
    // lane's own pattern: no free, the next parse releases) would
    // grow the heap by hundreds of pages over 300 parses
    const big = JSON.stringify({
      users: Array.from({ length: 800 }, (_, i) => ({ id: i, name: `User ${i}`, email: `u${i}@example.com` })),
    });
    for (let i = 0; i < 10; i++) await parseJsonTape(big);
    const before = m.HEAPU8.length;
    for (let i = 0; i < 300; i++) await parseJsonTape(big);
    assert.equal(m.HEAPU8.length, before, "the heap grew across parses (the retained buffer leaks)");
    for (let i = 0; i < 300; i++) await assert.rejects(() => parseJsonTape(big.slice(0, -40)));
    assert.equal(m.HEAPU8.length, before, "the heap grew across failed parses (the owned buffer leaks on error)");
    for (let i = 0; i < 300; i++) await parseJsonTape(new TextEncoder().encode(big));
    assert.equal(m.HEAPU8.length, before, "the heap grew across bytes-door parses");
    const live = await parseJsonTape('{"a":1}');
    assert.notEqual(m._yeptris_wasm_tape_source(), 0, "no retained source span on a live tape");
    live.free();
    assert.equal(m._yeptris_wasm_tape_source(), 0, "the source span outlived free()");
    // the retained span IS the document: the strings door reads it
    // ({"k":"v"} — the value byte sits at offset 6)
    const t = await parseJsonTape('{"k":"v"}');
    const p = m._yeptris_wasm_tape_source();
    assert.equal(String.fromCharCode(m.HEAPU8[p + 6]), "v");
    t.free();
  });

test("tape: the capability probe — an older dist parses through the copying twin, strings() names the way out",
  async () => {
    const { parseJsonTape, wasmModule } = await import("../src/index.js");
    const m = await wasmModule();
    const owned = m._yeptris_wasm_tape_parse_owned;
    const source = m._yeptris_wasm_tape_source;
    try {
      delete m._yeptris_wasm_tape_parse_owned;
      delete m._yeptris_wasm_tape_source;
      const tape = await parseJsonTape('{"k":[1,2]}');
      assert.deepEqual(tape.convert(), { ints: [1, 2], floats: [] });
      assert.equal(tape.columns().offs.length, tape.count);
      assert.throws(() => tape.strings(), /rebuilt with build\.sh/);
      assert.throws(() => tape.stringAt(2), /rebuilt with build\.sh/);
      tape.free();
      // a failed parse on the copying twin frees the host buffer (no
      // double free, no leak)
      const before = m.HEAPU8.length;
      for (let i = 0; i < 50; i++) await assert.rejects(() => parseJsonTape('{"a":'));
      assert.equal(m.HEAPU8.length, before);
    } finally {
      m._yeptris_wasm_tape_parse_owned = owned;
      m._yeptris_wasm_tape_source = source;
    }
  });

test("tape: the built dist carries the #78 doors (owned twin + source span)",
  { skip: TAPE_SRC_SKIP },
  async () => {
    const factory = (await import("../dist/yeptris.mjs")).default;
    const m = await factory();
    for (const fn of ["_yeptris_wasm_tape_parse_owned", "_yeptris_wasm_tape_source"]) {
      assert.equal(typeof m[fn], "function", `${fn} must be exported`);
    }
  });

test("tape: the byte->unit walk lands every UTF-8 width, both doors, escapes included",
  { skip: TAPE_SRC_SKIP },
  async () => {
    const { parseJsonTape } = await import("../src/index.js");
    // NON_ASCII's value span is 20 BYTES (2+4+3+3+2+6) from byte 6 but
    // 13 UTF-16 UNITS from unit 6: every value AFTER a multi-byte char
    // must still land — "list" sits 11 units earlier than its byte offset
    const viaText = await parseJsonTape(NON_ASCII);
    assert.deepEqual(viaText.strings(), NON_ASCII_STRS);
    viaText.free();
    const viaBytes = await parseJsonTape(new TextEncoder().encode(NON_ASCII));
    assert.deepEqual(viaBytes.strings(), NON_ASCII_STRS);
    viaBytes.free();
    // a wider document: 2-, 3- and 4-byte chars, an escape after them
    const wide = '{"a":"é","b":["😀","汉","x\\n\\u00e9"],"c":"tail\\t"}';
    const t2 = await parseJsonTape(wide);
    assert.deepEqual(t2.strings(), ["a", "é", "b", "😀", "汉", "x\né", "c", "tail\t"]);
    t2.free();
    const t3 = await parseJsonTape(new TextEncoder().encode(wide));
    assert.deepEqual(t3.strings(), ["a", "é", "b", "😀", "汉", "x\né", "c", "tail\t"]);
    t3.free();
    // lone high-surrogate text (malformed JS): TextEncoder writes U+FFFD
    // to the wire (the WHATWG law), so the engine sees well-formed UTF-8
    // and the bytes door answers U+FFFD
    const lone = await parseJsonTape(new TextEncoder().encode('{"k":"a\uD800b"}'));
    assert.deepEqual(lone.strings(), ["k", "a�b"]);
    lone.free();
  });

test("tape: the bundle budget holds after the #78 doors", async () => {
  // the two doors are glue-only (no engine source rides them): the
  // delta over 0.6.104's 355273 bytes is the wrappers
  const { readFileSync } = await import("node:fs");
  const size = readFileSync(new URL("../dist/yeptris.wasm", import.meta.url)).length;
  assert.ok(size < 1024 * 1024, `wasm bundle ${size} bytes exceeds the 1 MiB budget`);
});

test("tape: an exhausted heap refuses the input instead of writing through address 0",
  async () => {
    const { parseJsonTape, load, loadCbor, wasmModule } = await import("../src/index.js");
    const m = await wasmModule();
    const real = m._malloc;
    const realTapeReserve = m._yeptris_wasm_tape_input_reserve;
    const realTextReserve = m._yeptris_wasm_text_input_reserve;
    try {
      m._malloc = () => 0; // what an exhausted wasm heap answers
      // documents past the input arena (yeptris-ts#2013) take the
      // malloc crossing and must refuse, never write through address 0
      await assert.rejects(() => parseJsonTape('"' + "a".repeat(6000) + '"'),
        (e) => e.name === "RangeError" && /heap is exhausted/.test(e.message));
      await assert.rejects(() => parseJsonTape(new Uint8Array(16385)), RangeError);
      await assert.rejects(() => load("a: " + "x".repeat(6000) + "\n"), RangeError);
      // a dist without the arena exports (the capability fallback) takes
      // the malloc crossing even for a small document: the same refusal
      delete m._yeptris_wasm_tape_input_reserve;
      delete m._yeptris_wasm_text_input_reserve;
      await assert.rejects(() => parseJsonTape('{"a":1}'),
        (e) => e.name === "RangeError" && /heap is exhausted/.test(e.message));
      await assert.rejects(() => parseJsonTape(new Uint8Array([0x31])), RangeError);
      await assert.rejects(() => load("a: 1\n"), RangeError); // every text face rides the crossing
      // the CBOR probe inline (CBOR_SKIP is a later top-level const: a
      // test body can run while a top-level await still suspends the
      // module evaluation, so the earlier test must not read it)
      if (typeof m._yeptris_wasm_cbor_load === "function") {
        await assert.rejects(() => loadCbor(new Uint8Array([1])), RangeError);
      }
    } finally {
      m._malloc = real;
      m._yeptris_wasm_tape_input_reserve = realTapeReserve;
      m._yeptris_wasm_text_input_reserve = realTextReserve;
    }
    // the module is intact: the next parses answer normally
    assert.deepEqual((await load("a: 1\n")), { a: 1 });
    const t = await parseJsonTape('{"k":"v"}');
    assert.deepEqual(t.strings(), ["k", "v"]);
    t.free();
  });

// ---- the small-document path (yeptris-ts#97) ------------------------------
//
// The tape row's fixed cost on a ~1 KB document was the columns() COPY
// and the async door (the lane ran 0.30x native JSON.parse on small
// while medium/large led 1.4-2.7x). V8 keeps a typed array of at most
// 64 bytes on the JS heap and gives anything larger an off-heap backing
// store (~350 ns on the measurement box), so the three slices a
// 26-record tape answered cost ~900 ns — twice its parse; and `await
// mod()` inside an async body cost ~330 ns more (a promise resolved
// with a promise: two extra microtask turns). columns() now snapshots
// into ONE backing store (three views), the shim answers
// seq/count/pointers in one crossing, the async door is a resolved
// promise over the Sync body, and parseJsonTapeColumns folds the two
// awaits. These pins hold what the cut must not change: the values,
// the outlives-the-tape snapshot, every refusal, and the per-word
// doors an older dist still answers.

// documents across the snapshot's copy threshold (SNAPSHOT_LOOP_MAX =
// 128 records: a plain JS loop below it, set() above) and the record
// vocabulary; the first is the serialbench js lane's small fixture
const DOCS_97 = [
  '{"config":{"database":{"host":"localhost","port":5432,"name":"myapp","user":"admin","password":"secret"},"cache":{"enabled":true,"ttl":3600}}}', // 26 records
  "[1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24,25,26,27,28,29,30]", // 33: the u32 columns past the 64-byte line
  JSON.stringify(Array.from({ length: 42 }, (_, i) => [i, String(i)])), // 171: set() country
  JSON.stringify({
    users: Array.from({ length: 60 }, (_, i) => ({
      id: i, name: `User ${i}`, email: `u${i}@example.com`, ok: i % 2 === 0, score: i + 0.5,
    })),
  }), // 726
  '{"a":"hi","n":2.5,"t":true,"f":false,"z":null,"e":{},"l":[]}',
  NON_ASCII,
  "42", "true", '"x"', "null",
];

test("tape: the column snapshot is one backing store that outlives the tape (#97)",
  async () => {
    const { parseJsonTape, TAPE_KINDS } = await import("../src/index.js");
    const src = '{"a":"hi","n":2.5}';
    const tape = await parseJsonTape(src);
    const cols = tape.columns();
    // the values (the first test's pins, complete): kinds, container
    // links, the str/float spans
    assert.deepEqual(Array.from(cols.kinds), [
      TAPE_KINDS.doc, TAPE_KINDS["map-open"], TAPE_KINDS.str, TAPE_KINDS.str,
      TAPE_KINDS.str, TAPE_KINDS.float, TAPE_KINDS.close,
    ]);
    assert.deepEqual(Array.from(cols.offs), [0, 6, 2, 6, 11, 14, 1]);
    assert.deepEqual(Array.from(cols.lens), [0, 0, 1, 2, 1, 3, 0]);
    // the layout: three views over ONE snapshot buffer — kinds at byte
    // 0, offs 4-byte aligned after it (align4(7) = 8), lens after offs
    assert.ok(cols.kinds instanceof Uint8Array);
    assert.ok(cols.offs instanceof Uint32Array);
    assert.ok(cols.lens instanceof Uint32Array);
    assert.equal(cols.kinds.buffer, cols.offs.buffer);
    assert.equal(cols.offs.buffer, cols.lens.buffer);
    assert.equal(cols.kinds.byteOffset, 0);
    assert.equal(cols.offs.byteOffset, 8);
    assert.equal(cols.lens.byteOffset, 8 + 4 * 7);
    assert.equal(cols.kinds.buffer.byteLength, 8 + 8 * 7);
    assert.equal(cols.kinds.length, 7);
    assert.equal(cols.offs.length, 7);
    assert.equal(cols.lens.length, 7);
    // the copy OUTLIVES the tape: free() and a newer parse leave it
    // untouched (the contract the three slices always kept)
    tape.free();
    const newer = await parseJsonTape("[1,2,3]");
    assert.deepEqual(Array.from(cols.kinds), [
      TAPE_KINDS.doc, TAPE_KINDS["map-open"], TAPE_KINDS.str, TAPE_KINDS.str,
      TAPE_KINDS.str, TAPE_KINDS.float, TAPE_KINDS.close,
    ]);
    assert.deepEqual(Array.from(cols.offs), [0, 6, 2, 6, 11, 14, 1]);
    assert.equal(src.slice(cols.offs[3], cols.offs[3] + cols.lens[3]), "hi");
    // every call is a FRESH snapshot: a mutation never reaches the next
    const c1 = newer.columns();
    assert.deepEqual(Array.from(c1.kinds), [
      TAPE_KINDS.doc, TAPE_KINDS["seq-open"], TAPE_KINDS.int, TAPE_KINDS.int,
      TAPE_KINDS.int, TAPE_KINDS.close,
    ]);
    c1.kinds[0] = 99;
    c1.offs[2] = 4242;
    const c2 = newer.columns();
    assert.equal(c2.kinds[0], TAPE_KINDS.doc);
    assert.equal(c2.offs[2], 1);
    assert.notEqual(c1.kinds.buffer, c2.kinds.buffer);
    newer.free();
    // an odd count keeps the u32 views aligned (every odd length up to
    // the threshold, then a set()-country odd length)
    for (const n of [1, 3, 7, 127, 129, 1001]) {
      const t = await parseJsonTape(JSON.stringify(Array.from({ length: n }, (_, i) => i)));
      const c = t.columns();
      assert.equal(c.kinds.length, n + 3);
      assert.equal(c.offs.byteOffset % 4, 0);
      assert.equal(c.lens.byteOffset % 4, 0);
      assert.equal(c.kinds.buffer.byteLength, c.lens.byteOffset + 4 * (n + 3));
      assert.equal(c.offs[n + 2], 1); // the close links back to the seq-open
      assert.equal(c.lens[n + 1], String(n - 1).length); // the last int's span
      t.free();
    }
  });

test("tape: the #97 column block and the per-word doors answer identically (the capability probe)",
  async () => {
    const { parseJsonTape, wasmModule, TAPE_KINDS } = await import("../src/index.js");
    const m = await wasmModule();
    assert.equal(typeof m._yeptris_wasm_tape_info, "function",
      "the dist must carry the #97 column block (rebuild with build.sh)");
    // everything the three faces read off the columns: the words, the
    // batch strings, the lazy stringAt(i) for every str record, convert
    const snapshot = (tape) => {
      const cols = tape.columns();
      const at = [];
      for (let i = 0; i < cols.kinds.length; i++) {
        if (cols.kinds[i] === TAPE_KINDS.str) at.push(tape.stringAt(i));
      }
      return {
        count: tape.count,
        kinds: Array.from(cols.kinds),
        offs: Array.from(cols.offs),
        lens: Array.from(cols.lens),
        strs: tape.strings(),
        at,
        nums: tape.convert(),
      };
    };
    const info = m._yeptris_wasm_tape_info;
    try {
      for (const src of DOCS_97) {
        const bytes = new TextEncoder().encode(src);
        for (const input of [src, bytes]) {
          // the #97 block (the dist as built)
          const fast = snapshot(await parseJsonTape(input));
          // the per-word doors: an older dist lacks the block
          const legacyTape = await parseJsonTape(input);
          delete m._yeptris_wasm_tape_info;
          const legacy = snapshot(legacyTape);
          m._yeptris_wasm_tape_info = info;
          assert.deepEqual(legacy, fast, `${JSON.stringify(src.slice(0, 40))} (${input === src ? "text" : "bytes"})`);
          assert.equal(fast.count, fast.kinds.length);
          // and the stale guard rides the block: a newer parse refuses
          // the older tape through the same words
          const older = await parseJsonTape(input);
          await parseJsonTape("{}");
          assert.throws(() => older.columns(), /stale/);
          assert.throws(() => older.strings(), /stale/);
          assert.throws(() => older.stringAt(0), /stale/);
        }
      }
    } finally {
      m._yeptris_wasm_tape_info = info;
    }
  });

test("tape: the fused read keeps every refusal — freed, stale, dead (#97)", async () => {
  const { parseJsonTape } = await import("../src/index.js");
  const tape = await parseJsonTape('{"a":"hi"}');
  tape.free();
  for (const who of [() => tape.columns(), () => tape.strings(), () => tape.stringAt(0)]) {
    assert.throws(who, (e) => /freed/.test(e.message));
  }
  const stale = await parseJsonTape('{"a":"hi"}');
  await parseJsonTape('{"b":2}');
  assert.throws(() => stale.columns(), /stale/);
  assert.throws(() => stale.strings(), /stale/);
  assert.throws(() => stale.stringAt(0), /stale/);
  // a tape replaced by a FAILED parse: the generation did not advance
  // but the retained state is gone — the materialization refusal, the
  // status spelled, exactly as before
  const dead = await parseJsonTape('{"a":1}');
  await assert.rejects(() => parseJsonTape('{"a":'));
  for (const who of [() => dead.columns(), () => dead.strings(), () => dead.stringAt(0)]) {
    assert.throws(who, (e) => /materialization failed \(status \d+\)/.test(e.message));
  }
  // the range and kind refusals ride the same read
  const live = await parseJsonTape('{"a":"hi","n":2.5}');
  assert.equal(live.stringAt(2), "a");
  assert.equal(live.stringAt(3), "hi");
  assert.throws(() => live.stringAt(5), /not a str record/);
  assert.throws(() => live.stringAt(7), RangeError);
  live.free();
});

test("tape: the built dist carries the #97 column block", async () => {
  const factory = (await import("../dist/yeptris.mjs")).default;
  const m = await factory();
  assert.equal(typeof m._yeptris_wasm_tape_info, "function");
  const addr = m._yeptris_wasm_tape_info();
  assert.ok(addr > 0, "the column block answers a heap address");
  assert.ok(addr % 4 === 0, "the block is 4-byte aligned (u32 words)");
});

test("parseJsonTapeColumns: the folded door answers the tape and its snapshot (#97)",
  async () => {
    const I = await import("../src/index.js");
    const src = '{"a":"hi","n":2.5,"u":[1,2]}';
    const plain = await I.parseJsonTape(src);
    const want = plain.columns();
    const wantStrs = plain.strings();
    const wantNums = plain.convert();
    plain.free();
    const { tape, columns } = await I.parseJsonTapeColumns(src);
    assert.deepEqual(Array.from(columns.kinds), Array.from(want.kinds));
    assert.deepEqual(Array.from(columns.offs), Array.from(want.offs));
    assert.deepEqual(Array.from(columns.lens), Array.from(want.lens));
    assert.equal(tape.count, want.kinds.length);
    // the tape is live and of this generation: the faces ride it
    assert.deepEqual(tape.strings(), wantStrs);
    assert.deepEqual(tape.convert(), wantNums);
    assert.deepEqual(Array.from(tape.columns().offs), Array.from(want.offs));
    // the snapshot outlives the tape, as every columns() answer does
    tape.free();
    assert.deepEqual(Array.from(columns.lens), Array.from(want.lens));
    assert.throws(() => tape.columns(), /freed/);
    // the bytes door and the Sync twin ride the same body
    const sync = I.parseJsonTapeColumnsSync(new TextEncoder().encode(src));
    assert.deepEqual(Array.from(sync.columns.kinds), Array.from(want.kinds));
    assert.deepEqual(Array.from(sync.columns.offs), Array.from(want.offs));
    assert.deepEqual(Array.from(sync.columns.lens), Array.from(want.lens));
    assert.deepEqual(sync.tape.strings(), wantStrs);
    sync.tape.free();
    // the refusals are parseJsonTape's (rejected, never thrown)
    await assert.rejects(() => I.parseJsonTapeColumns("{"), (e) => e.name === "YamlError");
    await assert.rejects(() => I.parseJsonTapeColumns('{"a":1.2.3}'), (e) => e.name === "YamlError");
    await assert.rejects(() => I.parseJsonTapeColumns(42), TypeError);
    await assert.rejects(() => I.parseJsonTapeColumns(null), TypeError);
    assert.throws(() => I.parseJsonTapeColumnsSync("{"), (e) => e.name === "YamlError");
    assert.throws(() => I.parseJsonTapeColumnsSync(42), TypeError);
    // the module is intact
    const again = await I.parseJsonTapeColumns('{"k":"v"}');
    assert.deepEqual(again.tape.strings(), ["k", "v"]);
    again.tape.free();
  });

test("parseJsonTape: the door answers a Promise and never throws synchronously (#97)",
  async () => {
    const I = await import("../src/index.js");
    await I.init(); // the cached posture — the hot door
    for (const bad of [42, null, undefined, "{", '{"a":1.2.3}']) {
      let p;
      assert.doesNotThrow(() => { p = I.parseJsonTape(bad); });
      assert.ok(p instanceof Promise, `${JSON.stringify(bad)} must answer a Promise`);
      await assert.rejects(p, (e) => e instanceof Error);
    }
    const p = I.parseJsonTape('{"k":"v"}');
    assert.ok(p instanceof Promise);
    const tape = await p;
    assert.deepEqual(tape.strings(), ["k", "v"]);
    tape.free();
    // the cold posture (a FRESH module instance): the lazy import's own
    // promise carries the first call, then the cached posture answers
    const fresh = await import("../src/index.js?cold-97");
    const cold = fresh.parseJsonTape('{"k":"v"}');
    assert.ok(cold instanceof Promise);
    const coldTape = await cold;
    assert.deepEqual(coldTape.strings(), ["k", "v"]);
    coldTape.free();
    assert.deepEqual((await fresh.parseJsonTape("[1]")).convert(), { ints: [1], floats: [] });
    assert.deepEqual(
      (await fresh.parseJsonTapeColumns("[1]")).columns.kinds.length, 4);
  });

test("parseJsonTapeColumnsSync refuses before init like every Sync form", async () => {
  const fresh = await import("../src/index.js?uninitialized-97");
  assert.throws(() => fresh.parseJsonTapeColumnsSync("{}"), /await init\(\) first/);
});

// ---- the boundary folds (yeptris-ts#2013) --------------------------------
//
// The serialbench js/wasm JSON rows price a small-document fixed cost:
// four wasm crossings plus a malloc/free per tape iteration, a malloc
// and two output crossings per DOM answer, and the engine's render walk
// where the caller's own text already carries the value. These pins
// hold what the cuts must not change: every value and refusal, the
// arena reuse laws (a live tape survives a DOM call; two small inputs
// of the text doors coexist), the packed snapshot, and the capability
// probes (deleting an export falls back to the older doors).

test("tape: a DOM call between parse and read leaves a live tape intact (the separate arenas)",
  async () => {
    const { parseJsonTape, parseJson, serializeJson, load } = await import("../src/index.js");
    const src = '{"key":"value","list":[1,2,3],"u":"\u00e9"}';
    const tape = await parseJsonTape(src);
    assert.deepEqual(tape.strings(), ["key", "value", "list", "u", "\u00e9"]);
    const before = tape.columns();
    // the DOM doors take the TEXT arena; the tape's source is the TAPE
    // arena — neither can clobber the other
    assert.deepEqual(await parseJson('{"dom":"a different small document"}'),
      { dom: "a different small document" });
    assert.deepEqual(await serializeJson({ dom: "another" }), '{"dom":"another"}');
    assert.deepEqual(await load("dom: yaml\n"), { dom: "yaml" });
    assert.deepEqual(tape.strings(), ["key", "value", "list", "u", "\u00e9"]);
    const after = tape.columns();
    assert.deepEqual(Array.from(after.kinds), Array.from(before.kinds));
    assert.deepEqual(Array.from(after.offs), Array.from(before.offs));
    assert.deepEqual(Array.from(after.lens), Array.from(before.lens));
    tape.free();
  });

test("tape: the parse door publishes the column block and the packed snapshot (#2013)",
  async () => {
    const { init, parseJsonTapeSync, wasmModule } = await import("../src/index.js");
    await init();
    const m = await wasmModule();
    assert.equal(typeof m._yeptris_wasm_tape_input_reserve, "function",
      "the dist must carry the arena doors (rebuild with build.sh)");
    assert.equal(typeof m._yeptris_wasm_tape_parse_in, "function");
    assert.equal(typeof m._yeptris_wasm_text_input_reserve, "function");
    assert.equal(typeof m._yeptris_wasm_out_info, "function");
    assert.equal(typeof m._yeptris_wasm_json_check, "function");
    const addr = m._yeptris_wasm_tape_info();
    const t = parseJsonTapeSync('{"a":"hi","n":2.5}'); // 7 records
    const count = t.count;
    assert.equal(count, 7);
    const seq = m._yeptris_wasm_tape_seq();
    assert.equal(m.HEAPU32[addr >> 2], seq, "the parse published the block");
    assert.equal(m.HEAPU32[(addr >> 2) + 1], count);
    const snapPtr = m.HEAPU32[(addr >> 2) + 5];
    const snapLen = m.HEAPU32[(addr >> 2) + 6];
    const kEnd = (count + 3) & ~3;
    assert.ok(snapPtr > 0, "a small tape publishes the packed snapshot");
    assert.equal(snapLen, kEnd + 8 * count);
    const bytes = m.HEAPU8.slice(snapPtr, snapPtr + snapLen);
    const cols = t.columns();
    const offs = new Uint32Array(bytes.buffer, kEnd, count);
    const lens = new Uint32Array(bytes.buffer, kEnd + 4 * count, count);
    assert.deepEqual(Array.from(cols.kinds), Array.from(bytes.subarray(0, count)));
    assert.deepEqual(Array.from(cols.offs), Array.from(offs));
    assert.deepEqual(Array.from(cols.lens), Array.from(lens));
    t.free();
    assert.equal(m.HEAPU32[addr >> 2], 0, "free clears the block's seq");
    assert.equal(m.HEAPU32[(addr >> 2) + 5], 0, "free clears the pack words");
    // past the pack threshold (256 records): no pack, the generic copy
    // answers whole columns byte-equal to the legacy per-word doors
    const bigSrc = JSON.stringify(Array.from({ length: 300 }, (_, i) => i));
    const big = parseJsonTapeSync(bigSrc);
    assert.ok(big.count > 256);
    assert.equal(m.HEAPU32[(addr >> 2) + 5], 0, "a large tape publishes no pack");
    const bc = big.columns();
    assert.equal(bc.kinds.length, big.count);
    assert.equal(bc.offs[big.count - 1], 1); // the close links back to the seq-open
    big.free();
    const legacy = parseJsonTapeSync(bigSrc);
    const info = m._yeptris_wasm_tape_info;
    try {
      delete m._yeptris_wasm_tape_info;
      const lc = legacy.columns();
      assert.deepEqual(Array.from(lc.kinds), Array.from(bc.kinds));
      assert.deepEqual(Array.from(lc.offs), Array.from(bc.offs));
      assert.deepEqual(Array.from(lc.lens), Array.from(bc.lens));
    } finally {
      m._yeptris_wasm_tape_info = info;
    }
    legacy.free();
  });

test("tape: documents past the arena threshold take the malloc door (both input doors)",
  async () => {
    const { parseJsonTape } = await import("../src/index.js");
    const text = JSON.stringify({ pad: "x".repeat(20000), n: 1 });
    const t1 = await parseJsonTape(text);
    assert.deepEqual(t1.strings(), ["pad", "x".repeat(20000), "n"]);
    const c1 = t1.columns();
    t1.free();
    const t2 = await parseJsonTape(new TextEncoder().encode(text));
    assert.deepEqual(t2.strings(), ["pad", "x".repeat(20000), "n"]);
    const c2 = t2.columns();
    assert.deepEqual(Array.from(c2.offs), Array.from(c1.offs));
    assert.deepEqual(Array.from(c2.lens), Array.from(c1.lens));
    t2.free();
  });

test("json door: the gate-only route and the render route answer identically (#2013)",
  async () => {
    const { parseJson, wasmModule } = await import("../src/index.js");
    const m = await wasmModule();
    assert.equal(typeof m._yeptris_wasm_json_check, "function",
      "the dist must carry the gate-only export (rebuild with build.sh)");
    const check = m._yeptris_wasm_json_check;
    const docs = [
      '{"a":1,"b":[1,2,{"c":null}],"d":true,"e":"x"}',
      '{"esc":"\\n\\t\\"\\\\/\\u00e9\\ud83d\\ude00","nul":"a\\u0000b"}',
      '{"a":1,"a":2}', '{"1":1,"10":10,"01":1}', '{"__proto__":{"x":1}}',
      "1e400", "-1e400", "12345678901234567890", "9007199254740993",
      "-0", "1e23", "42", '"x"', "null", "[]", "{}",
      ' \n{"a": 1,\t"b" : [ 1 , 2 ]}\r\n',
    ];
    const enc = new TextEncoder();
    try {
      for (const text of docs) {
        const fast = await parseJson(text);
        const fastBytes = await parseJson(enc.encode(text));
        delete m._yeptris_wasm_json_check;
        const slow = await parseJson(text);
        const slowBytes = await parseJson(enc.encode(text));
        m._yeptris_wasm_json_check = check;
        assert.deepEqual(fast, slow, text);
        assert.deepEqual(fastBytes, slowBytes, `bytes: ${text}`);
        assert.deepEqual(fast, JSON.parse(text), text);
      }
      for (const bad of ['{"a":', '{"a":1.2.3}', '[1,]', "01", "{} {}", '"\\ud800"']) {
        let ef;
        let es;
        try { await parseJson(bad); } catch (e) { ef = e; }
        delete m._yeptris_wasm_json_check;
        try { await parseJson(bad); } catch (e) { es = e; }
        m._yeptris_wasm_json_check = check;
        assert.equal(ef?.name, "YamlError", JSON.stringify(bad));
        assert.equal(es?.name, "YamlError", JSON.stringify(bad));
        assert.equal(ef.message, es.message, JSON.stringify(bad));
        assert.equal(ef.line, es.line, JSON.stringify(bad));
        assert.equal(ef.column, es.column, JSON.stringify(bad));
      }
      // the strict reader's depth cap stays the gate's (256)
      const deep = "[".repeat(300) + "]".repeat(300);
      await assert.rejects(() => parseJson(deep),
        (e) => e.name === "YamlError" && /not strict JSON/.test(e.message));
      // ... and a document past the arena threshold still answers
      const big = `{"pad":"${"x".repeat(20000)}","n":1}`;
      assert.deepEqual(await parseJson(big), JSON.parse(big));
    } finally {
      m._yeptris_wasm_json_check = check;
    }
  });

test("json door: parseJson/serializeJson/loadJSON answer Promises and never throw synchronously (#2013)",
  async () => {
    const I = await import("../src/index.js");
    await I.init();
    for (const [fn, arg, bad] of [
      [I.parseJson, "parseJson", "{ \"a\": "],
      [I.parseJson, "parseJson", 42],
      [I.serializeJson, "serializeJson", 1n],
      [I.loadJSON, "loadJSON", '{"a":'],
    ]) {
      let p;
      assert.doesNotThrow(() => { p = fn(bad); }, arg);
      assert.ok(p instanceof Promise, `${arg} must answer a Promise`);
      await assert.rejects(p, (e) => e instanceof Error);
    }
    const p = I.parseJson('{"k":1}');
    assert.ok(p instanceof Promise);
    assert.deepEqual(await p, { k: 1 });
    assert.deepEqual(await I.serializeJson({ k: 1 }), '{"k":1}');
    assert.deepEqual(await I.loadJSON('{"k": 1}'), '{"k":1}');
    // the cold posture (a FRESH module instance)
    const fresh = await import("../src/index.js?cold-2013");
    const cold = fresh.parseJson('{"k":1}');
    assert.ok(cold instanceof Promise);
    assert.deepEqual(await cold, { k: 1 });
  });

// ---- the CBOR face (cbor.h; RFC 8949; issue #70) -------------------------
//
// The binary face, the wasm twin of the ruby `Yeptris::CBOR` / py
// `yeptris.cbor` surfaces. The canonical vector below is the lock the
// other bindings pin: {"b":{"nested":-3},"a":[1,2.5,null,true,"x"]} ->
// a261618501f94100f6f561786162a1666e657374656422 (RFC 8949 s4.2.1:
// minimal lengths — 2.5 rides the half-precision f94100 — preferred
// floats, map keys sorted bytewise on their encoded forms).
//
// The capability probe (the binding-CI law): the face rides NEW wasm
// exports, so a dist built from an engine predating the symbol simply
// lacks them — the tests skip cleanly instead of failing, and no
// ENGINE_REF bump was needed (CBOR has shipped in released tags since
// the 0.6.6x train).

const CBOR_OK = await (async () => {
  const { wasmModule } = await import("../src/index.js");
  try {
    const m = await wasmModule();
    return typeof m._yeptris_wasm_cbor_load === "function";
  } catch {
    return false; // no buildable dist: every other test fails already
  }
})();
const CBOR_SKIP = !CBOR_OK &&
  "the loaded wasm predates the CBOR face (capability probe — rebuild with build.sh)";

const hex = (bytes) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const unhex = (s) => Uint8Array.from(s.match(/../g) ?? [], (b) => parseInt(b, 16));

const VECTOR = { b: { nested: -3 }, a: [1, 2.5, null, true, "x"] };
const VECTOR_HEX = "a261618501f94100f6f561786162a1666e657374656422";

test("cbor: the canonical vector locks (the cross-binding parity pin)", { skip: CBOR_SKIP },
  async () => {
    const { dumpCbor } = await import("../src/index.js");
    assert.equal(hex(await dumpCbor(VECTOR)), VECTOR_HEX);
  });

test("cbor: canonical=false keeps insertion order (b before a)", { skip: CBOR_SKIP },
  async () => {
    const { dumpCbor } = await import("../src/index.js");
    const out = await dumpCbor(VECTOR, { canonical: false });
    assert.equal(hex(out.slice(0, 3)), "a26162", "map(2), key \"b\" first");
    assert.notEqual(hex(out), VECTOR_HEX);
  });

test("cbor: loadCbor materializes the canonical vector", { skip: CBOR_SKIP },
  async () => {
    const { loadCbor } = await import("../src/index.js");
    assert.deepEqual(await loadCbor(unhex(VECTOR_HEX)), {
      a: [1, 2.5, null, true, "x"],
      b: { nested: -3 },
    });
  });

test("cbor: preferred floats decode exactly (2.5 rides half precision)", { skip: CBOR_SKIP },
  async () => {
    const { loadCbor, dumpCbor } = await import("../src/index.js");
    assert.equal((await loadCbor(unhex(VECTOR_HEX))).a[1], 2.5);
    // a double that survives no shorter form keeps the 8-byte encode
    assert.equal(hex(await dumpCbor(0.1)), "fb3fb999999999999a");
    assert.equal(await loadCbor(await dumpCbor(0.1)), 0.1);
  });

test("cbor: round trip is byte-stable (encode(decode(x)) == x)", { skip: CBOR_SKIP },
  async () => {
    const { loadCbor, dumpCbor } = await import("../src/index.js");
    const bytes = await dumpCbor(VECTOR);
    assert.equal(hex(await dumpCbor(await loadCbor(bytes))), hex(bytes));
  });

test("cbor: strict rejects non-text map keys; lenient materializes their text", { skip: CBOR_SKIP },
  async () => {
    const { loadCbor } = await import("../src/index.js");
    const intKey = unhex("a1016178"); // { 1: "x" }
    await assert.rejects(
      () => loadCbor(intKey, { strict: true }),
      (e) => e.name === "YamlError");
    // lenient: the int key 1 arrives as the TEXT key "1" — JS objects
    // have string keys by law (the decoder's representation ledger)
    assert.deepEqual(await loadCbor(intKey), { 1: "x" });
  });

test("cbor: structure keys reject in BOTH modes", { skip: CBOR_SKIP },
  async () => {
    const { loadCbor } = await import("../src/index.js");
    const mapKey = unhex("a1a16161016178"); // { {"a": 1}: "x" }
    await assert.rejects(() => loadCbor(mapKey), (e) => e.name === "YamlError");
    await assert.rejects(
      () => loadCbor(mapKey, { strict: true }),
      (e) => e.name === "YamlError");
  });

test("cbor: truncated input fails with the engine's byte offset", { skip: CBOR_SKIP },
  async () => {
    const { loadCbor } = await import("../src/index.js");
    const bytes = unhex(VECTOR_HEX);
    await assert.rejects(
      () => loadCbor(bytes.slice(0, bytes.length - 2)),
      (e) => e.name === "YamlError" && /byte/.test(e.message));
    // empty input is not one data item
    await assert.rejects(
      () => loadCbor(new Uint8Array(0)),
      (e) => e.name === "YamlError");
  });

test("cbor: deep nesting walks (the iterative decoder, no C-stack ride)", { skip: CBOR_SKIP },
  async () => {
    const { loadCbor, dumpCbor } = await import("../src/index.js");
    let deep = 1;
    for (let i = 0; i < 300; i++) deep = [deep];
    assert.deepEqual(await loadCbor(await dumpCbor(deep)), deep);
  });

test("cbor: absurd depth refuses (the depth cap, never a crash)", { skip: CBOR_SKIP },
  async () => {
    const { dumpCbor } = await import("../src/index.js");
    let veryDeep = 1;
    for (let i = 0; i < 1200; i++) veryDeep = [veryDeep];
    await assert.rejects(
      () => dumpCbor(veryDeep),
      (e) => e.name === "YamlError");
  });

test("cbor: sequence faces ride (RFC 8742)", { skip: CBOR_SKIP },
  async () => {
    const { loadCborAll, dumpCborAll } = await import("../src/index.js");
    const seq = await dumpCborAll([1, "x", [true, null]]);
    assert.equal(hex(seq), "01617882f5f6", "items concatenated, no framing");
    assert.deepEqual(await loadCborAll(seq), [1, "x", [true, null]]);
    // the empty sequence: zero bytes, zero items
    assert.equal((await dumpCborAll([])).length, 0);
    assert.deepEqual(await loadCborAll(new Uint8Array(0)), []);
  });

test("cbor: bytes I/O shape (views, ArrayBuffer, DataView; strings refused)", { skip: CBOR_SKIP },
  async () => {
    const { loadCborAll } = await import("../src/index.js");
    const u8 = unhex("016178");
    const ab = u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
    assert.deepEqual(await loadCborAll(u8), [1, "x"]);
    assert.deepEqual(await loadCborAll(ab), [1, "x"]);
    assert.deepEqual(await loadCborAll(new DataView(ab)), [1, "x"]);
    // CBOR carries every byte value: strings are not bytes — refused,
    // never silently UTF-8'd
    await assert.rejects(() => loadCborAll("016178"), TypeError);
  });

test("cbor: option strictness (the dump precedent)", { skip: CBOR_SKIP },
  async () => {
    const { loadCbor, dumpCbor, dumpCborAll } = await import("../src/index.js");
    await assert.rejects(() => loadCbor(unhex("01"), { nope: 1 }), TypeError);
    await assert.rejects(() => loadCbor(unhex("01"), { strict: 1 }), TypeError);
    await assert.rejects(() => dumpCbor(1, { canonical: 1 }), TypeError);
    await assert.rejects(() => dumpCbor(1, { indent: 2 }), TypeError);
    await assert.rejects(() => dumpCborAll(1), TypeError);
  });

test("cbor: the out buffer frees after every call (success and error)", { skip: CBOR_SKIP },
  async () => {
    const { loadCbor, dumpCbor, wasmModule } = await import("../src/index.js");
    const m = await wasmModule(); // THE instance every face shares
    await loadCbor(unhex("01"));
    assert.equal(m._yeptris_wasm_out(), 0, "out not freed after loadCbor");
    await dumpCbor(1);
    assert.equal(m._yeptris_wasm_out(), 0, "out not freed after dumpCbor");
    await assert.rejects(() => loadCbor(new Uint8Array(0))); // an ERROR call
    assert.equal(m._yeptris_wasm_out(), 0);
  });

test("cbor: sync twins answer like the async forms after init", { skip: CBOR_SKIP },
  async () => {
    const { init, loadCborSync, dumpCborSync, loadCborAllSync, dumpCborAllSync } =
      await import("../src/index.js");
    await init();
    const bytes = dumpCborSync(VECTOR);
    assert.equal(hex(bytes), VECTOR_HEX);
    assert.deepEqual(loadCborSync(bytes), VECTOR);
    assert.deepEqual(loadCborAllSync(dumpCborAllSync([1, "x"])), [1, "x"]);
  });

test("cbor: the module guard carries the CBOR exports", { skip: CBOR_SKIP },
  async () => {
    const { wasmModule } = await import("../src/index.js");
    const m = await wasmModule();
    for (const fn of ["_yeptris_wasm_cbor_load", "_yeptris_wasm_cbor_load_all",
                      "_yeptris_wasm_cbor_dump"]) {
      assert.equal(typeof m[fn], "function", `${fn} must be exported`);
    }
  });

test("cbor: the wasm bundle budget holds", async () => {
  // the CBOR face must not blow the bundle: the engine's cbor/*.c
  // sources were dead-stripped from every build until the doors
  // referenced them, so the delta is the codec itself plus the three
  // exported wrappers. Measured (emsdk 3.1.50, engine v0.6.60):
  // 315715 -> 341178 bytes (+8.1%). The budget line is generous on
  // purpose — a 2x growth is what this test refuses.
  const { readFileSync } = await import("node:fs");
  const size = readFileSync(new URL("../dist/yeptris.wasm", import.meta.url)).length;
  assert.ok(size < 1024 * 1024, `wasm bundle ${size} bytes exceeds the 1 MiB budget`);
});

// ---- the strict-JSON DOM door (parseJson / serializeJson; #103) --------
//
// The engine's STRICT route — yeptris_parse_json (the RFC 8259 gate AND
// the DOM door) plus the JSON writer — the wasm twin of ruby
// Yeptris::JSON.load/dump, py yeptris.json.loads/dumps and rs
// yeptris::json::parse/serialize. load()'s strict-JSON text rides V8's
// JSON.parse instead (#86); this door is the engine lane the other
// runtimes price. Values are pinned from live engine probes on v0.6.120
// (the validate pins' discipline): the strict reader's depth cap, the
// json gem's float spellings and the byte-offset -> line/column mapping
// are engine facts, not wishes.

const JSON_OK = await (async () => {
  const { wasmModule } = await import("../src/index.js");
  try {
    const m = await wasmModule();
    return typeof m._yeptris_wasm_json_load === "function" &&
      typeof m._yeptris_wasm_json_dump === "function";
  } catch {
    return false; // no buildable dist: every other test fails already
  }
})();
const JSON_SKIP = !JSON_OK &&
  "the loaded wasm predates the strict-JSON faces (capability probe — rebuild with build.sh)";

const jsonEnc = new TextEncoder();

/** The error-shape assertion every strict refusal must satisfy:
 * YamlError, a 1-based line/column on the object AND in the message. */
function isStrictError(e) {
  assert.equal(e.name, "YamlError", `wanted YamlError, got ${e.name}: ${e}`);
  assert.ok(Number.isInteger(e.line) && e.line >= 1, `line ${e.line}: ${e}`);
  assert.ok(Number.isInteger(e.column) && e.column >= 1, `column ${e.column}: ${e}`);
  assert.match(e.message, /\(line \d+, column \d+\)$/, e.message);
  return true;
}

test("json door: parseJson answers what JSON.parse answers (value parity)", { skip: JSON_SKIP },
  async () => {
    const { parseJson, load } = await import("../src/index.js");
    const texts = [
      '{"a":1,"b":[1,2,{"c":null}],"d":true,"e":false,"f":"x"}',
      '{"esc":"\\n\\t\\"\\\\/\\u00e9\\ud83d\\ude00","nul":"a\\u0000b","del":"\\u007f"}',
      "42", "-42", "0", "3.5", "1e3", "2E-2", '"x"', "true", "false", "null", "[]", "{}",
      "[[],[[]],{\"a\":[]},{\"a\":{\"b\":{}}}]",
      ' \n{"a": 1,\t"b" : [ 1 , 2 ]}\r\n', // padding everywhere, trailing whitespace
      '{"a":1,"a":2}', // duplicate keys: the LAST wins (V8's law)
      '{"__proto__":{"x":1},"1":2,"b":3}', // V8's own key order and prototype
      '{"1":1,"2":2,"3":3,"10":10,"01":1}', // integer-like keys sort first
      "12345678901234567890", "9007199254740993", "-0", "1e23",
    ];
    for (const text of texts) {
      const mine = await parseJson(text);
      const theirs = JSON.parse(text);
      assert.deepEqual(mine, theirs, text);
      // V8's own key order — integer-like keys first — when there is one
      if (theirs !== null && typeof theirs === "object") {
        assert.deepEqual(Object.keys(mine), Object.keys(theirs), `key order: ${text}`);
      }
      assert.deepEqual(await load(text), theirs, `vs load(): ${text}`);
    }
    const proto = await parseJson('{"__proto__":{"x":1}}');
    assert.equal(Object.getPrototypeOf(proto), Object.prototype);
    assert.ok(Object.prototype.hasOwnProperty.call(proto, "__proto__"));
    // -0 keeps its sign; an integer past int64 keeps its digits (the
    // INT record rides raw), so JSON.parse's own double answers
    assert.ok(Object.is(await parseJson("-0"), -0));
    assert.equal(await parseJson("1e3"), 1000);
    assert.equal(await parseJson("12345678901234567890"), JSON.parse("12345678901234567890"));
    assert.equal(await parseJson("9007199254740993"), JSON.parse("9007199254740993"));
    assert.equal(await parseJson("1e23"), 1e23); // the grisu2 spelling still re-parses
    // the one engine wire JSON.parse refuses: a NON-FINITE number. RFC
    // 8259 puts no range on a number, the strict gate admits 1e400, and
    // the door answers Infinity exactly as JSON.parse does — while the
    // STRING "inf" stays a value
    const inf = await parseJson('{"a":1e400,"b":-1e400,"c":[1e400],"d":"inf","e":"-inf"}');
    assert.equal(inf.a, Infinity);
    assert.equal(inf.b, -Infinity);
    assert.equal(inf.c[0], Infinity);
    assert.equal(inf.d, "inf");
    assert.equal(inf.e, "-inf");
    assert.equal(JSON.parse('{"a":1e400}').a, Infinity);
    // a large document: the same tree, node for node
    const big = JSON.stringify(Array.from({ length: 3000 }, (_, i) => ({
      id: i, name: `n${i}`, tags: [i, "t", null], ok: i % 2 === 0, score: i / 7 })));
    assert.deepEqual(await parseJson(big), JSON.parse(big));
  });

test("json door: the strict-rejection matrix refuses with line/column", { skip: JSON_SKIP },
  async () => {
    const { parseJson } = await import("../src/index.js");
    // every row is text the YAML door ACCEPTS (JSON is a subset of YAML,
    // and YAML is lenient: a comment, a trailing comma, single quotes,
    // unquoted keys ... all parse there) — the strict gate is what
    // refuses it here
    const bad = [
      "// a comment\n{\"a\":1}", "/* c */1", "{/* c */\"a\":1}", "{\"a\":1 /* c */}",
      "[1,2,]", "{\"a\":1,}", "[1, 2,]", // trailing commas
      "{'a':1}", "'single'", // single quotes
      "{a:1}", "{a: 1}", // unquoted keys
      "NaN", "Infinity", "-Infinity", "{\"a\":NaN}", ".nan", // non-numbers
      "01", "-01", "+1", "0x10", "0o7", ".5", "1.", "1e", "1e+", "-", "1_000", // number grammar
      "tru", "nul", "fals", "undefined", "~", "True", "NULL", // literal spellings
      "\"raw\ttab\"", "\"raw\nbreak\"", "\"\\x41\"", "\"\\u12\"", // string grammar
      "\"\\ud800\"", "[\"\\udfff\\ud800\"]", // lone surrogate escapes (an engine law: JSON.parse takes them)
      "{} {}", "{} 1", "{} # c", "{\"a\":1}}", "[1] [2]", // a second value / trailing garbage
      "---\n{}", "---\na: 1\n...\n", "a: 1", "- 1", "k: v\n", // YAML, not JSON
      "﻿{}", "﻿1", // a BOM (JSON.parse refuses it too)
      "", "   ", "\n\n", // no document at all
      "[", "{", "{\"a\"", "{\"a\":}", "[1,,2]", "[,1]", "{,}", "{\"a\":1, \"b\"}", // truncation
    ];
    for (const text of bad) {
      await assert.rejects(() => parseJson(text), isStrictError, JSON.stringify(text));
    }
    // ... and JSON.parse refuses every row but the lone-surrogate ones
    for (const text of bad) {
      if (text.includes("\\ud")) continue;
      assert.throws(() => JSON.parse(text), SyntaxError, JSON.stringify(text));
    }
    // the module answers cleanly after every refusal (no poisoned state)
    assert.deepEqual(await parseJson('{"ok":true}'), { ok: true });
  });

test("json door: the error position is the violating byte's line/column", { skip: JSON_SKIP },
  async () => {
    const { parseJson } = await import("../src/index.js");
    // the gate reports a BYTE OFFSET ("not strict JSON at byte N"); the
    // shim maps it to the 1-based line and BYTE column the YAML door
    // reports, and the message keeps the offset
    await assert.rejects(() => parseJson("{\n  \"a\": 1,\n  \"b\": [1, 2,],\n}"), (e) =>
      isStrictError(e) && e.line === 3 && e.column === 14 &&
      /not strict JSON at byte 25/.test(e.message));
    await assert.rejects(() => parseJson("{\n  \"a\": 1 // c\n}"), (e) =>
      e.line === 2 && e.column === 10 && /at byte 11/.test(e.message));
    await assert.rejects(() => parseJson("{} {}"), (e) =>
      e.line === 1 && e.column === 4 && /at byte 3/.test(e.message));
    await assert.rejects(() => parseJson("{\n\t\"a\": 1,\n}"), (e) =>
      e.line === 3 && e.column === 1 && /at byte 11/.test(e.message));
    // a multi-byte character before the violation: columns count BYTES
    const text = "{\"k\":\"é\\u00e9\"} x";
    const at = jsonEnc.encode(text).indexOf(0x78); // the trailing 'x'
    await assert.rejects(() => parseJson(text), (e) =>
      e.line === 1 && e.column === at + 1 && e.message.includes(`at byte ${at}`));
    // ill-formed UTF-8 rides the same channel ("ill-formed UTF-8 at byte N")
    await assert.rejects(() => parseJson(new Uint8Array([0x22, 0xff, 0x22])), (e) =>
      isStrictError(e) && e.line === 1 && e.column === 2 &&
      /ill-formed UTF-8 at byte 1/.test(e.message));
    await assert.rejects(
      () => parseJson(new Uint8Array([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d])),
      (e) => isStrictError(e) && e.line === 1 && e.column === 7);
    // a line break before the ill-formed run: the line count follows the bytes
    await assert.rejects(
      () => parseJson(new Uint8Array([0x5b, 0x0a, 0x20, 0x22, 0xc3, 0x28, 0x22, 0x5d])),
      (e) => isStrictError(e) && e.line === 2 && e.column === 4);
  });

test("json door: the strict reader's depth cap refuses, never overflows", { skip: JSON_SKIP },
  async () => {
    const { parseJson, load } = await import("../src/index.js");
    // scan/json.c caps nesting at 256 — below the engine's DOM cap (1000)
    // and the wasm stack; past it the door refuses with the position.
    // (load() answers the tree there through V8 — a documented law of
    // this lane, the one place the two doors' verdicts differ.)
    let v = await parseJson("[".repeat(256) + "1" + "]".repeat(256));
    let depth = 0;
    while (Array.isArray(v)) {
      depth++;
      v = v[0];
    }
    assert.equal(depth, 256);
    assert.equal(v, 1);
    for (const n of [257, 300, 1500]) {
      await assert.rejects(() => parseJson("[".repeat(n) + "1" + "]".repeat(n)),
        (e) => isStrictError(e) && /not strict JSON/.test(e.message), `depth ${n}`);
    }
    await assert.rejects(
      () => parseJson('{"a":'.repeat(300) + "1" + "}".repeat(300)), isStrictError);
    // and the module answers afterwards — the cap is a verdict, not a trap
    assert.deepEqual(await parseJson('{"ok":[1]}'), { ok: [1] });
    assert.deepEqual(await load("[".repeat(300) + "1" + "]".repeat(300)),
      JSON.parse("[".repeat(300) + "1" + "]".repeat(300)));
  });

test("json door: bytes input answers the string door (Uint8Array, Buffer, ArrayBuffer, DataView)",
  { skip: JSON_SKIP }, async () => {
    const { parseJson } = await import("../src/index.js");
    const text = '{"k":"v","a":[1,2.5,true,null],"u":"é😀"}';
    const bytes = jsonEnc.encode(text);
    const expected = await parseJson(text);
    assert.deepEqual(expected, JSON.parse(text));
    assert.deepEqual(await parseJson(bytes), expected);
    assert.deepEqual(await parseJson(Buffer.from(text)), expected); // a Buffer IS a Uint8Array
    const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    assert.deepEqual(await parseJson(ab), expected);
    assert.deepEqual(await parseJson(new DataView(ab)), expected);
    // an offset subarray view: only ITS bytes cross
    const padded = new Uint8Array(bytes.length + 4);
    padded.set(bytes, 2);
    assert.deepEqual(await parseJson(padded.subarray(2, 2 + bytes.length)), expected);
    // raw bytes cross without a TextEncoder pass ("€" = e2 82 ac)
    assert.deepEqual(await parseJson(new Uint8Array([0x22, 0xe2, 0x82, 0xac, 0x22])), "€");
    // a non-bytes, non-string input is refused with the candidates named
    await assert.rejects(() => parseJson(42), TypeError);
    await assert.rejects(() => parseJson(null), TypeError);
    await assert.rejects(() => parseJson({}), TypeError);
    await assert.rejects(() => parseJson([1, 2]), TypeError);
    await assert.rejects(() => parseJson(new Uint8Array(0)), isStrictError); // no document
  });

test("json door: serializeJson is byte-equal to JSON.stringify where V8's spellings apply",
  { skip: JSON_SKIP }, async () => {
    const { serializeJson } = await import("../src/index.js");
    const values = [
      { a: 1, b: "x", c: [1, 2.5, -3, true, false, null], d: { e: "" }, f: [], g: "é😀",
        h: "a/b\"\\\n\t" },
      [], {}, [1, [2, [3]]], "plain", "", 0, -0, 7, 2.5, 0.1 + 0.2, 1e21, 1e15, true, false, null,
      { "1": 1, b: 2, a: 3 }, // insertion order kept — no sorting
      JSON.parse('{"__proto__":{"x":1}}'),
      { nested: { deep: { deeper: [{ x: [1, { y: null }] }] } } },
    ];
    for (const v of values) {
      assert.equal(await serializeJson(v), JSON.stringify(v), JSON.stringify(v));
    }
    // V8's own wire laws ride along: -0 is "0", a string VALUE is a JSON
    // string (dump()'s "text is JSON" law does not ride this door)
    assert.equal(await serializeJson(-0), "0");
    assert.equal(await serializeJson('{"a":1}'), '"{\\"a\\":1}"');
    assert.equal(await serializeJson("42"), '"42"');
  });

test("json door: floats spell the json gem's shape (json.h's ONE printer) and round-trip",
  { skip: JSON_SKIP }, async () => {
    const { serializeJson, parseJson } = await import("../src/index.js");
    // not V8's spellings: plain notation spans [1e-9, 1e15) and grisu2
    // digits are not always shortest (1e23). An integral double never
    // reaches the FLOAT arm — JSON.stringify draws it as an INT token
    // and the INT record keeps its digits.
    const pins = [
      [1e-7, "0.0000001"], [1e-9, "0.000000001"], [2.5e-8, "0.000000025"],
      [1e-10, "1e-10"], [5e-324, "5e-324"], [1e21, "1e+21"], [1e308, "1e+308"],
      [1e23, "9.999999999999999e+22"], [0.1 + 0.2, "0.30000000000000004"],
      [1.5, "1.5"], [123456.789, "123456.789"], [1e15, "1000000000000000"],
      [-1.5e-7, "-0.00000015"], [1 / 3, "0.3333333333333333"],
    ];
    for (const [v, want] of pins) {
      assert.equal(await serializeJson({ v }), `{"v":${want}}`, String(v));
      // the digits round-trip exactly — the contract of a serializer
      assert.equal(await parseJson(await serializeJson(v)), v, `round trip ${v}`);
    }
    assert.equal(await serializeJson(await parseJson("1e3")), "1000"); // 1e3 IS 1000
    // where V8's spelling differs, the engine answers the other
    // runtimes' bytes: the json gem's, byte for byte
    assert.notEqual(await serializeJson(1e-7), JSON.stringify(1e-7));
    assert.equal(await serializeJson(1e-7), "0.0000001"); // JSON.generate's own
    for (const v of [1e-7, 1e23, 5e-324, 0.1 + 0.2, 1 / 3, 1e308, 2.5e-8]) {
      const text = await serializeJson({ v });
      assert.equal((await parseJson(text)).v, v, text);
    }
  });

test("json door: pretty answers JSON.pretty_generate's shape = JSON.stringify(v, null, indent)",
  { skip: JSON_SKIP }, async () => {
    const { serializeJson } = await import("../src/index.js");
    const v = { a: 1, b: [1, { c: "x", d: [] }], e: {}, f: "multi\nline", g: 2.5, h: null,
      i: [{}, []], j: [[[[1]]]] };
    assert.equal(await serializeJson(v, { pretty: true }), JSON.stringify(v, null, 2));
    assert.equal(await serializeJson(v, { pretty: true, indent: 4 }), JSON.stringify(v, null, 4));
    assert.equal(await serializeJson(v, { pretty: true, indent: "\t" }), JSON.stringify(v, null, "\t"));
    // JSON.stringify's two quirks this door does NOT copy: an empty (or
    // numeric-zero) gap means COMPACT there, where pretty + "" keeps
    // the line breaks and writes no indentation (JSON.pretty_generate's
    // indent: ""); and its gap is capped at 10 code units, where the
    // engine writes the unit verbatim at every depth
    const unindented = JSON.stringify(v, null, 2).replace(/^(?:  )+/gm, "");
    assert.equal(await serializeJson(v, { pretty: true, indent: "" }), unindented);
    assert.equal(await serializeJson(v, { pretty: true, indent: 0 }), unindented);
    assert.equal(JSON.stringify(v, null, 12), JSON.stringify(v, null, 10)); // the cap
    assert.equal(await serializeJson(v, { pretty: true, indent: 12 }),
      JSON.stringify(v, null, 2).replace(/^(?:  )+/gm, (m) => " ".repeat(12 * (m.length / 2))));
    assert.equal(await serializeJson(v, { pretty: false }), JSON.stringify(v)); // the default
    await assert.rejects(() => serializeJson(v, { pretty: false, indent: 2 }), /indent needs pretty/);
    // scalar roots ride bare; empty collections stay inline; no trailing newline
    assert.equal(await serializeJson("x", { pretty: true }), '"x"');
    assert.equal(await serializeJson(3, { pretty: true }), "3");
    assert.equal(await serializeJson([], { pretty: true }), "[]");
    assert.equal(await serializeJson({}, { pretty: true }), "{}");
    // a float keeps the engine's spelling in pretty too
    assert.equal(await serializeJson({ a: 1e-7 }, { pretty: true }), '{\n  "a": 0.0000001\n}');
  });

test("json door: the options door is strict; V8 draws the wire", { skip: JSON_SKIP },
  async () => {
    const { serializeJson } = await import("../src/index.js");
    await assert.rejects(() => serializeJson({}, { flow: true }), TypeError);
    await assert.rejects(() => serializeJson({}, { canonical: true }), TypeError);
    await assert.rejects(() => serializeJson({}, { indent: 2 }), /indent needs pretty: true/);
    await assert.rejects(() => serializeJson({}, { indent: "  " }), /indent needs pretty/);
    await assert.rejects(() => serializeJson({}, { pretty: 1 }), TypeError);
    await assert.rejects(() => serializeJson({}, { pretty: true, indent: -1 }), TypeError);
    await assert.rejects(() => serializeJson({}, { pretty: true, indent: 2.5 }), TypeError);
    await assert.rejects(() => serializeJson({}, { pretty: true, indent: null }), TypeError);
    await assert.rejects(() => serializeJson({}, { pretty: true, indent: {} }), TypeError);
    await assert.rejects(() => serializeJson({}, "pretty"), TypeError);
    // null / undefined options are the defaults
    assert.equal(await serializeJson({ a: 1 }, null), '{"a":1}');
    assert.equal(await serializeJson({ a: 1 }, undefined), '{"a":1}');
    // V8's wire: toJSON, undefined, functions and symbols drop out
    assert.equal(await serializeJson({ u: undefined, f: () => 1, s: Symbol("s") }), "{}");
    assert.equal(await serializeJson([undefined, () => 1, Symbol("s")]), "[null,null,null]");
    assert.equal(await serializeJson({ n: NaN, i: Infinity, ni: -Infinity }),
      '{"n":null,"i":null,"ni":null}');
    assert.equal(await serializeJson({ d: new Date(0) }), '{"d":"1970-01-01T00:00:00.000Z"}');
    assert.equal(await serializeJson({ v: 1, toJSON() { return { w: 2 }; } }), '{"w":2}');
    assert.equal(await serializeJson(new Number(3)), "3"); // boxed primitives stringify
    // ... and V8's refusals stay V8's (TypeError, not YamlError)
    await assert.rejects(() => serializeJson(undefined), TypeError);
    await assert.rejects(() => serializeJson(() => 1), TypeError);
    await assert.rejects(() => serializeJson(Symbol("s")), TypeError);
    await assert.rejects(() => serializeJson(1n), TypeError);
    await assert.rejects(() => serializeJson({ a: 1n }), TypeError);
    const cyc = {};
    cyc.self = cyc;
    await assert.rejects(() => serializeJson(cyc), TypeError);
    // the one JSON.stringify output the strict gate refuses: a lone
    // surrogate (malformed JS text has no UTF-8 spelling — the YAML
    // door would encode U+FFFD, this door refuses loudly)
    await assert.rejects(() => serializeJson("a\ud800b"), isStrictError);
    await assert.rejects(() => serializeJson(["\udfff"]), isStrictError);
    // a well-formed pair rides
    assert.equal(await serializeJson("😀"), JSON.stringify("😀"));
  });

test("json door: round trip — parseJson(serializeJson(v)) is JSON.parse(JSON.stringify(v))",
  { skip: JSON_SKIP }, async () => {
    const { parseJson, serializeJson } = await import("../src/index.js");
    const corpus = [
      { a: 1, b: "x", c: [1, 2.5, true, null], d: { e: { f: [] } } },
      [1, [2, [3, [4]]]], { k: { k: { k: "v" } } }, "just a string", 42, 3.5, true, null,
      { unicode: "é😀中文", escapes: "\"\\/\b\f\n\r\t", empty: "", nil: null },
      Array.from({ length: 500 }, (_, i) => ({ id: i, even: i % 2 === 0, tags: ["a", "b"] })),
      JSON.parse('{"a":1,"a":2}'),
    ];
    for (const v of corpus) {
      const theirs = JSON.parse(JSON.stringify(v));
      assert.deepEqual(await parseJson(await serializeJson(v)), theirs, JSON.stringify(v));
      assert.deepEqual(await parseJson(await serializeJson(v, { pretty: true })), theirs);
    }
    // the YAML door's value is the same value
    const { load, dump } = await import("../src/index.js");
    const text = '{"name":"yeptris","langs":["c","rust"],"n":42}';
    assert.deepEqual(await parseJson(text), await load(text));
    assert.deepEqual(await parseJson(text), await load(await dump(JSON.parse(text))));
  });

test("json door: the Sync twins answer like the async forms after init", { skip: JSON_SKIP },
  async () => {
    const I = await import("../src/index.js");
    await I.init();
    assert.deepEqual(I.parseJsonSync('{"k":"v"}'), await I.parseJson('{"k":"v"}'));
    assert.deepEqual(I.parseJsonSync(new Uint8Array(Buffer.from("[1,2]"))), [1, 2]);
    assert.equal(I.serializeJsonSync({ k: "v" }), await I.serializeJson({ k: "v" }));
    assert.equal(I.serializeJsonSync({ k: [1] }, { pretty: true }),
      await I.serializeJson({ k: [1] }, { pretty: true }));
    assert.throws(() => I.parseJsonSync("[1,]"), (e) => isStrictError(e));
    assert.throws(() => I.serializeJsonSync({}, { flow: true }), TypeError);
    // a FRESH module instance refuses the Sync posture by name
    const fresh = await import("../src/index.js?json-uninitialized");
    assert.throws(() => fresh.parseJsonSync("{}"), /await init\(\) first/);
    assert.throws(() => fresh.serializeJsonSync({}), /await init\(\) first/);
  });

test("json door: the out buffer frees after every call (success and error)", { skip: JSON_SKIP },
  async () => {
    const { parseJson, serializeJson, wasmModule } = await import("../src/index.js");
    const m = await wasmModule(); // THE instance every face shares
    await parseJson('{"a":[1,2,3]}');
    assert.equal(m._yeptris_wasm_out(), 0, "out not freed after parseJson");
    await parseJson('{"a":1e400}');
    assert.equal(m._yeptris_wasm_out(), 0, "out not freed after the Infinity repair");
    await serializeJson({ a: [1, 2, 3] });
    assert.equal(m._yeptris_wasm_out(), 0, "out not freed after serializeJson");
    await serializeJson({ a: 1 }, { pretty: true, indent: "\t" });
    assert.equal(m._yeptris_wasm_out(), 0, "out not freed after a pretty serializeJson");
    await assert.rejects(() => parseJson("[1,]")); // an ERROR call
    assert.equal(m._yeptris_wasm_out(), 0);
    await assert.rejects(() => serializeJson("\ud800")); // an ERROR call
    assert.equal(m._yeptris_wasm_out(), 0);
    await assert.rejects(() => serializeJson(1n)); // V8's refusal: before any crossing
    assert.equal(m._yeptris_wasm_out(), 0);
  });

test("json door: the module guard carries the exports; a stale dist is refused by name",
  { skip: JSON_SKIP }, async () => {
    const { parseJson, serializeJson, parseJsonSync, wasmModule } = await import("../src/index.js");
    const m = await wasmModule();
    for (const fn of ["_yeptris_wasm_json_load", "_yeptris_wasm_json_dump"]) {
      assert.equal(typeof m[fn], "function", `${fn} must be exported`);
    }
    // the pre-door shim: the exports simply aren't there. Hide them and
    // pin the probe: the door refuses loudly instead of pretending.
    const realLoad = m._yeptris_wasm_json_load;
    m._yeptris_wasm_json_load = undefined;
    try {
      await assert.rejects(() => parseJson("{}"), /strict-JSON faces \(stale artifact\)/);
      await assert.rejects(() => serializeJson({}), /strict-JSON faces/);
      assert.throws(() => parseJsonSync("{}"), /stale artifact/);
    } finally {
      m._yeptris_wasm_json_load = realLoad;
    }
    // the export is back: the door answers again
    assert.deepEqual(await parseJson('{"back":true}'), { back: true });
  });

test("json door: the single-pass generation memo answers the stringified wire (yeptris-ts#115)",
  { skip: JSON_SKIP }, async () => {
    const { parseJson, serializeJson, init, wasmModule } = await import("../src/index.js");
    await init();
    const m = await wasmModule();
    assert.equal(typeof m._yeptris_wasm_json_gate, "function",
      "the dist must carry the JSON gate (rebuild with build.sh)");
    assert.equal(typeof m._yeptris_wasm_json_gate_info, "function");
    assert.equal(typeof m._yeptris_wasm_json_scan_facts, "function");
    assert.equal(m._yeptris_wasm_simd_enabled(), 1,
      "the wasm build must carry the SIMD128 kernel table");
    // the self-rendering class — compact ASCII integers, clean strings,
    // literals: parseJson then serializeJson answers the very text (the
    // engine's compact writer reproduces it byte for byte)
    const selfDocs = [
      '{"a":1,"b":[1,2,{"c":null}],"d":true,"e":"x"}',
      '{"config":{"n":5432,"on":true,"off":false,"nil":null,"s":"a.b c/e"}}',
      '{"users":[{"id":1,"name":"User 1","ok":false},{"id":2,"name":"User 2"}]}',
      '{"big":12345678901234567000,"neg":-42,"z":0}',
      '{"1":1,"b":2,"a":3}', "[]", "{}", '"plain"', "42", "-7", "true", "false", "null",
      '{"deep":{"a":[[[[{"b":1}]]]]}}',
    ];
    for (const doc of selfDocs) {
      const v = await parseJson(doc);
      assert.equal(await serializeJson(v), doc, doc);
      assert.equal(await serializeJson(v), JSON.stringify(v), doc);
      assert.equal(await serializeJson(v), await serializeJson(v, { pretty: false }), doc);
    }
    // float / escape / whitespace / duplicate-key / non-ASCII texts: the
    // engine writer decides — the memo must NOT answer the caller's text
    assert.equal(await serializeJson(await parseJson('{"v":1e-7}')), '{"v":0.0000001}');
    assert.equal(await serializeJson(await parseJson('{"v":1.0}')), '{"v":1}');
    assert.equal(await serializeJson(await parseJson('{"s":"a\\nb"}')), '{"s":"a\\nb"}');
    assert.equal(await serializeJson(await parseJson('  {"a": 1}  ')), '{"a":1}');
    assert.equal(await serializeJson(await parseJson('{"a":1,"a":2}')), '{"a":2}');
    assert.equal(await serializeJson(await parseJson('{"2":1,"1":2}')), '{"1":2,"2":1}');
    assert.equal(await serializeJson(await parseJson('{"u":"\\u00e9\\ud83d\\ude00"}')),
      '{"u":"é😀"}');
    assert.equal(await serializeJson(await parseJson('{"u":"é😀"}')), '{"u":"é😀"}');
    assert.equal(await serializeJson(await parseJson('{"t":true,"f":false}')),
      JSON.stringify({ t: true, f: false }));
    // a mutated value or a different value takes the engine path
    const mutated = await parseJson('{"a":1}');
    mutated.a = 2;
    assert.equal(await serializeJson(mutated), '{"a":2}');
    const fresh = await parseJson('{"a":1}');
    assert.deepEqual(fresh, { a: 1 });
    assert.equal(await serializeJson({ a: 1 }), '{"a":1}');
    // JSON.parse still materializes a fresh value on every call — the
    // identity memo remembers only the verdict, never the value
    const same = '{"k":[1,2,3],"n":1}';
    const p1 = await parseJson(same);
    const p2 = await parseJson(same);
    assert.notEqual(p1, p2);
    assert.deepEqual(p1, p2);
    p1.k.push(4);
    assert.deepEqual(p2.k, [1, 2, 3]);
    // pretty never rides the memo
    assert.equal(await serializeJson({ a: 1 }, { pretty: true }), '{\n  "a": 1\n}');
    // the bytes door answers the same value and memo
    const enc = new TextEncoder();
    assert.deepEqual(await parseJson(enc.encode('{"a":1}')), { a: 1 });
    assert.equal(await serializeJson({ a: 1 }), '{"a":1}');
    // the large-document tier (SIMD facts scan) answers the same as the
    // JS small tier: one self-rendering and one float document
    const bigSelf = '{"rows":[' + Array.from({ length: 200 }, (_, i) => `{"id":${i},"ok":true}`).join(",") + "]}";
    assert.equal(await serializeJson(await parseJson(bigSelf)), bigSelf);
    const bigFloat = '{"rows":[' + Array.from({ length: 200 }, (_, i) => `{"v":1e-7,"i":${i}}`).join(",") + "]}";
    const bf = await parseJson(bigFloat);
    const want = "{" + '"rows":[' + Array.from({ length: 200 }, (_, i) => `{"v":0.0000001,"i":${i}}`).join(",") + "]}";
    assert.equal(await serializeJson(bf), want);
  });

test("json door: the gate keeps the engine's verdicts and error channel (yeptris-ts#115)",
  { skip: JSON_SKIP }, async () => {
    const { parseJson, wasmModule } = await import("../src/index.js");
    const m = await wasmModule();
    const docs = [
      '{"a":1,"b":[1,2,{"c":null}],"d":true,"e":"x"}',
      '{"esc":"\\n\\t\\"\\\\/\\u00e9\\ud83d\\ude00","nul":"a\\u0000b"}',
      '{"a":1,"a":2}', '{"__proto__":{"x":1}}', '{"2":1,"1":2}',
      "1e400", "-1e400", "12345678901234567890", "-0", "1e23", "42", '"x"', "null", "[]", "{}",
      ' \n{"a": 1,\t"b" : [ 1 , 2 ]}\r\n',
      "[".repeat(256) + "1" + "]".repeat(256),
    ];
    const bad = [
      '{"a":', '{"a":1.2.3}', '[1,]', "01", "{} {}", '"\\ud800"', '["\\udfff\\ud800"]',
      "NaN", "{a:1}", "// c\n{}", "\ufeff{}", "", "   ",
      "[" + "\t" + "[".repeat(255) + "1" + "]".repeat(256),
      "[" + '"é",' + "[".repeat(255) + "1" + "]".repeat(255) + "]",
      "[".repeat(257) + "1" + "]".repeat(257),
    ];
    const enc = new TextEncoder();
    const gate = m._yeptris_wasm_json_gate;
    try {
      for (const text of docs) {
        const fast = await parseJson(text);
        const bytes = await parseJson(enc.encode(text));
        assert.deepEqual(fast, bytes, text);
        assert.deepEqual(fast, JSON.parse(text), text);
        delete m._yeptris_wasm_json_gate; // force the gate-free json_check door
        const slow = await parseJson(text);
        m._yeptris_wasm_json_gate = gate;
        assert.deepEqual(fast, slow, text);
      }
      for (const text of bad) {
        let ef;
        let eg;
        try { await parseJson(text); } catch (e) { ef = e; }
        delete m._yeptris_wasm_json_gate;
        try { await parseJson(text); } catch (e) { eg = e; }
        m._yeptris_wasm_json_gate = gate;
        assert.equal(ef?.name, "YamlError", JSON.stringify(text));
        assert.equal(ef.message, eg?.message, JSON.stringify(text));
        assert.equal(ef.line, eg?.line, JSON.stringify(text));
        assert.equal(ef.column, eg?.column, JSON.stringify(text));
      }
    } finally {
      m._yeptris_wasm_json_gate = gate;
    }
    // the facts scan export answers the three facts the memo consumes
    const ptr = m._malloc(4096);
    try {
      const put = (s) => { const b = enc.encode(s); m.HEAPU8.set(b, ptr); return b.length; };
      const facts = (s) => m._yeptris_wasm_json_scan_facts(ptr, put(s));
      assert.equal(facts('{"a":1,"t":true,"f":false}'), 1);
      assert.equal(facts('{"a":1e3}'), 0);
      assert.equal(facts('{"a":1.5}'), 0);
      assert.equal(facts('{"u":"é"}'), 1); // raw UTF-8 strings copy clean
      assert.equal(facts('{"u":"\\u00e9"}'), 4); // an escape: the gate decides
      assert.equal(facts('{"s":"a\\nb"}'), 4);
      assert.equal(facts("[".repeat(256) + "]".repeat(256)), 2);
      assert.equal(facts("[".repeat(257) + "]".repeat(257)), 2);
    } finally {
      m._yeptris_wasm_free(ptr);
    }
  });

test("out: deleting the out info block falls back to the per-word doors (#2013)",
  async () => {
    const { load, dump, loadJSON, parseJson, serializeJson, wasmModule } =
      await import("../src/index.js");
    const m = await wasmModule();
    const info = m._yeptris_wasm_out_info;
    assert.equal(typeof info, "function");
    const before = [
      await dump({ a: [1, 2] }),
      await load("a: [1, 2]\n"),
      await loadJSON('{"a": 1}'),
      await parseJson('{"a": 1}'),
      await serializeJson({ a: [1, 2] }),
    ];
    delete m._yeptris_wasm_out_info;
    const after = [
      await dump({ a: [1, 2] }),
      await load("a: [1, 2]\n"),
      await loadJSON('{"a": 1}'),
      await parseJson('{"a": 1}'),
      await serializeJson({ a: [1, 2] }),
    ];
    m._yeptris_wasm_out_info = info;
    assert.deepEqual(after, before);
    // the restored block answers again
    assert.deepEqual(await parseJson('{"back":true}'), { back: true });
  });

test("json door: the wasm bundle budget holds", async () => {
  // the door adds two wrappers over exports the bundle already carried
  // (yeptris_parse_json rode loadJSON's compaction gate; the JSON
  // writer rode load()). Measured (homebrew emcc 6.0.4, engine v0.6.120):
  // 397460 -> 400397 bytes (+0.7%). The 1 MiB line is the shared budget.
  const { readFileSync } = await import("node:fs");
  const size = readFileSync(new URL("../dist/yeptris.wasm", import.meta.url)).length;
  assert.ok(size < 1024 * 1024, `wasm bundle ${size} bytes exceeds the 1 MiB budget`);
});

// ---- the TOML 1.0 face (toml.h; yeptris-ts#106) -------------------------
//
// The engine's TOML 1.0.0 reader/writer (leptris/yeptris#1950 parse,
// #1997 emit), the wasm twin of ruby `Yeptris::TOML`. The value vectors
// are the ruby face's (live engine probes on v0.6.12x). The face is
// capability-probed so a wasm build predating the exports skips
// cleanly (the CBOR precedent).

const TOML_OK = await (async () => {
  const { wasmModule } = await import("../src/index.js");
  try {
    const m = await wasmModule();
    return typeof m._yeptris_wasm_toml_parse === "function" &&
      typeof m._yeptris_wasm_toml_emit === "function";
  } catch {
    return false; // no buildable dist: every other test fails already
  }
})();
const TOML_SKIP = !TOML_OK &&
  "the loaded wasm predates the TOML face (capability probe — rebuild with build.sh)";

/** The TOML refusal shape: a YamlError carrying the engine's 1-based
 * line/column on the object, ONE "(line L, column C)" suffix in the
 * message — the engine's own " at line L, column C" suffix is dropped,
 * never doubled. */
function isTomlError(e) {
  assert.equal(e.name, "YamlError", `wanted YamlError, got ${e.name}: ${e}`);
  assert.ok(Number.isInteger(e.line) && e.line >= 1, `line ${e.line}: ${e}`);
  assert.ok(Number.isInteger(e.column) && e.column >= 1, `column ${e.column}: ${e}`);
  assert.match(e.message, /\(line \d+, column \d+\)$/, e.message);
  assert.ok(!/ at line \d+, column \d+ \(line/.test(e.message),
    `the engine's own position suffix is dropped: ${e.message}`);
  return true;
}

test("toml: loads the value kinds into JavaScript values", { skip: TOML_SKIP },
  async () => {
    const { parseToml } = await import("../src/index.js");
    const src = [
      'title = "yeptris"',
      "count = 42",
      "ratio = 1.5",
      "enabled = true",
      "disabled = false",
      "literal = 'C:\\Users\\raw'",
      'escaped = "tab\\there \\"quoted\\""',
    ].join("\n") + "\n";
    assert.deepEqual(await parseToml(src), {
      title: "yeptris",
      count: 42,
      ratio: 1.5,
      enabled: true,
      disabled: false,
      literal: "C:\\Users\\raw",
      escaped: 'tab\there "quoted"',
    });
  });

test("toml: normalizes integers and floats (bases, underscores, non-finite words)",
  { skip: TOML_SKIP }, async () => {
    const { parseToml } = await import("../src/index.js");
    const v = await parseToml([
      "hex = 0xDEADBEEF",
      "oct = 0o755",
      "bin = 0b1010",
      "underscores = 1_000_000",
      "neg = -17",
      "float = 6.626e-34",
      "inf = inf",
      "ninf = -inf",
      "nan = nan",
    ].join("\n") + "\n");
    assert.equal(v.hex, 0xdeadbeef);
    assert.equal(v.oct, 0o755);
    assert.equal(v.bin, 0b1010);
    assert.equal(v.underscores, 1000000);
    assert.equal(v.neg, -17);
    assert.equal(v.float, 6.626e-34);
    // JSON has no non-finite number: the engine's words ride as strings
    // (the JSON face's convention — load() spells YAML's .inf as ".inf")
    assert.equal(v.inf, "Infinity");
    assert.equal(v.ninf, "-Infinity");
    assert.equal(v.nan, "NaN");
  });

test("toml: decodes multiline strings (fence newline trimmed)", { skip: TOML_SKIP },
  async () => {
    const { parseToml } = await import("../src/index.js");
    assert.deepEqual(
      await parseToml('a = """\nline1\nline2"""\nb = \'\'\'\nline1\nline2\'\'\'\n'),
      { a: "line1\nline2", b: "line1\nline2" });
  });

test("toml: loads tables, dotted keys, arrays, inline tables and arrays of tables",
  { skip: TOML_SKIP }, async () => {
    const { parseToml } = await import("../src/index.js");
    const src = [
      "[server]",
      'host = "localhost"',
      "ports = [8080, 8443]",
      "[server.tls]",
      "enabled = true",
      'inline = { a = 1, b = "two" }',
      'dotted.key = "v"',
      "[[users]]",
      'name = "alice"',
      "[[users]]",
      'name = "bob"',
    ].join("\n") + "\n";
    assert.deepEqual(await parseToml(src), {
      server: {
        host: "localhost",
        ports: [8080, 8443],
        tls: { enabled: true, inline: { a: 1, b: "two" }, dotted: { key: "v" } },
      },
      users: [{ name: "alice" }, { name: "bob" }],
    });
  });

test("toml: keeps the four date/time kinds as their verbatim source strings",
  { skip: TOML_SKIP }, async () => {
    const { parseToml } = await import("../src/index.js");
    const v = await parseToml([
      "ld = 1979-05-27",
      "lt = 07:32:00",
      "ldt = 1979-05-27T07:32:00",
      "odt = 1979-05-27T07:32:00Z",
    ].join("\n") + "\n");
    assert.deepEqual(v, {
      ld: "1979-05-27",
      lt: "07:32:00",
      ldt: "1979-05-27T07:32:00",
      odt: "1979-05-27T07:32:00Z",
    });
  });

test("toml: keeps a quoted << key literal (no YAML merge semantics)",
  { skip: TOML_SKIP }, async () => {
    const { parseToml } = await import("../src/index.js");
    assert.deepEqual(await parseToml('"<<" = { x = 1 }\n'), { "<<": { x: 1 } });
  });

test("toml: loads an empty document as an empty object", { skip: TOML_SKIP },
  async () => {
    const { parseToml } = await import("../src/index.js");
    assert.deepEqual(await parseToml(""), {});
    assert.deepEqual(await parseToml("# just a comment\n"), {});
  });

test("toml: bytes input answers the string door; other inputs refuse with TypeError",
  { skip: TOML_SKIP }, async () => {
    const { parseToml } = await import("../src/index.js");
    const enc = new TextEncoder();
    assert.deepEqual(await parseToml(enc.encode("a = 1\n")), { a: 1 });
    assert.deepEqual(await parseToml(Buffer.from("a = 1\n")), { a: 1 });
    assert.deepEqual(await parseToml(enc.encode("a = 1\n").buffer), { a: 1 });
    await assert.rejects(() => parseToml(42), TypeError);
    await assert.rejects(() => parseToml({ a: 1 }), TypeError);
    // the encoding failure carries the engine's line:column
    const bad = new Uint8Array([...enc.encode('a = "'), 0xff, ...enc.encode('"\n')]);
    await assert.rejects(() => parseToml(bad), (e) => {
      isTomlError(e);
      assert.equal(e.line, 1);
      assert.equal(e.column, 6);
      return true;
    });
  });

test("toml: malformed input throws YamlError with the engine's line:column",
  { skip: TOML_SKIP }, async () => {
    const { parseToml } = await import("../src/index.js");
    await assert.rejects(() => parseToml("a = 1\nb = +01\n"), (e) => {
      isTomlError(e);
      assert.match(e.message, /invalid integer/);
      assert.equal(e.line, 2);
      assert.equal(e.column, 5);
      return true;
    });
    const cases = {
      "a = [1, 2\n": ["unterminated array", 2, 1],
      "not toml": ["expected '=' after key", 1, 5],
      "[a]\n[a]\n": ["table already defined", 2, 4],
      "a = 1\na = 2\n": ["duplicate key", 2, 5],
      "a = 1979-02-29\n": ["invalid date day", 1, 5],
      "a.b = 1\n[a]\n": ["table already defined", 2, 4],
    };
    for (const [src, [detail, line, col]] of Object.entries(cases)) {
      await assert.rejects(() => parseToml(src), (e) => {
        isTomlError(e);
        assert.ok(e.message.includes(detail), `${JSON.stringify(src)}: ${e.message}`);
        assert.equal(e.line, line, JSON.stringify(src));
        assert.equal(e.column, col, JSON.stringify(src));
        return true;
      });
    }
  });

test("toml: stringifyToml emits TOML 1.0.0 and parseToml round-trips", { skip: TOML_SKIP },
  async () => {
    const { parseToml, stringifyToml } = await import("../src/index.js");
    // an empty table is the empty document
    assert.equal(await stringifyToml({}), "");
    assert.deepEqual(await parseToml(await stringifyToml({})), {});
    const doc = {
      title: "yeptris",
      count: 42,
      ratio: 1.5,
      ok: true,
      note: "tab\there",
      plain: "C:\\Users\\raw",
      list: [1, 2, "three"],
      server: { host: "localhost", ports: [8080, 8443], tls: { enabled: true } },
      users: [{ name: "alice", admin: true }, { name: "bob", admin: false }],
    };
    const text = await stringifyToml(doc);
    assert.match(text, /^title = "yeptris"\n/);
    assert.match(text, /count = 42\n/);
    assert.match(text, /ratio = 1\.5\n/);
    assert.match(text, /ok = true\n/);
    assert.ok(text.includes("[server]\n"), text);
    assert.ok(text.includes("[server.tls]\n"), text);
    assert.ok(text.includes("[[users]]\n"), text);
    assert.ok(!text.includes("list = [1, 2, three]"), "strings in arrays quote");
    assert.ok(text.includes('list = [1, 2, "three"]'), text);
    assert.deepEqual(await parseToml(text), doc);
    // TOML parse normalizes, emit writes the normalized form: the round
    // trip is byte-stable
    assert.equal(await stringifyToml(await parseToml(text)), text);
  });

test("toml: stringifyToml refuses non-tables, null and undefined", { skip: TOML_SKIP },
  async () => {
    const { stringifyToml } = await import("../src/index.js");
    for (const bad of [[1, 2], "x", 42, true]) {
      await assert.rejects(() => stringifyToml(bad), (e) => {
        assert.equal(e.name, "YamlError");
        assert.match(e.message, /root must be a table/);
        return true;
      });
    }
    await assert.rejects(() => stringifyToml({ a: null }), (e) => e.name === "YamlError");
    await assert.rejects(() => stringifyToml({ a: [1, null] }), (e) => e.name === "YamlError");
    await assert.rejects(() => stringifyToml(undefined), TypeError);
    await assert.rejects(() => stringifyToml(() => 1), TypeError);
  });

test("toml: the Sync twins, the capability probe and the out buffer", { skip: TOML_SKIP },
  async () => {
    const I = await import("../src/index.js");
    await I.init();
    assert.deepEqual(I.parseTomlSync("a = 1\n"), { a: 1 });
    assert.deepEqual(I.parseTomlSync(new TextEncoder().encode("a = 1\n")), { a: 1 });
    assert.equal(I.stringifyTomlSync({ a: 1 }), "a = 1\n");
    assert.throws(() => I.parseTomlSync("a = 1\nb = +01\n"), isTomlError);
    assert.throws(() => I.stringifyTomlSync({ a: null }), (e) => e.name === "YamlError");
    const m = await I.wasmModule();
    await I.parseToml("a = 1\n");
    assert.equal(m._yeptris_wasm_out(), 0, "out not freed after parseToml");
    await assert.rejects(() => I.parseToml("a = +01\n"));
    assert.equal(m._yeptris_wasm_out(), 0, "out not freed after a failed parseToml");
    await I.stringifyToml({ a: [1, 2] });
    assert.equal(m._yeptris_wasm_out(), 0, "out not freed after stringifyToml");
    await assert.rejects(() => I.stringifyToml({ a: null }));
    assert.equal(m._yeptris_wasm_out(), 0, "out not freed after a failed stringifyToml");
    // a stale dist (no TOML export) is refused by name
    const realParse = m._yeptris_wasm_toml_parse;
    const realEmit = m._yeptris_wasm_toml_emit;
    m._yeptris_wasm_toml_parse = undefined;
    try {
      await assert.rejects(() => I.parseToml("a = 1\n"), /TOML face \(stale artifact\)/);
      assert.throws(() => I.parseTomlSync("a = 1\n"), /TOML face \(stale artifact\)/);
    } finally {
      m._yeptris_wasm_toml_parse = realParse;
    }
    m._yeptris_wasm_toml_emit = undefined;
    try {
      await assert.rejects(() => I.stringifyToml({ a: 1 }), /TOML face \(stale artifact\)/);
    } finally {
      m._yeptris_wasm_toml_emit = realEmit;
    }
    assert.deepEqual(await I.parseToml("a = 1\n"), { a: 1 });
    // a FRESH module instance refuses the Sync posture by name
    const fresh = await import("../src/index.js?toml-uninitialized");
    assert.throws(() => fresh.parseTomlSync("a = 1\n"), /await init\(\) first/);
    assert.throws(() => fresh.stringifyTomlSync({}), /await init\(\) first/);
  });

// ---- the JMESPath query face (jmespath.h; yeptris-ts#106) ---------------
//
// The engine's JMESPath evaluator (leptris/yeptris#1945), the wasm
// twin of ruby `Yeptris::JMESPath`. The vectors are the ruby face's
// (live engine probes on v0.6.12x); capability-probed like CBOR.

const JMES_OK = await (async () => {
  const { wasmModule } = await import("../src/index.js");
  try {
    const m = await wasmModule();
    return typeof m._yeptris_wasm_jmespath_search === "function";
  } catch {
    return false; // no buildable dist: every other test fails already
  }
})();
const JMES_SKIP = !JMES_OK &&
  "the loaded wasm predates the JMESPath face (capability probe — rebuild with build.sh)";

const JMES_JSON =
  '{"foo":{"bar":[1,2,3],"baz":"qux"},' +
  '"list":[{"a":1,"b":"x"},{"a":4,"b":"y"},{"a":10,"b":"z"}],' +
  '"n":-3,"f":1.5,"s":"héllo","t":true,"z":null}';

test("jmespath: evaluates field paths, projections, filters and pipes over JSON text",
  { skip: JMES_SKIP }, async () => {
    const { searchJmespath } = await import("../src/index.js");
    assert.deepEqual(await searchJmespath("foo.bar", JMES_JSON), [1, 2, 3]);
    assert.equal(await searchJmespath("foo.bar[0]", JMES_JSON), 1);
    assert.equal(await searchJmespath("foo.nope", JMES_JSON), null);
    assert.deepEqual(await searchJmespath("list[*].a", JMES_JSON), [1, 4, 10]);
    assert.deepEqual(await searchJmespath("list[?a > `2`].b", JMES_JSON), ["y", "z"]);
    assert.equal(await searchJmespath("list[*].a | [1]", JMES_JSON), 4);
    assert.deepEqual(await searchJmespath("list[*].{name: b, value: a}", JMES_JSON), [
      { name: "x", value: 1 },
      { name: "y", value: 4 },
      { name: "z", value: 10 },
    ]);
    assert.deepEqual(await searchJmespath("sort_by(list, &a)[].b", JMES_JSON), ["x", "y", "z"]);
  });

test("jmespath: returns the JSON six kinds with exact JS types", { skip: JMES_SKIP },
  async () => {
    const { searchJmespath } = await import("../src/index.js");
    assert.equal(await searchJmespath("n", JMES_JSON), -3);
    assert.equal(await searchJmespath("f", JMES_JSON), 1.5);
    assert.equal(await searchJmespath("s", JMES_JSON), "héllo");
    assert.equal(await searchJmespath("t", JMES_JSON), true);
    assert.equal(await searchJmespath("z", JMES_JSON), null);
    assert.equal(await searchJmespath("missing", JMES_JSON), null);
    assert.ok(Array.isArray(await searchJmespath("foo.bar", JMES_JSON)));
    assert.equal(typeof (await searchJmespath("foo", JMES_JSON)), "object");
    // member order is preserved; empty containers load
    assert.deepEqual(Object.keys(await searchJmespath("@", '{"b":1,"a":2}')), ["b", "a"]);
    assert.deepEqual(await searchJmespath("e", '{"e":[],"o":{}}'), []);
    assert.deepEqual(await searchJmespath("o", '{"e":[],"o":{}}'), {});
  });

test("jmespath: evaluates over YAML text (the DOM route)", { skip: JMES_SKIP },
  async () => {
    const { searchJmespath } = await import("../src/index.js");
    const yaml = [
      "server:",
      "  host: localhost",
      "  ports:",
      "  - 8080",
      "  - 8443",
      "users:",
      "- name: alice",
      "  admin: true",
      "- name: bob",
      "  admin: false",
    ].join("\n") + "\n";
    assert.equal(await searchJmespath("server.host", yaml), "localhost");
    assert.equal(await searchJmespath("server.ports[1]", yaml), 8443);
    assert.deepEqual(await searchJmespath("users[?admin].name", yaml), ["alice"]);
  });

test("jmespath: parses string data as strict JSON first, YAML otherwise",
  { skip: JMES_SKIP }, async () => {
    const { searchJmespath } = await import("../src/index.js");
    assert.equal(await searchJmespath("@", "123"), 123);
    assert.equal(await searchJmespath("@", '"123"'), "123");
    assert.equal(await searchJmespath("@", "1e3"), 1000);
    assert.equal(await searchJmespath("@", "hello"), "hello");
    assert.deepEqual(await searchJmespath("@", "a: 1\nb: [x, y]\n"), { a: 1, b: ["x", "y"] });
    // the YAML leg uses the first document of a stream
    assert.deepEqual(await searchJmespath("@", "a: 1\n---\nb: 2\n"), { a: 1 });
    // an empty YAML stream evaluates null
    assert.equal(await searchJmespath("@", ""), null);
    assert.equal(await searchJmespath("a", ""), null);
  });

test("jmespath: evaluates a JavaScript value through JSON.stringify's wire",
  { skip: JMES_SKIP }, async () => {
    const { searchJmespath } = await import("../src/index.js");
    const data = { ids: [1, 2, 3], name: "alpha", ok: true, nil: null, sub: { x: 1.5 } };
    assert.deepEqual(await searchJmespath("ids", data), [1, 2, 3]);
    assert.equal(await searchJmespath("sub.x", data), 1.5);
    assert.deepEqual(await searchJmespath("@", data), data);
    assert.deepEqual(await searchJmespath("@", [1, { a: [true, null] }]), [1, { a: [true, null] }]);
    // toJSON and undefined members are JSON.stringify's own
    assert.deepEqual(await searchJmespath("@", { d: new Date(0), u: undefined }),
      { d: "1970-01-01T00:00:00.000Z" });
    // values with no JSON wire are refused before the crossing
    await assert.rejects(() => searchJmespath("a", undefined), TypeError);
    await assert.rejects(() => searchJmespath("a", () => 1), TypeError);
    await assert.rejects(() => searchJmespath("a", Symbol("s")), TypeError);
  });

test("jmespath: non-finite numbers arrive as the engine's quoted words",
  { skip: JMES_SKIP }, async () => {
    const { searchJmespath } = await import("../src/index.js");
    assert.equal(await searchJmespath("a", "a: 1e400\n"), ".inf");
    assert.equal(await searchJmespath("a", "a: -1e400\n"), "-.inf");
    assert.equal(await searchJmespath("a", "a: .nan\n"), ".nan");
  });

test("jmespath: deeply nested results materialize without JS recursion",
  { skip: JMES_SKIP }, async () => {
    const { searchJmespath } = await import("../src/index.js");
    const depth = 200;
    let v = await searchJmespath("@", "[".repeat(depth) + "1" + "]".repeat(depth));
    for (let i = 0; i < depth; i++) {
      v = v[0];
    }
    assert.equal(v, 1);
  });

test("jmespath: the five engine error classes carry status and position",
  { skip: JMES_SKIP }, async () => {
    const I = await import("../src/index.js");
    const { searchJmespath } = I;
    const check = (Ctor, status) => (e) => {
      assert.ok(e instanceof Ctor, `wanted ${Ctor.name}, got ${e.constructor.name}: ${e}`);
      assert.equal(e.status, status);
      return true;
    };
    await assert.rejects(() => searchJmespath("", "{}"), (e) => {
      check(I.JmespathSyntaxError, 12)(e);
      assert.equal(e.line, 1);
      assert.equal(e.column, 1);
      assert.match(e.message, /syntax error/);
      return true;
    });
    await assert.rejects(() => searchJmespath("foo.", "{}"), (e) => {
      check(I.JmespathSyntaxError, 12)(e);
      assert.equal(e.line, 1);
      assert.equal(e.column, 5);
      assert.match(e.message, /\(line 1, column 5\)$/);
      return true;
    });
    await assert.rejects(() => searchJmespath("foo[", "{}"), check(I.JmespathSyntaxError, 12));
    await assert.rejects(() => searchJmespath("unknown_function(`1`)", "{}"), (e) => {
      check(I.JmespathUnknownFunctionError, 13)(e);
      assert.match(e.message, /unknown_function/);
      return true;
    });
    await assert.rejects(() => searchJmespath("abs()", "{}"), (e) => {
      check(I.JmespathInvalidArityError, 14)(e);
      assert.match(e.message, /invalid-arity/);
      return true;
    });
    await assert.rejects(() => searchJmespath("abs(`1`, `2`)", "{}"),
      check(I.JmespathInvalidArityError, 14));
    await assert.rejects(() => searchJmespath("abs(s)", JMES_JSON), (e) => {
      check(I.JmespathInvalidTypeError, 15)(e);
      assert.equal(e.line, 0);
      assert.match(e.message, /invalid-type/);
      return true;
    });
    await assert.rejects(() => searchJmespath("length(n)", JMES_JSON),
      check(I.JmespathInvalidTypeError, 15));
    await assert.rejects(() => searchJmespath("foo.bar[8:2:0]", JMES_JSON), (e) => {
      check(I.JmespathInvalidValueError, 16)(e);
      assert.match(e.message, /slice step cannot be zero/);
      return true;
    });
    // the class hierarchy: the five are JmespathError subclasses
    for (const C of [I.JmespathSyntaxError, I.JmespathUnknownFunctionError,
                     I.JmespathInvalidArityError, I.JmespathInvalidTypeError,
                     I.JmespathInvalidValueError]) {
      assert.ok(new C("m", 0, 0, 0) instanceof I.JmespathError, C.name);
    }
    // a bad data text is neither JSON nor YAML: the YAML parse's diagnostic
    await assert.rejects(() => searchJmespath("@", "a: [1\n"), (e) => {
      assert.equal(e.name, "YamlError");
      assert.equal(e.line, 2);
      return true;
    });
    // a non-string expression is refused before the crossing
    await assert.rejects(() => searchJmespath(42, "{}"), TypeError);
  });

test("jmespath: the Sync twins, the capability probe and the out buffer", { skip: JMES_SKIP },
  async () => {
    const I = await import("../src/index.js");
    await I.init();
    assert.deepEqual(I.searchJmespathSync("foo.bar", JMES_JSON), [1, 2, 3]);
    assert.deepEqual(I.searchJmespathSync("ids", { ids: [1, 2] }), [1, 2]);
    assert.deepEqual(I.searchJmespathSync("@", "a: 1\n"), { a: 1 });
    assert.throws(() => I.searchJmespathSync("foo.", "{}"), I.JmespathSyntaxError);
    assert.throws(() => I.searchJmespathSync("abs(s)", JMES_JSON), I.JmespathInvalidTypeError);
    assert.throws(() => I.searchJmespathSync("@", "a: [1\n"), (e) => e.name === "YamlError");
    const m = await I.wasmModule();
    await I.searchJmespath("@", { a: 1 });
    assert.equal(m._yeptris_wasm_out(), 0, "out not freed after searchJmespath");
    await assert.rejects(() => I.searchJmespath("foo.", "{}"));
    assert.equal(m._yeptris_wasm_out(), 0, "out not freed after a compile error");
    await assert.rejects(() => I.searchJmespath("abs(s)", JMES_JSON));
    assert.equal(m._yeptris_wasm_out(), 0, "out not freed after an evaluation error");
    await assert.rejects(() => I.searchJmespath("@", "a: [1\n"));
    assert.equal(m._yeptris_wasm_out(), 0, "out not freed after a data parse error");
    // a stale dist (no JMESPath export) is refused by name
    const real = m._yeptris_wasm_jmespath_search;
    m._yeptris_wasm_jmespath_search = undefined;
    try {
      await assert.rejects(() => I.searchJmespath("@", "{}"),
        /JMESPath face \(stale artifact\)/);
      assert.throws(() => I.searchJmespathSync("@", "{}"), /JMESPath face \(stale artifact\)/);
    } finally {
      m._yeptris_wasm_jmespath_search = real;
    }
    assert.deepEqual(await I.searchJmespath("@", '{"back":true}'), { back: true });
    // a FRESH module instance refuses the Sync posture by name
    const fresh = await import("../src/index.js?jmespath-uninitialized");
    assert.throws(() => fresh.searchJmespathSync("@", "{}"), /await init\(\) first/);
  });

test("toml+jmespath: the module guard carries the exports", async () => {
  const { wasmModule } = await import("../src/index.js");
  const m = await wasmModule();
  for (const fn of ["_yeptris_wasm_toml_parse", "_yeptris_wasm_toml_emit",
                    "_yeptris_wasm_jmespath_search"]) {
    assert.equal(typeof m[fn], "function", `${fn} must be exported`);
  }
});

test("toml+jmespath: the wasm bundle budget holds", async () => {
  // the two faces add the engine's TOML reader/writer and JMESPath
  // query modules (dead-stripped from every earlier build) plus three
  // exported wrappers. The 1 MiB line is the shared budget.
  const { readFileSync } = await import("node:fs");
  const size = readFileSync(new URL("../dist/yeptris.wasm", import.meta.url)).length;
  assert.ok(size < 1024 * 1024, `wasm bundle ${size} bytes exceeds the 1 MiB budget`);
});
