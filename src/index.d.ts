// Type declarations for yeptris (the wasm binding).
export declare class YamlError extends Error {
  line: number;
  column: number;
}

/** Raised by load/loadAll when the input PARSES but the armed schema
 * walk produced diagnostics (validate BEFORE loading). Carries the
 * whole report as `diagnostics` — never first-fail. Not a YamlError:
 * the input is well-formed. */
export declare class ValidationError extends Error {
  diagnostics: Diagnostic[];
}

/** One structured validation miss. `path` is the JSON-pointer
 * instance path split into ~0/~1-unescaped segments ([] at the
 * document root); `pointer` is its raw string form; `message` is the
 * engine's bounded detail; `line`/`col` are the offending node's
 * 1-based mark (0 = unknown: scalars whose bytes the DOM owns have no
 * input position — the path still identifies them). */
export interface Diagnostic {
  /** The engine's YeptrisDiagCode (validate.h, ABI-pinned,
   * appending-only). */
  code: number;
  /** The spec-spelled keyword: the violated JSON Schema keyword for
   * the 2020-12 walk ("type", "minimum", "required", "$ref", ...), the
   * violated YAML rule for the family walk ("tag", "keyType",
   * "jsonType", "duplicateKey"). */
  keyword: string;
  /** The instance path as segments, ~0/~1 unescaped; [] at the root. */
  path: string[];
  /** The raw JSON-pointer form of `path` ("" at the root). */
  pointer: string;
  /** The engine's bounded explanation ("3 is less than the minimum
   * 10"). */
  message: string;
  /** 1-based line of the offending node (0 = unknown). */
  line: number;
  /** 1-based column of the offending node (0 = unknown). */
  col: number;
  /** The offending node's byte offset in the input. */
  offset: number;
}

/** Options that arm a validation gate. The doors are alternatives —
 * passing schema AND jsonSchema throws TypeError. */
export interface ValidateOptions {
  /** The schema-FAMILY walk: "core" (default) — explicit-tag
   *  consistency + canonical-form key uniqueness (spec 3.2.1.3);
   *  "json" — the spec 10.2 JSON productions (every plain scalar a
   *  JSON type, string mapping keys). A compiled Schema (from
   *  compileSchema()) selects the compiled door instead. */
  schema?: "core" | "json" | Schema;
  /** The JSON Schema draft 2020-12 walk: the schema document itself
   *  (object — serialized for the wire — or string). The engine's
   *  keyword subset applies; unknown keywords are ignored, per
   *  2020-12. */
  jsonSchema?: object | string;
}

/** load's collect posture: the document plus the whole report
 * (requires an armed gate — schema: or jsonSchema:). */
export interface LoadCollectResult {
  document: unknown;
  diagnostics: Diagnostic[];
}

/** A COMPILED JSON Schema: the schema parses once (its DOM and
 * pattern programs retained behind one opaque handle) and validates
 * many instance streams. Build with compileSchema(); after free()
 * reuse throws, double-free is a no-op. */
export declare class Schema {
  private constructor();
  /** Every diagnostic across every document of `input` ([] when
   *  valid). Synchronous — the handle only exists once the module is
   *  initialized. Throws after free(). */
  validate(input: string): Diagnostic[];
  /** True when validate() answers no diagnostics. */
  isValid(input: string): boolean;
  /** True once free() ran. */
  get freed(): boolean;
  /** Frees the handle and everything it owns in one call. Idempotent;
   *  afterwards the handle is dead (reuse throws, never crashes). */
  free(): void;
}

/** Compile a JSON Schema document (object or string; JSON is YAML
 * flow, so a YAML-shaped mapping schema compiles too) into a reusable
 * Schema handle — parse ONCE, validate many. Throws TypeError for
 * empty/absent schema bytes and YamlError (with the engine's message)
 * for bytes that do not parse. */
export declare function compileSchema(jsonSchema: object | string): Promise<Schema>;

// ---- the plan face (plan.h; the compiled columnar walk) ----------------

/** The columnar result of one plan walk. Produced by Plan.walk(); the
 * accessors COPY their answers out of the retained walk state — free()
 * releases it. After free() reuse throws; a STALE result (a newer
 * walk() replaced the retained state) throws too — never a silent
 * wrong answer. */
