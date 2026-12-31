# yeptris

YAML for JavaScript at [libyeptris](https://github.com/leptris/yeptris)
speed — the engine compiled to WebAssembly (ES module, no fallback).

Part of the yeptris program: *the best (multiple dimensions)
YAML/JSON parser/builder ever* — conformance, performance,
safety/hardening, API surfaces, transport correctness, and trust,
held simultaneously, in C, Ruby, Rust, and JS. This binding is the
thinnest surface (the WASM module); the recorder bulk-drain rides the
`events()` face, iterparse is planned next (the engine's PLAN.md, "The
best-ever program").

```js
import { load, dump } from "yeptris";

const doc = await load("name: yeptris\nlangs:\n- c\n- rust\n");
// { name: "yeptris", langs: ["c", "rust"] }

const yaml = await dump({ name: "yeptris", langs: ["c", "rust"] });
// name: yeptris
// langs:
// - c
// - rust
```

## API

| Function | What it answers |
| --- | --- |
| `load(yaml, options?)` | The document as a JavaScript value (malformed input throws `YamlError` with line/column). A multi-document stream answers with the FIRST document. With a validation gate armed (below) it validates BEFORE loading. Strict-JSON text answers through V8's own `JSON.parse` — the same tree, key order included: JSON is a subset of YAML 1.2, and nothing crossing the wasm boundary builds JavaScript values faster than the native parser. |
| `loadAll(yaml, options?)` | Every document of a multi-document stream, in stream order (`js-yaml` parity; an empty stream answers `[]`; a strict-JSON text is one document). An armed gate validates the whole stream first. |
| `loadJSON(yaml)` | Byte-minimal JSON — `JSON.stringify`'s shape: no padding space after `:` or between members, no trailing newline. Strict-JSON text answers its own compact form (its spelling, insignificant whitespace removed); anything else is the engine's compact render. |
| `parseJson(data)` | **Strict JSON** (RFC 8259) → a JavaScript value, through the engine's strict-JSON DOM door (`yeptris_parse_json`; the wasm twin of ruby `Yeptris::JSON.load`, py `yeptris.json.loads`, rs `yeptris::json::parse` — #103). The value is what `load()` answers; the verdict is the strict grammar's: comments, trailing commas, single/unquoted keys, NaN/Infinity, leading zeros, a BOM, raw controls in strings, trailing garbage and a second document throw `YamlError` with the violating byte's line/column (the YAML door `load()` accepts most of those). `data` is a string or UTF-8 bytes (`Uint8Array`/`Buffer`/`ArrayBuffer`/any typed view). |
| `serializeJson(value, options?)` | A JSON-serializable value → **strict JSON** through the engine's JSON writer (`yeptris_serialize_json_ex` / `_pretty`; ruby `Yeptris::JSON.dump`, py `yeptris.json.dumps`, rs `yeptris::json::serialize` parity). Compact by default — `JSON.stringify`'s shape with the json gem's float spellings (`1e-7` → `0.0000001`; integral text stays integral). Options: `pretty` (JSON.pretty_generate's shape = `JSON.stringify(v, null, indent)`) and, with it, `indent` (a string, or a non-negative integer = that many spaces; default two). |
| `dump(json, options?)` | JSON text (or any JSON-serializable value) to YAML in **block style** — `js-yaml`'s shape (below). Options (js-yaml parity names over the engine's `yeptris_emit_options`): `flow` (true: every collection flow, keys and strings double-quoted — the form the default answered before #86; js-yaml's `flowLevel: 0`), `lineWidth` (the fold column, default 80, `-1` disables folding), `canonical` (the engine's fixed form). `indent`/`flowLevel` have no engine option and are rejected, never silently ignored. |
| `events(yaml, options?)` | Every event of the stream as an array of plain objects, in stream order: the engine's recorder bulk drain (one wasm crossing per stream). The normalized event vocabulary is shared with the ruby/py/rs faces and documented as data in [`test/fixtures/events.json`](test/fixtures/events.json). |
| `validate(input, options?)` | The WHOLE validation report: every diagnostic, in engine order (`[]` when valid). |
| `isValid(input, options?)` | `true` when `validate` answers no diagnostics. |
| `compileSchema(jsonSchema)` | A compiled `Schema` handle — parse the schema ONCE, validate many streams. |
| `compilePlan(spec)` | A compiled `Plan` handle (plan.h, the rs face's shape) — the query spec parses ONCE, `plan.walk(yaml)` applies it to a document in one C pass and answers typed columns: `rows`, `kind(col)` (`int`/`float`/`str`/`bool`), `ints`/`floats`/`strs` (copies; bools read through `ints` as 0/1) and `nulls` (the null/missing markers). |
| `parseJsonTape(json \| bytes)` | A `JsonTape` (tape.h) — the columnar record stream of one strict JSON parse: one record per token, no DOM. The document arrives as a string (encoded once, natively) or as UTF-8 bytes — `Uint8Array`/`Buffer`/`ArrayBuffer`/any typed-array or `DataView` view: no encode at all (#78: 218 µs vs 337 µs for the string, against native `JSON.parse`'s 539 µs on the 186 KB `users` document). `columns()` copies the `kinds`/`offs`/`lens` triple (spans are BYTE offsets into YOUR input) into ONE snapshot buffer — the copy outlives the tape, and one backing store where three slices allocated two (#97: the small-document lane's fixed cost was 0.30x native; medium and large led), `strings()` decodes every str record's value in one batch (dense, keys and values in tape order; escapes unescaped), `stringAt(i)` decodes one record on demand, `convert([from, to])` materializes the number records as dense `{ ints, floats }`. The pinned record vocabulary is exported as `TAPE_KINDS`. |
| `parseJsonTapeColumns(json \| bytes)` | `{ tape, columns }` — the parse AND its column snapshot in ONE promise (#97): `await parseJsonTape(x)` then `await tape.columns()` is two awaits, and on a small document the second alone is a sixth of the iteration. `columns` is the very snapshot `tape.columns()` answers; `tape` is the live tape (`strings()`/`convert()`/`free()` ride it as usual). |
| `loadCbor(bytes, options?)` | ONE CBOR data item (RFC 8949) decoded into a JavaScript value — the binary face of `load()`, over the engine's RFC 8949 codec (the wasm twin of the ruby `Yeptris::CBOR` / py `yeptris.cbor` faces). `bytes` is `Uint8Array` / `ArrayBuffer` / any typed-array or DataView view (CBOR carries every byte value; strings are refused, never silently UTF-8'd). Options: `strict` (default false) — the engine's STRICT profile, rejecting non-minimal length arguments and non-text map keys. Malformed input throws `YamlError` with the byte offset in the message (CBOR has no line/column). |
| `loadCborAll(bytes, options?)` | A CBOR Sequence (RFC 8742): every concatenated data item, in stream order (an empty sequence answers `[]`). Takes the same `strict` option. |
| `dumpCbor(value, options?)` | One JSON-serializable value (or JSON text) encoded as ONE CBOR data item; answers a fresh `Uint8Array`. Options: `canonical` (DEFAULT true, the ruby/py parity) — RFC 8949 s4.2.1 core deterministic profile: minimal lengths, definite lengths, preferred floats, map keys sorted bytewise on their encoded forms; false keeps insertion order. |
| `dumpCborAll(values, options?)` | An array of values encoded as a CBOR Sequence: the concatenation of the items (each riding `dumpCbor`'s canonical profile). |
| `parseToml(text)` | A **TOML 1.0.0** document → a JavaScript value, through the engine's TOML reader (`yeptris_toml_parse`; the wasm twin of ruby `Yeptris::TOML.load`, #106). `text` is a string or UTF-8 bytes. Tables are plain objects, arrays arrays, integers/floats numbers, booleans booleans (TOML has no null); the four date/time kinds stay their verbatim source strings (`"1979-05-27T07:32:00Z"`, …); non-finite floats (`inf`/`-inf`/`nan`) arrive as the strings `"Infinity"`/`"-Infinity"`/`"NaN"`. Malformed input throws `YamlError` with the engine's line/column. |
| `stringifyToml(value)` | A table value → a TOML 1.0.0 document (`yeptris_toml_emit`, #1997). The root must be an object; nested objects become `[table]` headers, arrays of objects `[[array-of-tables]]` headers, other arrays `[1, 2]`, inline objects `{ a = 1 }`. `null` has no TOML spelling (`YamlError`); `{}` emits `""`. `parseToml(stringifyToml(x))` round-trips. |
| `searchJmespath(expression, data)` | A **JMESPath** query evaluated by the engine (`yeptris_jmespath_*`; the wasm twin of ruby `Yeptris::JMESPath.search`, #106). `data` is a string of JSON/YAML text (strict JSON first — the lazy-tape route — else YAML, first document; an empty stream is `null`) or any JSON-serializable value (crosses as `JSON.stringify`'s wire). Returns the JSON six kinds as JS values. Errors: `JmespathSyntaxError`, `JmespathUnknownFunctionError`, `JmespathInvalidArityError` (compile), `JmespathInvalidTypeError`, `JmespathInvalidValueError` (evaluation) — each carrying `status`, `line`, `column`. |
| `version()` | The libyeptris version string. |
| `wasmModule()` | The cached wasm module instance (diagnostics: heap/memory inspection, the engine's raw exports). |
| `init()` | Initializes the wasm module (idempotent) — what unlocks the `*Sync` forms. |
| `eachDocument(input, options?)` | The tolerant per-document walk as an async generator of `{ document, index, error }` items (`document` XOR `error`). A string rides the one-shot walk; bytes, a `ReadableStream`, or any (async) iterable of `Uint8Array`/`string` chunks ride the streaming walk below (same items, same options: `schema` `"core"`/`"json"`, `max_depth`). A failed document carries its own line/column and the walk resumes at the next `---` marker. |
| `loadAllAsync(input)` | `loadAll` over the async input door: every document as a value, in stream order, chunk by chunk. All-or-nothing — `YamlError` on the first failed document. |
| `loadAsync(input)` | `load` over the async input door: the FIRST document, then the stream is released (a malformed later document is never read). An empty stream answers `undefined`. |
| `eachEvent(input)` | `events()` as an async iterator over the same input door: `for await (const ev of eachEvent(stream))`. Events arrive as each document seals — the recorder's bulk drain, per chunk. `YamlError` with stream-global line/column on malformed input. |

### Streaming (Web Streams and async iterators; #101)

The async faces consume a stream without ever buffering it whole:
a WHATWG `ReadableStream<Uint8Array>` (or `<string>`), any async or
sync iterable of chunks (an async generator, a Node `Readable`), a
plain `Uint8Array`/`Buffer`/`ArrayBuffer`/typed view (one chunk), or a
string. The recorder's chunked feed seals each document at its
boundary and the engine's stream iterator frames it — a document is
yielded the moment it is complete, and the pending window holds one
document at a time (bounded by the largest document, never the
stream). Breaking out of the `for await` early frees every wasm span
(the generator's `finally`) and cancels the reader.

```js
import { eachDocument, loadAllAsync, loadAsync, eachEvent } from "yeptris";

const res = await fetch("https://example.test/stream.yaml");

// one document at a time, tolerant of a bad frame (like eachDocument(string))
for await (const { document, index, error } of eachDocument(res.body)) {
  if (error) console.warn(`document ${index}: ${error.message}`);
  else use(document);
}

// the whole stream as an array (all-or-nothing: YamlError on a bad document)
const docs = await loadAllAsync(fs.createReadStream("many.yaml"));

// the first document only; the stream is cancelled as soon as its boundary seals
const first = await loadAsync(new Response(yamlText).body);

// the normalized event stream, as an async iterator
for await (const ev of eachEvent(asyncGeneratorOfChunks())) {
  if (ev.type === "scalar") console.log(ev.value);
}
```

Every chunk split of the same bytes answers the same documents
(chunk-boundary fuzz in `test/test.mjs`). Events and documents arrive
as their boundary seals — the engine's stepping parses a document at
its boundary, so a single-document stream yields at its end. The
one-shot faces (`load`, `loadAll`, `events`, and their `*Sync` twins)
keep their signatures: a plain string is one-shot, and streaming input
goes through the async faces above.

### Sync postures

The wasm executes synchronously; every async form is async only
because the FIRST call may initialize the module. After one
`await init()` (or any async call) the same bodies run synchronously:
`loadSync`, `loadAllSync`, `loadJSONSync`, `dumpSync`, `eventsSync`,
`validateSync`, `isValidSync`, `compileSchemaSync`, `compilePlanSync`,
`parseJsonTapeSync`, `parseJsonTapeColumnsSync`, `loadCborSync`, `loadCborAllSync`, `dumpCborSync`,
`dumpCborAllSync`, `parseJsonSync`, `serializeJsonSync`, `parseTomlSync`, `stringifyTomlSync`,
`searchJmespathSync`, `versionSync` —
same arguments, same answers, no `Promise`. Each `*Sync` form refuses
to run uninitialized (the lazy import is an async door) and names the
way out in the error; the `Schema`/`Plan`/`JsonTape` handles' own
methods are synchronous by construction — a handle only exists once
the module is initialized.

```js
await init();                      // once, up front
const doc = loadSync(yaml);        // synchronous from here on
const diags = validateSync(yaml, { schema: "core" });
```

### Dump styles

`dump` answers block style — the shape `js-yaml.dump` answers — and a
string dumps **plain exactly when it re-parses as the same string**
(the engine's resolver decides; a typed word takes single quotes):

```js
await dump({ name: "yeptris", langs: ["c", "rust"], when: "true", port: 5432, note: "l1\nl2" });
// name: yeptris
// langs:
// - c
// - rust
// when: 'true'
// port: 5432
// note: |-
//   l1
//   l2
```

A value crosses as `JSON.stringify`'s text (so `toJSON`, `undefined`
and cycle semantics stay V8's), the engine re-types it into a built
document — a built document emits block collections — and line breaks
answer a literal block. `dump(text)` takes JSON text by contract; text
that is YAML instead keeps its recorded styles (the pre-#86 fidelity
door). Before #86 the default emitted *flow* style with quoted keys —
2.7x js-yaml's bytes on a 2.9 MB document; `{ flow: true }` answers
that form.

### Strict JSON (`parseJson` / `serializeJson`)

The JSON door the other runtimes expose — the engine's strict-JSON DOM
route (`yeptris_parse_json`, the RFC 8259 gate and the DOM door) and its
JSON writer — as the wasm twin of ruby `Yeptris::JSON.load`/`dump`, py
`yeptris.json.loads`/`dumps` and rs `yeptris::json::parse`/`serialize`
(#103). `load()` keeps answering strict-JSON text through V8's own
`JSON.parse` (nothing crossing the boundary builds values faster); this
door is the engine lane itself, with the strict grammar's verdicts:

```js
import { parseJson, serializeJson } from "yeptris";

await parseJson('{"a": [1, 2.5, true, null], "s": "é😀"}');
// { a: [1, 2.5, true, null], s: 'é😀' }  — the value load() answers

await parseJson('{"a": 1, "b": [1, 2,],}');   // throws YamlError
// not strict JSON at byte 20 (line 1, column 21)
```

Refused with `YamlError` carrying the violating byte's line/column (all
of it parses through the YAML door): comments, trailing commas, single
or unquoted keys, `NaN`/`Infinity`, leading zeros, `+1`/`.5`/`1.`, a
BOM, raw controls inside strings, lone surrogate escapes, ill-formed
UTF-8 bytes, trailing garbage and a second document. Trailing
whitespace is fine; duplicate keys keep the last value (V8's law); a
non-finite number (`1e400`) answers `Infinity` as `JSON.parse` does.
Two engine laws differ from `JSON.parse`: nesting past the strict
reader's cap (256 levels) refuses, and a lone surrogate escape refuses.
Input is a string or UTF-8 bytes (`Uint8Array`/`Buffer`/`ArrayBuffer`/
any typed view — the tape face's bytes door, no encode).

```js
await serializeJson({ a: 1, b: "x", c: [1, 2.5, true, null] });
// {"a":1,"b":"x","c":[1,2.5,true,null]}   — JSON.stringify's shape

await serializeJson({ a: 1, b: [1, { c: "x" }], d: {} }, { pretty: true });
// {
//   "a": 1,
//   "b": [
//     1,
//     {
//       "c": "x"
//     }
//   ],
//   "d": {}
// }

await serializeJson({ a: 1e-7 });  // {"a":0.0000001}  — the json gem's
                                   // float spelling, not V8's 1e-7
```

The value crosses as `JSON.stringify`'s text (so `toJSON`, `undefined`,
BigInt and cycle semantics stay V8's — `NaN`/`Infinity` answer `null`),
the strict gate types it, and the engine's writer answers with the one
float printer every yeptris runtime shares (json.h's: plain notation
over [1e-9, 1e15), the json gem's digits — `1e23` is
`9.999999999999999e+22`, which round-trips exactly). `pretty` answers
`JSON.pretty_generate`'s shape — byte-equal to `JSON.stringify(v, null,
indent)` — with `indent` a string (written verbatim per depth) or a
non-negative integer (that many spaces; default two). Options are
strict: unknown keys, or `indent` without `pretty`, throw `TypeError`.

### TOML (`parseToml` / `stringifyToml`)

The TOML 1.0.0 config-format face — the wasm twin of ruby
`Yeptris::TOML` (`yeptris_toml_parse` / `yeptris_toml_emit`,
leptris/yeptris#1950/#1997, #106):

```js
import { parseToml, stringifyToml } from "yeptris";

await parseToml(`
title = "yeptris"
count = 42
ratio = 1.5
when = 1979-05-27T07:32:00Z

[server]
host = "localhost"
ports = [8080, 8443]

[[users]]
name = "alice"
`);
// { title: 'yeptris', count: 42, ratio: 1.5,
//   when: '1979-05-27T07:32:00Z',
//   server: { host: 'localhost', ports: [8080, 8443] },
//   users: [ { name: 'alice' } ] }

await stringifyToml({ server: { host: "localhost", ports: [8080, 8443] }, users: [{ name: "alice" }] });
// [server]
// host = "localhost"
// ports = [8080, 8443]
//
// [[users]]
// name = "alice"
```

The parse face builds the same DOM the YAML/JSON faces do and
materializes through the compact JSON render (the JSON data model):

- tables are plain objects in document order, arrays arrays, strings
  strings, integers and floats numbers (integers are normalized to
  canonical decimal — a value past 2^53 rounds to the nearest double
  exactly as `JSON.parse` reads it), booleans booleans; TOML has no
  null;
- the four date/time kinds — offset date-time, local date-time, local
  date, local time — arrive as their **verbatim source text**:
  `"1979-05-27T07:32:00Z"`, `"1979-05-27T07:32:00"`, `"1979-05-27"`,
  `"07:32:00"` (the ruby face's answer; JSON has no date kind);
- non-finite floats have no JSON spelling: `inf`, `-inf` and `nan`
  arrive as the strings `"Infinity"`, `"-Infinity"`, `"NaN"` (the
  JSON face's convention — `load()` spells YAML's `.inf` as `".inf"`).

`parseToml` takes a string or UTF-8 bytes (`Uint8Array`/`Buffer`/
`ArrayBuffer`/any typed view). Malformed TOML throws `YamlError`
carrying the engine's 1-based line/column — `a = 1\nb = +01\n` is
`invalid integer (line 2, column 5)`.

`stringifyToml` accepts a JSON-serializable table value and emits TOML
1.0.0 through `yeptris_toml_emit`: entries in insertion order, nested
objects as `[table]` headers, non-empty arrays of objects as
`[[array-of-tables]]` headers, other arrays single-line `[1, 2]`,
objects inside arrays as inline tables `{ a = 1 }`. The root must be a
table; `null` has no TOML spelling (both throw `YamlError`); `{}`
emits `""`. `parseToml(stringifyToml(x))` round-trips, and a parse of
emitted text re-emits byte-identically.

### JMESPath (`searchJmespath`)

The JMESPath query face — the wasm twin of ruby `Yeptris::JMESPath`
(`yeptris_jmespath_*`, leptris/yeptris#1945, #106):

```js
import { searchJmespath } from "yeptris";

const data = '{"list":[{"a":1,"b":"x"},{"a":4,"b":"y"},{"a":10,"b":"z"}]}';
await searchJmespath("list[?a > `2`].b", data);   // ['y', 'z']
await searchJmespath("sort_by(list, &a)[].b", data); // ['x', 'y', 'z']
await searchJmespath("users[?admin].name", "users:\n- name: alice\n  admin: true\n");
// ['alice']
await searchJmespath("ids", { ids: [1, 2, 3] });   // [1, 2, 3]
```

The expression compiles once and evaluates in one C pass. `data` is
either:

- a **string** of data TEXT: strict JSON first (the engine's lazy-tape
  route — no tree), otherwise YAML (the DOM route, YAML 1.2 core
  typing, the FIRST document of a stream; an empty stream evaluates
  `null`). A text neither format parses throws `YamlError` with the
  YAML parse's diagnostic and line/column;
- any other JSON-serializable **value**: crosses as `JSON.stringify`'s
  wire (the JSON data model — `toJSON`, `undefined` members and Date
  semantics stay V8's) and evaluates on the strict-JSON route.
  `undefined`, functions and symbols have no JSON wire (`TypeError`).

The answer is the JSON six kinds as JavaScript values (objects in
member order, arrays, strings, numbers, booleans, `null`; a
non-finite number arrives as the engine's quoted word `".inf"`,
`"-.inf"` or `".nan"`). Errors mirror the engine's five classes,
available both as exports and as `JmespathError` subclasses:

| Error | Status (`error.h`) | When |
| --- | --- | --- |
| `JmespathSyntaxError` | 12 | lexical or syntax error at compile |
| `JmespathUnknownFunctionError` | 13 | a function name outside the built-in table |
| `JmespathInvalidArityError` | 14 | wrong argument count for a built-in |
| `JmespathInvalidTypeError` | 15 | a function argument's type disagrees with its signature |
| `JmespathInvalidValueError` | 16 | a semantically invalid value (a slice step of zero) |

Every error carries `#status` and the engine's 1-based `#line` /
`#column` (compile diagnostics point at the expression column — `foo.`
is column 5; evaluation errors carry 0/0), and the message spells the
position once: `syntax error: ... (line 1, column 5)`.

## Validation

```js
import { validate, isValid, compileSchema, load } from "yeptris";

const diags = await validate("a: 1\na: 2\n");
// [{ code: 4, keyword: "duplicateKey", path: [], pointer: "",
//    message: 'duplicate mapping key ("a")', line: 2, col: 1, offset: 5 }]

await isValid("a: 1\n");           // true

const schema = await compileSchema({ type: "object", required: ["name"] });
schema.validate("age: 1\n");       // [{ keyword: "required", pointer: "/name", ... }]
schema.isValid('name: "x"\n');     // true
schema.free();                     // once, when done — reuse afterwards throws
```

Every diagnostic is a plain object — never a raw pointer:
`code` (the engine's `YeptrisDiagCode`), `keyword` (the spec-spelled
keyword: the violated JSON Schema keyword for the 2020-12 walk, the
violated YAML rule for the family walk), `path` (the JSON-pointer
instance path split into `~0`/`~1`-unescaped segments, `[]` at the
root), `pointer` (its raw string form), `message` (the engine's
bounded detail), `line`/`col` (the offending node's 1-based mark,
`0` = unknown: scalars whose bytes the DOM owns have no input
position — the path still identifies them), and `offset`. Results are
WHOLE REPORTS: one call enumerates every miss, never first-fail.
A multi-document stream's paths name their document — `"/1/a"` is `a`
of document 1 (0-based); single-document streams keep bare pointers.

### Schema selection (the js-yaml `load(str, { schema })` analog)

| js-yaml | yeptris | What runs |
| --- | --- | --- |
| `schema: DEFAULT_SCHEMA` | `schema: "core"` (the default) | The YAML 1.2 CORE family walk: explicit-tag consistency (spec 10.3 resolution) and mapping-key uniqueness by canonical form (`0o13` and `0xB` are one key). |
| `schema: JSON_SCHEMA` | `schema: "json"` | The spec 10.2 JSON family walk: every plain scalar must match a JSON production, mapping keys must be strings. |
| — | `jsonSchema: object \| string` | JSON Schema draft 2020-12 (the engine's keyword subset; unknown keywords are ignored, per 2020-12). |
| — | `schema: compiledSchema` | The compiled economy: `compileSchema()` parses the schema once, the handle validates many streams. |

The doors are alternatives — passing `schema` AND `jsonSchema` throws
`TypeError` (pick the door you meant; nothing is silently dropped),
as is any unknown or mistyped option. A `$ref` that resolves nowhere
is a diagnostic, not an exception; a stream that does not parse
throws `YamlError` (a parse failure, not a validation report).

### Gating a load

`load`/`loadAll` accept the same options and validate BEFORE loading
(the ruby/py face law):

```js
await load("a: 1\na: 2\n", { schema: "core" });
// throws ValidationError (the input PARSED — not a YamlError);
// e.diagnostics carries the whole report

await load("a: 1\na: 2\n", { schema: "core", collect: true });
// { document: { a: 2 }, diagnostics: [ ... ] } — the load and the
// whole report answer together (collect requires an armed gate)
```

`loadAll` validates the whole stream before the parse and raises the
same `ValidationError` (collect rides `load` only).

The same model as [teptris-wasm](https://github.com/leptris/teptris-wasm):
a contained C bridge (`src/yeptris_wasm.c`) over the engine's
buffer-lifetime contract, compiled by `build.sh` (emcc) from the
sibling engine checkout, surfaced as an ES module.

## Build and test

```sh
./build.sh            # ENGINESRC=../yeptris/src by default
npm test
```

The engine pin, node matrix and emsdk version live in
[`leptris-runtime.toml`](leptris-runtime.toml) — the runtime SSOT the
shared workflows read through their plan job. CI runs the shared
`npm-wasm-release` dry run (build + `npm test` across the SSOT matrix)
on every push and PR.

## Releasing

Releases ride the shared `npm-wasm-release` train (npm Trusted
Publishing via OIDC). Bump `package.json` and `leptris-runtime.toml`
together in a merged PR — the merge triggers the release workflow — or
dispatch **release** manually. The train builds and tests the full
matrix, publishes to npm, and creates the `v<version>` tag + GitHub
release with the wasm assets.

- `release-dryrun` rehearses the train on PRs touching the release
  machinery (no publish, no tag, no release).
- `wasm-smoke` installs the published package from npm and round-trips
  a wasm parse on the SSOT matrix.
- `binding-surface-parity` reports engine-header parity for
  `src/yeptris_wasm.c`.
- The npm Trusted Publishing registration must name the **release**
  workflow filename (`release.yml`) and repository `leptris/yeptris-ts`.