export declare class PlanResult {
  private constructor();
  /** The number of rows (one per row of the rows container). */
  get rows(): number;
  /** The leaf kind of column `col`: "int" | "float" | "str" | "bool". */
  kind(col: number): string;
  /** INT column values as JS numbers. BOOL columns read through here
   *  too, as 0/1 (the engine's columnar contract). Exact within
   *  +/-2^53; the engine's int64 beyond that rounds, per JS number. */
  ints(col: number): number[];
  /** FLOAT column values as JS numbers (the f64 lane, copied). */
  floats(col: number): number[];
  /** STR column values as JS strings (decoded out of the walk's
   *  (ptr,len) views). */
  strs(col: number): string[];
  /** The column's null markers: 1 = the row's leaf was null or
   *  missing. A Uint8Array copy of `rows` entries. */
  nulls(col: number): Uint8Array;
  /** True once free() ran. */
  get freed(): boolean;
  /** Releases the retained walk (result + document + input copy).
   *  Idempotent. A stale result only dies locally — the retained
   *  state belongs to the walk that replaced it. */
  free(): void;
}

/** A COMPILED plan (plan.h): the query spec parses once and walks
 * many documents. Build with compilePlan(); after free() reuse
 * throws. */
export declare class Plan {
  private constructor();
  /** The number of leaf columns the spec declared. */
  get columnCount(): number;
  /** Apply the plan to a YAML document (the DOM leg): typed columns,
   *  one C pass. Synchronous — the handle only exists once the module
   *  is initialized. Throws YamlError when the document does not
   *  parse or its shape disagrees with the plan. */
  walk(yaml: string): PlanResult;
  /** True once free() ran. */
  get freed(): boolean;
  /** Frees the handle. Idempotent; afterwards reuse throws. */
  free(): void;
}

/** Compile a plan from a strict-JSON spec document (object or string;
 * the shape plan.h spells: kind "seq"|"map", path string|string[],
 * children of { name, kind: "int"|"float"|"str"|"bool" }). Throws
 * TypeError for empty/absent spec bytes and YamlError for bytes that
 * do not parse or name no engine kind. */
export declare function compilePlan(spec: object | string): Promise<Plan>;

// ---- the tape face (tape.h; the columnar JSON parse) -------------------

/** Already-encoded UTF-8 bytes: Uint8Array (a fs Buffer rides it),
 * ArrayBuffer, or any typed array / DataView view over them — the
 * input door that skips the encode entirely (strings are not bytes:
 * encode once with TextEncoder, or take the string door the face
 * offers). */
export type Bytes = Uint8Array | ArrayBuffer | ArrayBufferView;

/** The tape record kinds (tape.h's YEP_T_*, ABI-pinned). `kinds` in
 * JsonTape.columns() answers these raw bytes. */
export const TAPE_KINDS: Readonly<{
  doc: 0;
  null: 1;
  true: 2;
  false: 3;
  int: 4;
  float: 5;
  str: 6;
  "seq-open": 7;
  "map-open": 8;
  close: 9;
  num: 10;
}>;

/** One column materialization: three parallel arrays, one entry per
 * record. `kinds` answers TAPE_KINDS bytes; `offs`/`lens` are span
 * starts and lengths into the SOURCE for str/int/float records and
 * container links (matching open/close) for open/close records. The
 * three arrays are views over ONE snapshot buffer (`kinds` at byte 0,
 * `offs` and `lens` after it) — read the bytes, never the buffer. */
export interface TapeColumns {
  kinds: Uint8Array;
  offs: Uint32Array;
  lens: Uint32Array;
}

/** A parsed JSON tape (tape.h): the record stream of one strict
 * parse. Build with parseJsonTape(); after free() reuse throws; a
 * newer parseJsonTape() makes older tape objects stale — they refuse
 * instead of answering the newer records. */
export declare class JsonTape {
  private constructor();
  /** The number of records (one per token, the document boundary
   *  record included). */
  get count(): number;
  /** The three parallel columns, materialized and copied out of the
   *  heap — the copy outlives the tape (free() and the next parse leave
   *  it untouched). */
  columns(): TapeColumns;
  /** Every str record's value, decoded and unescaped — dense, one
   *  entry per str record in tape order (keys and values both: a
   *  mapping's key precedes its value; walk `columns().kinds` to place
   *  them). One batched decode of the source, never one per value;
   *  the string door's own text is sliced without any decode. */
  strings(): string[];
  /** The str record at record index `i`, its value decoded on demand
   *  (the lazy door: no whole-document decode, no array). Throws
   *  RangeError unless `i` names a str record. */
  stringAt(i: number): string;
  /** Convert the number records in `[from, to)` (record indices;
   *  defaults convert every number record): DENSE answers in tape
   *  order — the INT records' converted values and the FLOAT records'
   *  (a lenient route's `num` record converts as a float). Exact
   *  within +/-2^53. */
  convert(from?: number, to?: number): { ints: number[]; floats: number[] };
  /** True once free() ran. */
  get freed(): boolean;
  /** Releases the retained tape and its input copy. Idempotent;
   *  afterwards reuse throws. */
  free(): void;
}

/** Parse strict JSON into the columnar tape (tape.h): one record per
 * token, no DOM — the simdjson-class materialization. Scalar roots
 * ride (a single record after the boundary). The document arrives as
 * a string (encoded once, natively) or as UTF-8 bytes (no encode at
 * all; the spans `columns()` answers index those bytes). Throws
 * YamlError with line/column on malformed input (the strict route
 * validates the number grammar at parse). */
export declare function parseJsonTape(json: string | Bytes): Promise<JsonTape>;

/** The folded door: the parse AND its column snapshot in ONE promise
 *  (`await parseJsonTape(x)` + `await tape.columns()` is two awaits —
 *  on a small document the second alone is a sixth of the iteration).
 *  `columns` is the very snapshot `tape.columns()` answers; `tape` is
 *  the live tape (strings()/convert()/free() ride it as usual). Same
 *  input doors and refusals as parseJsonTape(). */
export declare function parseJsonTapeColumns(
  json: string | Bytes,
): Promise<{ tape: JsonTape; columns: TapeColumns }>;

// ---- the CBOR face (cbor.h; RFC 8949) -----------------------------------

/** CBOR input: bytes only — CBOR carries every byte value (NULs
 * included), so strings are refused rather than silently UTF-8'd. */
export type CborBytes = Bytes;

/** loadCbor's options door: the engine's decode flags. Unknown or
 * mistyped options throw TypeError (the dump precedent). */
export interface CborLoadOptions {
  /** The engine's YEPTRIS_CBOR_STRICT profile (default false):
   *  rejects non-minimal length arguments and non-text map keys.
   *  Lenient materializes diagnostic TEXT for scalar keys (the int
   *  key 1 arrives as the text key "1" — JS objects have string keys
   *  by law). */
  strict?: boolean;
}

/** dumpCbor's options door: the engine's encode flags. Unknown or
 * mistyped options throw TypeError. */
export interface CborDumpOptions {
  /** RFC 8949 s4.2.1 core deterministic profile (DEFAULT true, the
   *  ruby/py parity): minimal lengths, definite lengths, preferred
   *  floats, map keys sorted bytewise on their encoded forms. false
   *  keeps insertion order. */
  canonical?: boolean;
}

/** Decode ONE CBOR data item (RFC 8949) into a JavaScript value — the
 * binary face of load() (ruby `Yeptris::CBOR.load` / py
 * `yeptris.cbor.load` parity). Materializes through the engine's
 * compact JSON render (JSON.parse), so the answer is the JSON data
 * model; integers beyond int64 and byte strings arrive as their
 * documented text forms (the decoder's representation ledger). Throws
 * YamlError on malformed input — the message carries the byte offset
 * (CBOR has no line/column). */
export declare function loadCbor(
  bytes: CborBytes,
  options?: CborLoadOptions,
): Promise<unknown>;

/** Decode a CBOR Sequence (RFC 8742): every concatenated data item, in
 * stream order (the binary face of loadAll(); ruby load_sequence / py
 * load_all). An empty sequence answers []. Throws YamlError on
 * malformed input, with the engine's item index + byte offset on the
 * message. */
export declare function loadCborAll(
  bytes: CborBytes,
  options?: CborLoadOptions,
): Promise<unknown[]>;

/** Encode one JSON-serializable value (or JSON text) as ONE CBOR data
 * item — the binary face of dump() (ruby `Yeptris::CBOR.dump` / py
 * `yeptris.cbor.dump` parity). Answers a fresh Uint8Array. Throws
 * YamlError on JSON that does not parse. */
export declare function dumpCbor(
  value: string | unknown,
  options?: CborDumpOptions,
): Promise<Uint8Array>;

/** Encode an array of values as a CBOR Sequence (RFC 8742): the
 * concatenation of the items (ruby dump_sequence / py dump_all).
 * Answers a fresh Uint8Array. */
export declare function dumpCborAll(
  values: unknown[],
  options?: CborDumpOptions,
): Promise<Uint8Array>;

// ---- the TOML 1.0 face (toml.h; #106) ------------------------------------

/** Parse a TOML 1.0.0 document into a JavaScript value — the engine's
 * TOML face (`yeptris_toml_parse`; ruby `Yeptris::TOML.load` parity).
 * `text` is a string or UTF-8 bytes (Uint8Array/ArrayBuffer/any typed
 * array or DataView view). The answer is the JSON data model: tables
 * are plain objects in document order, arrays arrays, strings strings,
 * integers and floats numbers, booleans booleans (TOML has no null).
 * The four TOML date/time kinds arrive as their VERBATIM source text —
 * the strings "1979-05-27T07:32:00Z" (offset date-time),
 * "1979-05-27T07:32:00" (local date-time), "1979-05-27" (local date),
 * "07:32:00" (local time). Non-finite floats (inf / -inf / nan) arrive
 * as the strings "Infinity" / "-Infinity" / "NaN" (JSON has no
 * non-finite number). Throws YamlError carrying the engine's 1-based
 * line/column on malformed TOML (or an encoding/depth failure). */
export declare function parseToml(text: string | Bytes): Promise<unknown>;

/** Emit a table value as a TOML 1.0.0 document — the engine's TOML
 * emit face (`yeptris_toml_emit`, #1997). `value` is a JSON-serializable
 * object; the root MUST be a table (anything else throws YamlError).
 * Entries keep insertion order: nested objects become `[table]`
 * headers, non-empty arrays of objects `[[array-of-tables]]` headers,
 * other arrays single-line `[1, 2]`, objects inside arrays inline
 * tables `{ a = 1 }`. Null has no TOML spelling (throws YamlError, as
 * does a duplicate key); an empty object emits "". Throws TypeError
 * when JSON.stringify answers undefined (undefined, a function, a
 * symbol). */
export declare function stringifyToml(value: unknown): Promise<string>;

/** The JMESPath query face's base error: the engine's status code plus
 * the 1-based position the engine reports (compile diagnostics point at
 * the expression column; 0/0 when none). The five engine classes are
 * its subclasses. */
export declare class JmespathError extends Error {
  status: number;
  line: number;
  column: number;
}

/** A lexical or syntax error at compile (status 12). */
export declare class JmespathSyntaxError extends JmespathError {}

/** A function name outside the built-in table (status 13). */
export declare class JmespathUnknownFunctionError extends JmespathError {}

/** A wrong argument count for a built-in (status 14). */
export declare class JmespathInvalidArityError extends JmespathError {}

/** A function argument's type disagrees with its signature (status 15). */
export declare class JmespathInvalidTypeError extends JmespathError {}

/** A semantically invalid value — a slice step of zero (status 16). */
export declare class JmespathInvalidValueError extends JmespathError {}

/** Evaluate a JMESPath expression over JSON/YAML text or a JavaScript
 * value — the engine's JMESPath query face (`yeptris_jmespath_*`; ruby
 * `Yeptris::JMESPath.search` parity). The expression compiles once and
 * evaluates in one C pass.
 *
 * `data` is either a STRING of data TEXT — strict JSON first (the
 * lazy-tape route), otherwise YAML (the DOM route, YAML 1.2 core
 * typing, the FIRST document of a stream; an empty stream evaluates
 * null); a text neither format parses throws YamlError with the YAML
 * parse's line/column — or any other JSON-serializable value, which
 * crosses as JSON.stringify's wire (the JSON data model; `undefined`
 * throws TypeError).
 *
 * The answer is the JSON six kinds as JS values (objects in member
 * order, arrays, strings, numbers, booleans, null; a non-finite number
 * arrives as the engine's quoted word ".inf" / "-.inf" / ".nan").
 * Errors: JmespathSyntaxError, JmespathUnknownFunctionError and
 * JmespathInvalidArityError at compile; JmespathInvalidTypeError and
 * JmespathInvalidValueError at evaluation — each carrying #status and
 * the engine's 1-based #line/#column. */
export declare function searchJmespath(
  expression: string,
  data: string | unknown,
): Promise<unknown>;

/** Validate a YAML stream, answering the WHOLE report: every
 * diagnostic, in engine order ([] when valid). Without options the
 * core-family walk runs. Throws YamlError when the stream does not
 * parse. */
export declare function validate(
  input: string,
  options?: ValidateOptions,
): Promise<Diagnostic[]>;

/** True when validate() answers no diagnostics. */
export declare function isValid(
  input: string,
  options?: ValidateOptions,
): Promise<boolean>;

/** Parse YAML text and return the document as a JavaScript value
 * (the engine's canonical JSON, JSON.parse'd). Throws YamlError with
 * line/column on malformed input. A multi-document stream answers
 * with the FIRST document; every document comes from loadAll.
 *
 * Strict-JSON text answers through V8's own JSON.parse — the same tree,
 * key order included (JSON is a subset of YAML 1.2, and nothing crossing
 * the wasm boundary builds JavaScript values faster than the native
 * parser). options arms a validation gate (validate BEFORE loading):
 * with diagnostics the load raises ValidationError; with `collect: true`
 * it answers a LoadCollectResult instead. */
export declare function load(
  yaml: string,
  options?: ValidateOptions & { collect?: boolean },
): Promise<unknown>;

/** Parse a multi-document YAML stream and return EVERY document as a
 * JavaScript value, in stream order. An empty or comment-only stream
 * answers []. A strict-JSON text is one document (JSON has no document
 * markers). options arms a whole-stream validation gate that runs
 * BEFORE the parse and raises ValidationError carrying the whole
 * report (collect rides load() only). Throws YamlError with
 * line/column on malformed input. */
export declare function loadAll(
  yaml: string,
  options?: ValidateOptions,
): Promise<unknown[]>;

/** Parse YAML text and return it as byte-minimal JSON: no padding space
 * after ':' and none between members, no trailing newline —
 * JSON.stringify's shape. Strict-JSON text answers its own compact form
 * (the document's spelling with the insignificant whitespace removed);
 * anything else is the engine's compact render (a float keeps the
 * engine's shortest spelling there). Throws YamlError with
 * line/column on malformed input. A multi-document stream answers with
 * the FIRST document. */
export declare function loadJSON(yaml: string): Promise<string>;

/** Parse STRICT JSON (RFC 8259) into a JavaScript value — the engine's
 * strict-JSON DOM door (`yeptris_parse_json`; ruby `Yeptris::JSON.load`,
 * py `yeptris.json.loads`, rs `yeptris::json::parse` parity — #103), not
 * the YAML door `load()` rides. The value is what `load()` answers
 * (objects/arrays/strings/numbers/booleans/null); duplicate keys keep
 * the LAST value (V8's own law). `data` is a string or UTF-8 bytes
 * (Uint8Array/ArrayBuffer/any typed array or DataView view). Throws
 * YamlError with the violating byte's line/column on anything the
 * strict grammar refuses: comments, trailing commas, single/unquoted
 * keys, NaN/Infinity, leading zeros, a BOM, raw controls in strings, a
 * lone surrogate escape, ill-formed UTF-8, trailing garbage, a second
 * document, and nesting past the strict reader's cap. Trailing
 * whitespace is fine; a non-finite number (1e400) answers Infinity
 * exactly as JSON.parse does. */
export declare function parseJson(data: string | Bytes): Promise<unknown>;

/** Options for serializeJson (the ruby `pretty:`/`indent:` names). */
export interface SerializeJsonOptions {
  /** JSON.pretty_generate's shape — one entry per line, ": " after
   *  keys, ",\\n" + indent between entries, empty collections inline.
   *  Default false: compact, JSON.stringify's shape. */
  pretty?: boolean;
  /** The pretty indent unit, written verbatim per depth: a string
   *  (default two spaces) or a non-negative integer (that many spaces).
   *  Requires `pretty: true`. */
  indent?: string | number;
}

/** Serialize a JSON-serializable value as STRICT JSON through the
 * engine's JSON writer (`yeptris_serialize_json_ex` / `_pretty`; ruby
 * `Yeptris::JSON.dump`, py `yeptris.json.dumps`, rs
 * `yeptris::json::serialize` parity — #103). The value crosses as
 * JSON.stringify's text, so toJSON, `undefined`, BigInt and cycle
 * semantics stay V8's (NaN/Infinity answer "null"). Compact by default —
 * JSON.stringify's shape with the json gem's float spellings (json.h's
 * ONE printer: 1e-7 is "0.0000001", 1e14 "100000000000000.0"; integral
 * text stays integral). Throws TypeError on an unsupported or mistyped
 * option; YamlError when the wire fails the strict gate (a lone
 * surrogate — malformed JS text has no UTF-8 spelling). */
export declare function serializeJson(
  value: unknown,
  options?: SerializeJsonOptions,
): Promise<string>;

/** One normalized parse event (the recorder's bulk drain). Absent
 * properties are omitted, never null. */
export interface YamlEvent {
  /** stream-start | stream-end | document-start | document-end |
   *  sequence-start | sequence-end | mapping-start | mapping-end |
   *  scalar | alias */
  type: string;
  /** 1-based start mark (0 = the event carries no position, the empty
   *  document's null scalar) */
  line: number;
  column: number;
  /** libyaml end_mark semantics: 1-based, column one past the end */
  endLine: number;
  endColumn: number;
  /** scalar content; the alias NAME for type "alias" */
  value?: string;
  /** the node's &anchor, present when written */
  anchor?: string;
  /** the node's tag: the resolved core URI (!!str) or the local form
   *  (!custom), present when written */
  tag?: string;
  /** scalars: plain | single | double | literal | folded (absent when
   *  the parser recorded no style — the empty document's null scalar) */
  style?: string;
  /** scalars: the resolved kind (str|int|float|bool|null|timestamp|
   *  seq|map|binary|merge|value|custom) — the typing SSOT, so hosts
   *  never re-scan */
  tagId?: string;
  /** scalars: plain style (the resolver's implicit-typing trigger) */
  implicit?: boolean;
  /** collection starts: flow context */
  flow?: boolean;
  /** document start/end: a --- / ... marker was seen */
  explicit?: boolean;
}

/** Parse YAML text and return EVERY event of the stream, in stream
 * order (the recorder's bulk drain: one wasm crossing per stream, no
 * per-event marshalling). Document boundaries ride the same stream —
 * the document-start/-end events are the loadAll boundaries. options
 * is accepted for call-site symmetry and reserved. Throws YamlError
 * on malformed input. */
export declare function events(
  yaml: string,
  options?: Record<string, unknown>,
): Promise<YamlEvent[]>;

// ---- the streaming faces (yeptris-ts#101) -------------------------------

/** The WHATWG ReadableStream door, spelled structurally so no lib.dom
 * / @types/node augmentations are required: any ReadableStream over
 * Uint8Array (or string) chunks satisfies it (getReader() with a
 * read()/cancel()/releaseLock() reader). */
export interface ByteStream {
  getReader(): {
    read(): Promise<{ done: boolean; value?: Uint8Array | string | undefined }>;
    cancel(reason?: unknown): Promise<void>;
    releaseLock(): void;
  };
}

/** A stream of YAML chunks: a ReadableStream, any async iterable
 * (an async generator, a Node Readable in for-await mode, ...), or any
 * sync iterable (an array) of Uint8Array/Buffer/string chunks. */
export type StreamChunks =
  | ByteStream
  | AsyncIterable<Uint8Array | string>
  | Iterable<Uint8Array | string>;

/** The async load faces' input door: a stream of chunks, one buffer
 * (Uint8Array/Buffer/ArrayBuffer/typed-array or DataView view), or a
 * string (encoded to one chunk). */
export type StreamSource = StreamChunks | Bytes | string;

/** One step of the tolerant stream walk (eachDocument): a valid
 * document or a failed one, in stream order. The two shapes are
 * exclusive — `document` is present (and `error` undefined) exactly
 * when the frame parsed. */
export type EachDocumentResult =
  | { document: unknown; index: number; error: undefined }
  | { document: undefined; index: number; error: YamlError };

/** eachDocument's options door (the engine's YeptrisParseOptions —
 * the ruby `each_document(yaml, schema:, max_depth:)` / py
 * `each_document(yaml, schema=, max_depth=)` parity). Unknown or
 * mistyped options throw TypeError. The compiled/JSON-Schema walks
 * have no seat on the walk — the iterator carries a resolver kind,
 * not a schema document; those doors ride validate()/load(). */
export interface EachDocumentOptions {
  /** The resolver family every frame types its plain scalars
   *  through (the parse resolver's kind, the js-yaml parity names
   *  this face uses for validate/load): "core" (default) — the
   *  YAML 1.2 core resolver; "json" — the spec 10.2 JSON resolver. */
  schema?: "core" | "json";
  /** Maximum nesting depth per frame (0 = the library default). A
   *  frame past the cap fails as that frame's error item and the
   *  walk CONTINUES at the next `---` marker. */
  max_depth?: number;
}

/** Walk a multi-document stream one document at a time, TOLERANTLY
 * (the engine's stream iterator): an async generator of
 * EachDocumentResult in stream order. A parse-class failure carries
 * the failed document's OWN line/column and its 0-based stream index,
 * and the walk CONTINUES at the next `---` line-start marker — the
 * valid documents after a bad one are kept (loadAll would fail the
 * whole stream instead). The stream-fatal classes (memory/encoding)
 * yield their item and end the walk; an unrecoverable tail ends it.
 * Lazy: nothing parses until iteration starts. Documents materialize
 * through load's serialize door (the engine's default, schema 1.2
 * core). options selects the resolver family and the per-frame depth
 * cap (ruby/py parity).
 *
 * input (yeptris-ts#101): a string rides the one-shot walk unchanged;
 * bytes (Uint8Array/Buffer/ArrayBuffer/view) ride as a one-chunk
 * stream; a ReadableStream, or any (async) iterable of
 * Uint8Array/string chunks, is parsed CHUNK BY CHUNK over the
 * recorder's chunked feed — the whole stream is never buffered (the
 * window holds the current document only) and a document is yielded
 * the moment its boundary is sealed. Same items, same indices, same
 * options on every door. */
export declare function eachDocument(
  input: string | StreamSource,
  options?: EachDocumentOptions,
): AsyncGenerator<EachDocumentResult, void, undefined>;

/** loadAll's streaming twin over the async input door (a
 * ReadableStream / async iterable of chunks, bytes, or a string):
 * EVERY document as a JavaScript value, in stream order. Chunked: the
 * whole stream is never buffered (the window holds one document at a
 * time) and a document is yielded as soon as its boundary is sealed.
 * All-or-nothing like loadAll — the first failed document raises
 * YamlError with the failed document's own line/column. An empty or
 * comment-only stream answers []. */
export declare function loadAllAsync(input: StreamSource): Promise<unknown[]>;

/** load's streaming twin: the FIRST document as a JavaScript value.
 * The stream is released (cancelled / returned) the moment the first
 * document's boundary is sealed — a malformed later document is never
 * read. An empty or comment-only stream answers undefined; a
 * malformed first document raises YamlError with its line/column. */
export declare function loadAsync(input: StreamSource): Promise<unknown>;

/** events()'s async-iterator twin over the recorder's bulk drain:
 * yields every YamlEvent of the stream, in stream order, as each
 * chunk's drain arrives (the engine's stepping parses a document at
 * its boundary, so a single-document stream yields at the end). Input
 * doors are loadAllAsync's. A malformed stream raises YamlError with
 * the engine's stream-global line/column. Breaking out early frees
 * the recorder. */
export declare function eachEvent(
  input: StreamSource,
): AsyncGenerator<YamlEvent, void, undefined>;

/** Options for dump (js-yaml parity names over emit.h's
 * yeptris_emit_options). `indent` and `flowLevel` have no engine
 * option — the block indent is fixed at 2 and there is no flow-level
 * override — so they are not in the surface rather than silently
 * ignored (`flow` is the whole-document form: js-yaml's `flowLevel: 0`
 * is `flow: true`, its `-1` the default). */
export interface DumpOptions {
  /** Every collection renders FLOW, keys and strings double-quoted —
   *  the output the default answered before #86 (js-yaml's
   *  `flowLevel: 0`). Default false: BLOCK style, js-yaml's shape. */
  flow?: boolean;
  /** The fold column (the engine's best_width). In flow, collections
   *  fold once the current line exceeds it; in block, it is the fold
   *  column of long plain and single-quoted scalars. Default: the
   *  engine default (80). -1 disables folding. */
  lineWidth?: number;
  /** The engine's fixed form: flow collections, quoted strings, typed
   *  words, shortest floats — a parse of the output re-serializes
   *  byte-identically. Default: false. */
  canonical?: boolean;
}

/** Convert JSON text (or any JSON-serializable value) to the engine's
 * byte-stable YAML, in BLOCK style by default (#86 — js-yaml's shape:
 * `name: yeptris`, sequences at the parent's column, empty collections
 * inline). A JavaScript value crosses as JSON.stringify's text, so
 * toJSON/`undefined`/cycle semantics stay V8's; a string dumps PLAIN
 * exactly when it re-parses as the same string (the engine's resolver
 * decides — a typed word like "true" or "0x1F" takes single quotes),
 * line breaks answer a literal block, and what cannot ride one takes
 * double quotes. Text that is YAML rather than JSON rides the fidelity
 * door instead, as before. Throws TypeError on an unsupported or
 * mistyped option. */
export declare function dump(
  json: string | unknown,
  options?: DumpOptions,
): Promise<string>;

/** The libyeptris version string. */
export declare function version(): Promise<string>;

/** The wasm module instance the package caches (diagnostics). */
export declare function wasmModule(): Promise<Record<string, unknown>>;

// ---- the Sync postures (usable once the module is initialized) ---------
//
// The wasm executes synchronously; the async forms are async only
// because the FIRST call may initialize the module. After one
// `await init()` (or any async call) the same bodies run
// synchronously. Each Sync form throws unless the module is
// initialized — the lazy import is an async door.

/** Initialize the wasm module (idempotent). Unlocks the Sync forms. */
export declare function init(): Promise<void>;

/** load's Sync twin. Throws unless the module is initialized. */
export declare function loadSync(
  yaml: string,
  options?: ValidateOptions & { collect?: boolean },
): unknown;

/** loadAll's Sync twin. Throws unless the module is initialized. */
export declare function loadAllSync(
  yaml: string,
  options?: ValidateOptions,
): unknown[];

/** loadJSON's Sync twin (byte-minimal JSON). Throws unless the module
 * is initialized. */
export declare function loadJSONSync(yaml: string): string;

/** parseJson's Sync twin (string or UTF-8 bytes input). Throws unless
 * the module is initialized. */
export declare function parseJsonSync(data: string | Bytes): unknown;

/** serializeJson's Sync twin. Throws unless the module is initialized. */
export declare function serializeJsonSync(
  value: unknown,
  options?: SerializeJsonOptions,
): string;

/** events' Sync twin. Throws unless the module is initialized. */
export declare function eventsSync(
  yaml: string,
  options?: Record<string, unknown>,
): YamlEvent[];

/** dump's Sync twin. Throws unless the module is initialized. */
export declare function dumpSync(
  json: string | unknown,
  options?: DumpOptions,
): string;

/** validate's Sync twin. Throws unless the module is initialized. */
export declare function validateSync(
  input: string,
  options?: ValidateOptions,
): Diagnostic[];

/** isValid's Sync twin. Throws unless the module is initialized. */
export declare function isValidSync(
  input: string,
  options?: ValidateOptions,
): boolean;

/** compileSchema's Sync twin. Throws unless the module is initialized. */
export declare function compileSchemaSync(jsonSchema: object | string): Schema;

/** compilePlan's Sync twin. Throws unless the module is initialized. */
export declare function compilePlanSync(spec: object | string): Plan;

/** parseJsonTape's Sync twin (string or UTF-8 bytes input). Throws
 *  unless the module is initialized. */
export declare function parseJsonTapeSync(json: string | Bytes): JsonTape;

/** parseJsonTapeColumns' Sync twin. Throws unless the module is
 *  initialized. */
export declare function parseJsonTapeColumnsSync(
  json: string | Bytes,
): { tape: JsonTape; columns: TapeColumns };

/** loadCbor's Sync twin. Throws unless the module is initialized. */
export declare function loadCborSync(
  bytes: CborBytes,
  options?: CborLoadOptions,
): unknown;

/** loadCborAll's Sync twin. Throws unless the module is initialized. */
export declare function loadCborAllSync(
  bytes: CborBytes,
  options?: CborLoadOptions,
): unknown[];

/** dumpCbor's Sync twin. Throws unless the module is initialized. */
export declare function dumpCborSync(
  value: string | unknown,
  options?: CborDumpOptions,
): Uint8Array;

/** dumpCborAll's Sync twin. Throws unless the module is initialized. */
export declare function dumpCborAllSync(
  values: unknown[],
  options?: CborDumpOptions,
): Uint8Array;

/** parseToml's Sync twin (string or UTF-8 bytes input). Throws unless
 * the module is initialized. */
export declare function parseTomlSync(text: string | Bytes): unknown;

/** stringifyToml's Sync twin. Throws unless the module is
 * initialized. */
export declare function stringifyTomlSync(value: unknown): string;

/** searchJmespath's Sync twin. Throws unless the module is
 * initialized. */
export declare function searchJmespathSync(
  expression: string,
  data: string | unknown,
): unknown;

/** eachDocument's Sync twin: a sync generator over an initialized
 * module (await init() first). Throws unless the module is
 * initialized. Takes the same options door as eachDocument. */
export declare function eachDocumentSync(
  yaml: string,
  options?: EachDocumentOptions,
): Generator<EachDocumentResult, void, undefined>;

/** version's Sync twin. Throws unless the module is initialized. */
export declare function versionSync(): string;
