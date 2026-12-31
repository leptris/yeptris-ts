// The public surface: YAML <-> JSON at libyeptris speed.
// Engine FFI through ../dist/yeptris.mjs (built by build.sh).
//
// Two call postures over one initialized module: the async forms
// (load/dump/validate/...) initialize the wasm on demand and stay the
// default entry; the *Sync forms (loadSync/dumpSync/validateSync/...)
// run synchronously against the module an earlier await already
// initialized (the wasm executes synchronously — init-then-work is
// sync by construction). Every exported function shares its body
// with its Sync twin through the *Core helpers below, so the two
// postures cannot drift.

// The text crossing: ONE native TextEncoder.encodeInto into a 3n+1
// heap span. UTF-8 needs at most 3 bytes per UTF-16 code unit (a BMP
// unit is <= 3; a valid surrogate pair is 4 over 2 units), so a 3n
// span never truncates and no sizing pass precedes the write. This
// replaces emscripten's lengthBytesUTF8 + stringToUTF8 — two
// per-character JS loops that priced at 74% of the tape lane's self
// time and 800 us of its 1.1 ms on the 186 KB users document (#78;
// encodeInto is 123 us, the bytes door below 3 us). Every text face
// rides this one crossing. Lone surrogates (malformed JS text) encode
// as U+FFFD — the WHATWG law every TextEncoder follows — where the
// old loops wrote WTF-8 for the engine to reject.
const encoder = new TextEncoder();
// the tape face's strings door decodes with it (#78): ONE decode of
// the whole source span, never one per value
const decoder = new TextDecoder();

// The text OUT crossing (#86): ONE native TextDecoder.decode over the
// answer's heap span. emscripten's UTF8ToString is a per-character JS
// loop — 2.1 ms against decode's 0.85 ms on the large fixture's 2.5 MB
// wire, a fifth of the small JSON load — and it truncated at the first
// NUL byte (decode keeps it: no engine answer carries one raw, every
// control is escaped). ignoreBOM keeps a leading U+FEFF a character,
// exactly as UTF8ToString did (measured; the engine's answers carry
// none).
const outDecoder = new TextDecoder("utf-8", { ignoreBOM: true });

/** The out block's address (yeptris-ts#2013): the shim republishes
 * {ptr, len} at a fixed heap word pair on every publish_out, so the
 * host reads both words straight off the heap instead of paying two
 * crossings (out + out_len) per text answer. An older dist lacks the
 * export and answers 0: the per-word doors carry on (the capability-
 * probe law — never a hard requirement). */
let outInfo = { mod: null, addr: 0 };

function outInfoAddr(mod) {
  const probe = mod._yeptris_wasm_out_info;
  if (typeof probe !== "function") {
    return 0;
  }
  if (outInfo.mod !== mod) {
    outInfo = { mod, addr: probe() };
  }
  return outInfo.addr;
}

/** Drains g_out as a JS string and releases it (the g_out discipline:
 * read, then out_free — idempotent on an empty buffer). The heap view
 * is fetched after the calls: the memory may have grown. */
function decodeOut(mod) {
  const addr = outInfoAddr(mod);
  let ptr;
  let len;
  if (addr !== 0) {
    const u32 = mod.HEAPU32;
    const b = addr >> 2;
    ptr = u32[b];
    len = u32[b + 1];
  } else {
    ptr = mod._yeptris_wasm_out();
    len = mod._yeptris_wasm_out_len();
  }
  const text = outDecoder.decode(mod.HEAPU8.subarray(ptr, ptr + len));
  mod._yeptris_wasm_out_free();
  return text;
}

/** A str record's RAW span (escapes untouched) -> its value: spans
 * without a backslash (the common case) ARE the value; the rest carry
 * well-formed JSON escapes (the strict route validated the string
 * body), so the native JSON parser unescapes them. */
function unescapeJson(raw) {
  return raw.indexOf("\\") === -1 ? raw : JSON.parse(`"${raw}"`);
}

function cstr(mod, s) {
  const cap = s.length * 3 + 1;
  const ptr = heapAlloc(mod, cap);
  // the heap view is fetched AFTER the malloc (it may grow the memory,
  // and the heap views re-bind on growth)
  const u8 = mod.HEAPU8;
  const { written } = encoder.encodeInto(s, u8.subarray(ptr, ptr + cap));
  u8[ptr + written] = 0; // the NUL the old crossing wrote after the span
  return [ptr, written];
}

/** malloc on the module's heap, refusing the NULL an exhausted heap
 * answers (writing an input through address 0 would corrupt the wasm
 * stack bottom instead of failing). */
function heapAlloc(mod, bytes) {
  const ptr = mod._malloc(bytes);
  if (ptr === 0) {
    throw new RangeError(
      `yeptris: the input needs a ${bytes}-byte wasm heap span and the ` +
        "heap is exhausted — split the document");
  }
  return ptr;
}

function freeCstr(mod, ptr) {
  mod._yeptris_wasm_free(ptr);
}

// The transient small-document TEXT arena (yeptris-ts#2013): the hot
// text doors encode into ONE module-owned heap span (grown once through
// yeptris_wasm_text_input_reserve) instead of paying a malloc + free
// crossing per call; the reused span also skips the per-call subarray
// view. A face that keeps two inputs live at once (serializeJson's
// pretty indent) still takes the malloc door for its second input, and
// above TEXT_IN_MAX the malloc door stays — a large document is never
// retained by the module. The arena is independent of the tape's input
// arena, so a live tape's borrowed source can never be clobbered here.
const TEXT_IN_MAX = 16384;
let textArena = { mod: null, ptr: 0, cap: 0, u8: null, view: null };

/** Encodes `s` into the text arena when it fits, answering the triplet
 * [ptr, len, owned]; owned = false means the arena (never freed through
 * freeCstr), true the malloc door (the caller frees). Anything that is
 * not a string — or larger than TEXT_IN_MAX, or a dist that predates
 * the arena export — rides the malloc door unchanged. */
function textIn(mod, s) {
  const reserve = mod._yeptris_wasm_text_input_reserve;
  if (typeof s === "string" && typeof reserve === "function") {
    const need = s.length * 3 + 1;
    if (need <= TEXT_IN_MAX) {
      let a = textArena;
      if (a.mod !== mod || a.cap < need) {
        // grow the arena by ONE crossing; a refused reservation falls
        // back to the malloc door, which owns the heap-exhaustion error
        const cap = Math.max(need, 1024);
        const ptr = reserve(cap);
        a = ptr !== 0 ? (textArena = { mod, ptr, cap, u8: null, view: null }) : null;
      }
      if (a !== null) {
        const u8 = mod.HEAPU8;
        let view = a.view;
        if (a.u8 !== u8 || view === null) {
          // the heap views re-bind on growth: re-derive the cached span
          view = a.view = u8.subarray(a.ptr, a.ptr + a.cap);
          a.u8 = u8;
        }
        const { written } = encoder.encodeInto(s, view);
        u8[a.ptr + written] = 0;
        return [a.ptr, written, false];
      }
    }
  }
  const [ptr, len] = cstr(mod, s);
  return [ptr, len, true];
}

function freeIn(mod, ptr, owned) {
  if (owned) {
    freeCstr(mod, ptr);
  }
}

class YamlError extends Error {
  constructor(message, line, column) {
    super(line ? `${message} (line ${line}, column ${column})` : message);
    this.name = "YamlError";
    this.line = line;
    this.column = column;
  }
}

/** Raised by load/loadAll when the input PARSES but the schema walk
 * (schema: / jsonSchema:) produced diagnostics. Carries the whole
 * report as `diagnostics` — never first-fail, never a raw pointer.
 * Not a YamlError: the input is well-formed (the same split the
 * ruby/py faces draw between their parse errors and
 * Validation::Error / ValidationError). */
export class ValidationError extends Error {
  constructor(diagnostics) {
    const first = diagnostics[0];
    const detail = first
      ? `${first.keyword} at ${first.pointer || "(root)"}: ${first.message}`
      : "no diagnostics";
    super(`validation failed (${diagnostics.length} diagnostics): ${detail}`);
    this.name = "ValidationError";
    this.diagnostics = diagnostics;
  }
}

function run(mod, fn, input, ...args) {
  const [ptr, len, owned] = textIn(mod, input);
  try {
    // len is the UTF-8 byte count: input.length counts UTF-16 code
    // units, which is strictly shorter than the wire bytes for any
    // non-ASCII text (é is 1 unit / 2 bytes) — every such document
    // parsed truncated
    const st = fn(ptr, len, ...args);
    if (st !== 0) {
      const msg = mod.UTF8ToString(mod._yeptris_wasm_last_error());
      throw new YamlError(
        msg,
        mod._yeptris_wasm_last_error_line(),
        mod._yeptris_wasm_last_error_column());
    }
    return decodeOut(mod);
  } finally {
    freeIn(mod, ptr, owned);
    // the C side mallocs the output per call and nothing else freed
    // it — without this a long-running process grows the wasm heap by
    // one output per call
    mod._yeptris_wasm_out_free();
  }
}

let cached = null;

async function mod() {
  if (cached) return cached;
  const factory = (await import("../dist/yeptris.mjs")).default;
  const m = await factory();
  // Fail loudly on a stale or truncated dist: a module missing the
  // engine's exports would otherwise answer every call with empty
  // strings and consumed bytes at microsecond speed (yeptris-ts#4 —
  // the published 0.1.0 measured 121k loads/s on 205 KB, i.e. no
  // parse at all).
  for (const fn of [
    "_yeptris_wasm_load",
    "_yeptris_wasm_load_all",
    "_yeptris_wasm_json_compact",
    "_yeptris_wasm_dump",
    "_yeptris_wasm_dump_ex",
    "_yeptris_wasm_dump_block",
    "_yeptris_wasm_events",
    "_yeptris_wasm_event_records",
    "_yeptris_wasm_event_count",
    "_yeptris_wasm_event_arena",
    "_yeptris_wasm_event_arena_len",
    "_yeptris_wasm_events_free",
    "_yeptris_wasm_each_open",
    "_yeptris_wasm_each_next",
    "_yeptris_wasm_each_frame",
    "_yeptris_wasm_each_index",
    "_yeptris_wasm_each_close",
    "_yeptris_wasm_validate",
    "_yeptris_wasm_json_schema_validate",
    "_yeptris_wasm_schema_compile",
    "_yeptris_wasm_schema_validate",
    "_yeptris_wasm_schema_free",
    "_yeptris_wasm_plan_compile",
    "_yeptris_wasm_plan_column_count",
    "_yeptris_wasm_plan_free",
    "_yeptris_wasm_plan_walk",
    "_yeptris_wasm_plan_seq",
    "_yeptris_wasm_plan_rows",
    "_yeptris_wasm_plan_kind",
    "_yeptris_wasm_plan_ints",
    "_yeptris_wasm_plan_floats",
    "_yeptris_wasm_plan_strs",
    "_yeptris_wasm_plan_nulls",
    "_yeptris_wasm_plan_walk_free",
    "_yeptris_wasm_tape_parse",
    "_yeptris_wasm_tape_seq",
    "_yeptris_wasm_tape_count",
    "_yeptris_wasm_tape_columns",
    "_yeptris_wasm_tape_kinds",
    "_yeptris_wasm_tape_offs",
    "_yeptris_wasm_tape_lens",
    "_yeptris_wasm_tape_convert",
    "_yeptris_wasm_tape_free",
    "_yeptris_wasm_out",
    "_yeptris_wasm_out_len",
    "_yeptris_wasm_out_free",
    "_yeptris_wasm_last_error",
    "_yeptris_wasm_free",
    "_malloc",
  ]) {
    if (typeof m[fn] !== "function") {
      throw new Error(
        `yeptris: dist/yeptris.mjs is missing the wasm export ${fn} — ` +
          "rebuild with build.sh (stale or mismatched artifact)",
      );
    }
  }
  cached = m;
  // One-time warm-up of the hot JSON doors (yeptris-ts#2013): a fresh
  // V8 module runs the JS wrappers in the interpreter and the wasm in
  // Liftoff, so the first calls of a process price 5-10x the steady
  // state. Running the hot doors here — inside the lazy init every
  // async door already pays on its first call — puts the wrapper
  // functions and the engine parse into their optimized tiers before
  // the caller's first real call: measured ~3.5x on the tape face and
  // ~2x on the DOM faces of a cold process, for a one-time ~4-17 ms
  // of init CPU (the V8 tier compilation a cold process otherwise
  // pays during its first timed calls). A stale dist lacking a face
  // throws in its probe; the warm-up swallows it (the face's own
  // call-time refusal is its contract).
  try {
    const warmDoc = '{"a":[1,2,3],"b":"x","c":true}';
    for (let i = 0; i < 600; i++) {
      const t = parseJsonTapeCore(m, warmDoc);
      t.columns();
      t.free();
    }
    if (typeof m._yeptris_wasm_json_load === "function" &&
        typeof m._yeptris_wasm_json_dump === "function") {
      for (let i = 0; i < 300; i++) {
        serializeJsonCore(m, parseJsonCore(m, warmDoc));
      }
    }
  } catch (e) {
    // a stale dist's missing export is refused at the face's own call
  }
  return cached;
}

/** Initialize the wasm module (idempotent). The async forms call this
 * on demand; calling it first is what unlocks the Sync forms
 * (loadSync/dumpSync/validateSync/...), which run synchronously
 * against the same module instance. */
export async function init() {
  await mod();
}

/** The module this package caches, when an async call (or init())
 * has already initialized it; undefined before that. The Sync forms
 * exist for the initialized posture only — they refuse to lazily
 * import (that door is async by nature). */
function requireMod(who) {
  if (!cached) {
    throw new Error(
      `yeptris: ${who} needs an initialized module — await init() first ` +
        "(the async forms initialize on demand)",
    );
  }
  return cached;
}

// ---- the validate face (validate.h) ------------------------------------
//
// The engine's three doors, all fused parse+validate over the same
// front door load uses (encodings, BOM, every document of a stream):
// the SCHEMA-FAMILY walk (yeptris_validate — the YeptrisSchema kind
// rides as a parameter), the one-shot JSON SCHEMA walk (draft 2020-12
// subset), and the COMPILED economy (yeptris_schema_compile: parse
// the schema once, validate many streams). The engine carries NO kind
// on the compile door — a compiled handle is a JSON-Schema document
// by validate.h's contract; the family-kind selection lives on the
// validate door, spelled exactly as the C surface spells it.
//
// Diagnostics cross as data: the whole report drains as one JSON
// array of raw records (code/path/message/line/col/offset) and is
// mapped here into plain objects. The code -> keyword table is
// binding-owned (the same law the ruby/py faces follow); `path` is
// the JSON-pointer split into ~0/~1-unescaped segments, `pointer` its
// raw string form.

// YeptrisDiagCode -> the spec-spelled keyword (validate.h). The
// 2020-12 walk's codes name their JSON Schema keyword; the
// schema-family walk's codes name the violated YAML rule. Values are
// ABI-pinned (validate.h, appending-only).
const DIAG_KEYWORDS = {
  0: "none",
  1: "tag", // explicit tag contradicts content
  2: "keyType", // json12: a mapping key is not a string
  3: "jsonType", // json12: plain scalar matches no JSON production
  4: "duplicateKey",
  5: "type",
  6: "required",
  7: "enum",
  8: "const",
  9: "pattern",
  10: "minimum",
  11: "maximum",
  12: "exclusiveMinimum",
  13: "exclusiveMaximum",
  14: "minLength",
  15: "maxLength",
  16: "minItems",
  17: "maxItems",
  18: "uniqueItems",
  19: "additionalProperties",
  20: "anyOf",
  21: "oneOf",
  22: "not",
  23: "$ref",
  24: "false",
  25: "depth",
  26: "limit",
  27: "multipleOf",
  28: "minProperties",
  29: "maxProperties",
  30: "contains",
  31: "minContains",
  32: "maxContains",
  33: "dependentRequired",
};

// YeptrisStatus values that carry a report in the wasm out-buffer:
// 0 = valid (an empty report is a valid answer), 9 =
// YEPTRIS_ERROR_SCHEMA (invalid: drain the diagnostics). Anything
// else is a call failure (the parse itself failed).
const ST_OK = 0;
const ST_SCHEMA_ERROR = 9;

/** '/a/b/0' -> ['a', 'b', '0'], with ~1 and ~0 unescaped; '' (the
 * root) -> []. */
function pointerSegments(raw) {
  if (typeof raw !== "string" || raw.length === 0) return [];
  return raw
    .split("/")
    .slice(1)
    .map((s) => s.replaceAll("~1", "/").replaceAll("~0", "~"));
}

function toDiagnostic(raw) {
  return {
    code: raw.code,
    keyword: DIAG_KEYWORDS[raw.code] ?? `unknown-${raw.code}`,
    path: pointerSegments(raw.path),
    pointer: raw.path,
    message: raw.message,
    line: raw.line, // 1-based; 0 = unknown (unpositioned scalars)
    col: raw.col,
    offset: raw.offset,
  };
}

function drainReport(mod, st) {
  const raw = JSON.parse(decodeOut(mod));
  return raw.map(toDiagnostic);
}

function failFrom(mod) {
  return new YamlError(
    mod.UTF8ToString(mod._yeptris_wasm_last_error()),
    mod._yeptris_wasm_last_error_line(),
    mod._yeptris_wasm_last_error_column());
}

function runFamilyValidate(mod, input, kind) {
  const [ptr, len] = cstr(mod, input);
  try {
    const st = mod._yeptris_wasm_validate(ptr, len, kind);
    if (st === ST_OK || st === ST_SCHEMA_ERROR) return drainReport(mod, st);
    throw failFrom(mod);
  } finally {
    freeCstr(mod, ptr);
    mod._yeptris_wasm_out_free();
  }
}

function runJsonSchemaValidate(mod, schemaBytes, input) {
  const [sptr, slen] = cstr(mod, schemaBytes);
  let ptr, len;
  try {
    [ptr, len] = cstr(mod, input);
  } catch (err) {
    // the input's heapAlloc refused: release the schema span before
    // propagating (a throw between the two cstr calls used to leak it)
    freeCstr(mod, sptr);
    throw err;
  }
  try {
    const st = mod._yeptris_wasm_json_schema_validate(sptr, slen, ptr, len);
    if (st === ST_OK || st === ST_SCHEMA_ERROR) return drainReport(mod, st);
    throw failFrom(mod);
  } finally {
    freeCstr(mod, sptr);
    freeCstr(mod, ptr);
    mod._yeptris_wasm_out_free();
  }
}

function runCompiledValidate(mod, handle, input) {
  const [ptr, len] = cstr(mod, input);
  try {
    const st = mod._yeptris_wasm_schema_validate(handle, ptr, len);
    if (st === ST_OK || st === ST_SCHEMA_ERROR) return drainReport(mod, st);
    throw failFrom(mod);
  } finally {
    freeCstr(mod, ptr);
    mod._yeptris_wasm_out_free();
  }
}

/** A COMPILED JSON Schema (the compiled economy): the schema parses
 * once — its DOM and pattern programs retained behind one handle —
 * and validates MANY instance streams. Build with compileSchema();
 * direct construction is refused. After free() the handle is dead:
 * reuse throws, double-free is a no-op (the engine frees NULL as a
 * documented no-op; the flag makes the JS door idempotent). */
export class Schema {
  /** @private — produced by compileSchema() only */
  constructor() {
    throw new TypeError(
      "yeptris: build schemas with compileSchema(), not new Schema()");
  }

  static _take(mod, handle) {
    const s = Object.create(Schema.prototype);
    s._mod = mod; // the module the handle lives in (compile ran => initialized)
    s._handle = handle;
    s._freed = false;
    return s;
  }

  /** True once free() ran. */
  get freed() {
    return this._freed;
  }

  _requireAlive(who) {
    if (this._freed) {
      throw new Error(
        `yeptris: the schema handle is freed — ${who} on a freed schema ` +
          "is refused (compile a fresh one with compileSchema())");
    }
  }

  /** Every diagnostic across every document of `input` ([] when
   * valid). Same contract as validate(). Synchronous: the handle only
   * exists once the module is initialized. */
  validate(input) {
    this._requireAlive("validate");
    return runCompiledValidate(this._mod, this._handle, input);
  }

  /** True when validate() answers no diagnostics. */
  isValid(input) {
    return this.validate(input).length === 0;
  }

  /** Frees the handle and everything it owns in one call. Idempotent;
   * afterwards the handle is dead (reuse throws, never segfaults). */
  free() {
    if (this._freed) return;
    this._freed = true;
    this._mod._yeptris_wasm_schema_free(this._handle);
    this._handle = 0;
  }
}

// The options door: schema: "core" | "json" (the YAML 1.2 family
// walk — js-yaml's load(str, { schema }) analog) | a compiled Schema;
// jsonSchema: object | string (the JSON Schema 2020-12 walk); collect:
// load-only (load answers { document, diagnostics } instead of
// raising). Strictness law (the dump precedent): unknown options are
// rejected, never silently ignored.
function parseValidateOptions(options, who, allowCollect) {
  if (options === undefined || options === null) {
    return { door: "family", kind: 0, collect: false }; // core_12, the engine default
  }
  if (typeof options !== "object") {
    throw new TypeError(`yeptris: ${who} options must be an object`);
  }
  const KEYS = new Set(["schema", "jsonSchema", "collect"]);
  for (const key of Object.keys(options)) {
    if (!KEYS.has(key)) {
      throw new TypeError(
        `yeptris: ${who} option "${key}" is not supported ` +
          `(the surface is schema + jsonSchema${allowCollect ? " + collect" : ""})`);
    }
  }
  let collect = false;
  if (options.collect !== undefined) {
    if (typeof options.collect !== "boolean") {
      throw new TypeError(`yeptris: ${who} option collect must be a boolean`);
    }
    if (!allowCollect) {
      throw new TypeError(
        `yeptris: ${who} takes no collect option — collect rides load() ` +
          "(loadAll validates the whole stream and returns documents)");
    }
    collect = options.collect;
  }
  let schema = options.schema;
  if (schema !== undefined && schema !== null) {
    if (typeof schema === "string") {
      if (schema !== "core" && schema !== "json") {
        throw new TypeError(
          `yeptris: ${who} option schema must be "core", "json", or a ` +
            `compiled Schema (got ${JSON.stringify(schema)})`);
      }
    } else if (!(schema instanceof Schema)) {
      throw new TypeError(
        `yeptris: ${who} option schema must be "core", "json", or a ` +
          "compiled Schema (got " + typeof schema + ")");
    }
  }
  let jsonSchema = options.jsonSchema;
  if (jsonSchema !== undefined && jsonSchema !== null) {
    if (typeof jsonSchema !== "string" && typeof jsonSchema !== "object") {
      throw new TypeError(
        `yeptris: ${who} option jsonSchema must be an object or a string ` +
          "(the schema document)");
    }
    if (jsonSchema instanceof Schema) {
      throw new TypeError(
        `yeptris: ${who}: a compiled Schema rides schema:, not jsonSchema: ` +
          "(jsonSchema takes the schema document itself)");
    }
  }
  if (jsonSchema !== undefined && jsonSchema !== null && schema !== undefined && schema !== null) {
    // the two doors are alternatives, not layers: a caller passing both
    // is one edit away from the door they meant, so refuse instead of
    // silently picking one (the dump precedent)
    throw new TypeError(
      `yeptris: ${who}: pass the compiled schema as schema: OR the ` +
        "schema document as jsonSchema: — not both");
  }
  if (jsonSchema !== undefined && jsonSchema !== null) {
    const bytes = typeof jsonSchema === "string" ? jsonSchema : JSON.stringify(jsonSchema);
    return { door: "json", schemaBytes: bytes, collect, armed: true };
  }
  if (schema instanceof Schema) {
    return { door: "handle", handle: schema, collect, armed: true };
  }
  if (schema !== undefined && schema !== null) {
    const kind = schema === "json" ? 2 : 0; // YEPTRIS_SCHEMA_12_JSON / _12_CORE
    return { door: "family", kind, collect, armed: true };
  }
  if (collect) {
    throw new TypeError(
      `yeptris: ${who}: collect requires a schema — pass schema: or jsonSchema: ` +
        "(collect:true without a gate has nothing to collect)");
  }
  return { door: "family", kind: 0, collect: false, armed: false };
}

function validateWithOptions(mod, input, vo) {
  if (vo.door === "handle") return vo.handle.validate(input);
  if (vo.door === "json") {
    return runJsonSchemaValidate(mod, vo.schemaBytes, input);
  }
  return runFamilyValidate(mod, input, vo.kind);
}

/** Validate a YAML stream, answering the WHOLE report: every
 * diagnostic, in engine order ([] when valid). Each diagnostic:
 * `{ code, keyword, path, pointer, message, line, col, offset }` —
 * `path` is the JSON-pointer instance path split into ~0/~1-unescaped
 * segments ([] at the root), `pointer` its raw string form, `line`/
 * `col` the offending node's 1-based mark (0 = unknown: scalars whose
 * bytes the DOM owns have no input position; the path still
 * identifies them).
 *
 * options picks the walk (js-yaml parity names):
 *   schema: "core" (default) — explicit-tag consistency + canonical-
 *     form key uniqueness; "json" — the spec 10.2 JSON productions
 *     (every plain scalar a JSON type, string mapping keys);
 *   schema: a compiled Schema (compileSchema()) — validate against
 *     the retained model;
 *   jsonSchema: object | string — the JSON Schema draft 2020-12 walk
 *     (the engine's keyword subset; unknown keywords are ignored).
 * The doors are alternatives: passing schema AND jsonSchema throws
 * TypeError (pick the door you meant — nothing is silently dropped).
 * A stream that does not parse throws YamlError; a $ref that resolves
 * nowhere is a diagnostic, not an exception. */
export async function validate(input, options) {
  const m = await mod();
  return validateWithOptions(m, input, parseValidateOptions(options, "validate", false));
}

/** True when validate() answers no diagnostics. */
export async function isValid(input, options) {
  return (await validate(input, options)).length === 0;
}

/** Compile a JSON Schema document (object or string; JSON is YAML
 * flow, so a YAML-shaped mapping schema compiles too) into a
 * reusable Schema handle — parse ONCE, validate many. Throws
 * TypeError for empty/absent schema bytes and YamlError (with the
 * engine's message) for bytes that do not parse. */
export async function compileSchema(jsonSchema) {
  const m = await mod();
  return compileSchemaCore(m, jsonSchema);
}

function compileSchemaCore(mod, jsonSchema) {
  if (jsonSchema === undefined || jsonSchema === null) {
    throw new TypeError("yeptris: schema bytes are required");
  }
  const bytes = typeof jsonSchema === "string"
    ? jsonSchema
    : JSON.stringify(jsonSchema);
  if (bytes.length === 0) {
    throw new TypeError("yeptris: schema bytes hold no document");
  }
  const [ptr, len] = cstr(mod, bytes);
  let handle;
  try {
    handle = mod._yeptris_wasm_schema_compile(ptr, len);
  } finally {
    freeCstr(mod, ptr);
  }
  if (handle === 0) {
    throw failFrom(mod); // the engine's why rides last_error
  }
  return Schema._take(mod, handle);
}

// ---- the tolerant stream walk (parse.h's stream iterator) ---------------
//
// loadAll is all-or-nothing: one bad document fails the whole stream.
// The engine's stream iterator (leptris/yeptris#921) walks document by
// document: a parse-class failure is ONE failed item carrying the
// failed document's OWN line/column, and the walk RESUMES at the next
// line-start marker — the valid documents after a bad one are kept.
// The stream-fatal classes (memory/encoding) end the walk after their
// item; an unrecoverable tail ends it.
//
// Across the wasm boundary the walk is RETAINED state (like the
// recorder above): open copies the feed into the heap (the engine
// iterator only borrows its buffer until free), every next() advances
// one step, close frees both. The step answer crosses through the
// g_out discipline: frame() says whether the last successful step
// published a document JSON, index() says which stream position it
// consumed (failures consume an index too — the yield order is the
// stream's). Each document serializes through the same serialize_json
// door load uses, so a frame's value is load's value by construction.
//
// The JS shape is the rs face's: an iterator of result objects —
// `{ document, index }` for a valid document, `{ error, index }` for
// a failed one. The engine default (schema 1.2 core) rides as-is;
// the options door (schema/max_depth — ruby/py parity) fills the
// engine's parse-options struct through the shim's open params.

const ST_MEMORY = 2; // YEPTRIS_ERROR_MEMORY — stream-fatal
const ST_ENCODING = 4; // YEPTRIS_ERROR_ENCODING — stream-fatal

// eachDocument's options door (the engine's YeptrisParseOptions, the
// ruby `each_document(yaml, schema:, max_depth:)` / py
// `each_document(yaml, schema=, max_depth=)` parity): `schema` is the
// resolver family every frame types its plain scalars through (the
// parse resolver's kind, spelled the js-yaml parity way this face
// already uses for validate/load — "core" the 1.2 core default,
// "json" the spec 10.2 JSON resolver), `max_depth` caps per-frame
// nesting (0 = the library default; a frame past the cap fails as
// that frame's error item and the walk continues at the next marker).
// The compiled/JSON-Schema doors have no seat on the walk — the
// iterator carries a resolver KIND, not a schema document; those
// doors ride validate/load. Strictness law (the dump precedent):
// unknown or mistyped keys are rejected, never silently ignored.
// With no options the shim keeps its NULL ride — the engine defaults,
// the face's shipped v1 contract — byte-identical to the pre-door era.
function parseEachOptions(options, who) {
  if (options === undefined || options === null) {
    return { kind: -1, maxDepth: 0 }; // -1: the shim's NULL-opts ride
  }
  if (typeof options !== "object") {
    throw new TypeError(`yeptris: ${who} options must be an object`);
  }
  const KEYS = new Set(["schema", "max_depth"]);
  for (const key of Object.keys(options)) {
    if (!KEYS.has(key)) {
      throw new TypeError(
        `yeptris: ${who} option "${key}" is not supported ` +
          "(the surface is schema + max_depth)");
    }
  }
  let kind = 0; // an options object arms the door: the 1.2 core family
  if (options.schema !== undefined && options.schema !== null) {
    if (options.schema instanceof Schema) {
      throw new TypeError(
        `yeptris: ${who}: a compiled Schema rides validate()/load(), ` +
          "not the walk — the iterator takes the resolver kind " +
          '(schema: "core" | "json")');
    }
    if (typeof options.schema !== "string" ||
        (options.schema !== "core" && options.schema !== "json")) {
      throw new TypeError(
        `yeptris: ${who} option schema must be "core" or "json" (got ` +
          JSON.stringify(options.schema) + ")");
    }
    kind = options.schema === "json" ? 2 : 0; // YEPTRIS_SCHEMA_12_JSON / _12_CORE
  }
  let maxDepth = 0;
  if (options.max_depth !== undefined && options.max_depth !== null) {
    const d = options.max_depth;
    if (typeof d !== "number" || !Number.isInteger(d) || d < 0) {
      throw new TypeError(
        `yeptris: ${who} option max_depth must be a non-negative integer ` +
          "(0 rides the library default)");
    }
    maxDepth = d;
  }
  return { kind, maxDepth };
}

function eachDocumentCore(mod, yaml, vo) {
  return (function* () {
    const [ptr, len] = cstr(mod, yaml);
    try {
      // The capability probe: the door rides a NEW export (the v1
      // open's 2-param wasm ABI stays frozen — this surface's ABI is
      // append-only), so a dist built before the door simply lacks
      // it. The probe is the missing-export check's own idiom, and it
      // gates the DOOR ONLY: the no-options walk is the v1 contract
      // and rides either era unchanged. Without the probe wasm would
      // never even see the call — the export isn't there to call —
      // and the options would have no seat at all; with it, a stale
      // dist is refused loudly instead of pretending.
      let openSt;
      if (vo.kind >= 0) {
        const openEx = mod._yeptris_wasm_each_open_ex;
        if (typeof openEx !== "function") {
          throw new Error(
            "yeptris: the eachDocument options door needs a dist rebuilt " +
              "with build.sh — the loaded wasm predates the options era " +
              "(stale artifact)",
          );
        }
        openSt = openEx(ptr, len, vo.kind, vo.maxDepth);
      } else {
        openSt = mod._yeptris_wasm_each_open(ptr, len);
      }
      if (openSt !== 0) {
        throw failFrom(mod);
      }
      for (;;) {
        const st = mod._yeptris_wasm_each_next();
        const index = mod._yeptris_wasm_each_index();
        if (st === 0) {
          if (mod._yeptris_wasm_each_frame() === 0) {
            return; // the stream is over
          }
          const document = JSON.parse(decodeOut(mod));
          yield { document, index, error: undefined };
        } else {
          yield {
            document: undefined,
            index,
            error: new YamlError(
              mod.UTF8ToString(mod._yeptris_wasm_last_error()),
              mod._yeptris_wasm_last_error_line(),
              mod._yeptris_wasm_last_error_column()),
          };
          if (st === ST_MEMORY || st === ST_ENCODING) {
            return; // stream-fatal: the iterator is done
          }
        }
      }
    } finally {
      mod._yeptris_wasm_out_free(); // idempotent (frees NULL = no-op)
      mod._yeptris_wasm_each_close();
    }
  })();
}

/** Walk a multi-document stream one document at a time, TOLERANTLY
 * (the engine's stream iterator): yields one result per document in
 * stream order —
 *
 *   { document: value, index: 0, error: undefined } // a valid document
 *   { document: undefined, index: 1, error: YamlError } // a failed one
 *
 * A parse-class failure carries the failed document's OWN line/column
 * and its 0-based stream index, and the walk CONTINUES at the next
 * `---` line-start marker — the valid documents after a bad one are
 * kept (parse()/loadAll would fail the whole stream instead). The
 * stream-fatal classes (memory/encoding) yield their item and end the
 * walk; an unrecoverable tail ends it. Lazy: nothing parses until
 * iteration starts. Documents materialize through load's serialize
 * door, so each frame's value is load's value by construction.
 *
 * options (the engine's parse options — ruby/py parity): schema —
 * the resolver family every frame types through, "core" (default) or
 * "json"; max_depth — the per-frame nesting cap, 0 = the library
 * default (a frame past the cap fails as that frame's item and the
 * walk continues). Unknown or mistyped options throw TypeError.
 *
 * input (yeptris-ts#101): a string rides the one-shot walk above
 * unchanged; bytes (Uint8Array/Buffer/ArrayBuffer/view) ride as a
 * one-chunk stream; a WHATWG ReadableStream of Uint8Array/string
 * chunks, or any (async) iterable of them, is parsed CHUNK BY CHUNK
 * over the recorder's chunked feed — the whole stream is never
 * buffered (the window holds the current document only) and a
 * document is yielded the moment its boundary is sealed. The items,
 * indices and options are the same on both doors; the same error
 * class carries the position. Documents materialize through the
 * engine's stream iterator (load's serialize door), so a stream's
 * documents equal the one-shot stream's by construction. */
export async function* eachDocument(yaml, options) {
  const m = await mod();
  const vo = parseEachOptions(options, "eachDocument");
  const kind = inputKind(yaml, "eachDocument");
  if (kind === "text") {
    yield* eachDocumentCore(m, yaml, vo);
    return;
  }
  streamProbe(m, "eachDocument");
  const chunks = kind === "bytes" ? singleChunk(toChunkBytes(yaml, "eachDocument"))
                                  : inputChunks(yaml, "eachDocument");
  yield* streamWalk(m, chunks, vo, "eachDocument");
}

/** eachDocument's Sync twin: a sync generator over an initialized
 * module (await init() first). Takes the same options door. */
export function eachDocumentSync(yaml, options) {
  return eachDocumentCore(
    requireMod("eachDocumentSync"),
    yaml,
    parseEachOptions(options, "eachDocumentSync"),
  );
}

// ---- load/dump cores (shared by the async and Sync forms) --------------

// ---- JSON text in: the native floor (#86 item 1) --------------------------
//
// JSON is a subset of YAML 1.2, so load(json) has to answer the tree
// JSON.parse answers — and no route through the wasm boundary can
// answer it faster than V8's own parser. Measured on the 2.3 MB audit
// fixture (process CPU time, load ~90): the engine's strict parse
// alone is 2.8 ms and the input crossing 2.4 ms, while a JS-side
// materializer over the tape columns needs ~13 ms just to slice its
// 200k strings — against 9.6-13 ms for ALL of JSON.parse (V8 builds
// each string AND its property in ~48 ns). The double pass 0.6.110
// paid instead (DOM parse + serialize_json 27.7 ms, UTF8ToString
// 7 ms, JSON.parse 11.5 ms) sat at 0.33x; the small document paid
// 7 us for the DOM route alone (the strict tape parse: 0.4 us).
//
// So strict-JSON text answers through JSON.parse itself: the parse IS
// the probe — one native call, nothing added on the fast path.
// Everything it refuses is not JSON, and rides the engine route
// unchanged with the engine's own error. A ~30 ns head screen keeps
// YAML documents out of the throw path (a SyntaxError capture costs
// microseconds — a sixth of the small YAML load).
//
// What moves against 0.6.110 on strict-JSON input, each TOWARD the
// incumbent's tree: a lone-surrogate escape ("\ud800") answers its
// string (the engine refused the document); 1e400 answers Infinity
// (0.6.110 emitted the non-JSON word `inf` and died in JSON.parse
// with a raw SyntaxError); a raw U+0085/U+2028/U+2029 inside a string
// stays that character (the YAML engine normalized it to a line
// break); nesting past the engine's 1000 cap answers the tree.

/** Can this text be a JSON document at all? JSON's first token is an
 * object, array, string, number (a "-" continues with a digit only),
 * true, false or null — the head alone settles most YAML documents
 * (`---`, `key:`, `- item`) without throwing. */
function jsonHead(s) {
  const n = s.length;
  let i = 0;
  while (i < n) {
    const c = s.charCodeAt(i);
    if (c === 32 || c === 9 || c === 10 || c === 13) {
      i++;
    } else {
      break;
    }
  }
  if (i >= n) {
    return false;
  }
  const c = s.charCodeAt(i);
  if (c === 123 || c === 91 || c === 34) {
    return true; // { [ "
  }
  if (c >= 48 && c <= 57) {
    return true; // a digit
  }
  if (c === 45) {
    const d = i + 1 < n ? s.charCodeAt(i + 1) : 0;
    return d >= 48 && d <= 57;
  }
  if (c === 116) {
    return s.startsWith("true", i);
  }
  if (c === 102) {
    return s.startsWith("false", i);
  }
  if (c === 110) {
    return s.startsWith("null", i);
  }
  return false;
}

/** The tree JSON.parse answers for `input`, or undefined when the text
 * is not strict JSON (the caller rides the engine route). JSON.parse
 * never answers undefined, so the sentinel is unambiguous. */
function jsonInputValue(input) {
  if (typeof input !== "string" || !jsonHead(input)) {
    return undefined;
  }
  try {
    return JSON.parse(input);
  } catch {
    return undefined; // not JSON: the engine decides, and names the error
  }
}

/** The document as a JavaScript value: strict-JSON text answers
 * through the native parser, everything else through the engine's
 * (compact) JSON wire — the same value either way. */
function documentValue(mod, input) {
  const native = jsonInputValue(input);
  return native !== undefined
    ? native
    : JSON.parse(run(mod, mod._yeptris_wasm_load, input));
}

function loadCore(mod, yaml, options) {
  const vo = parseValidateOptions(options, "load", true);
  if (!vo.armed) {
    return documentValue(mod, yaml);
  }
  // validate BEFORE loading (the ruby/py law): the document only
  // materializes when the walk is clean — or when collect asked for
  // both, in which case the pair answers even for a dirty walk
  const diags = validateWithOptions(mod, yaml, vo);
  if (vo.collect) {
    return { document: documentValue(mod, yaml), diagnostics: diags };
  }
  if (diags.length > 0) {
    throw new ValidationError(diags);
  }
  return documentValue(mod, yaml);
}

function loadAllCore(mod, yaml, options) {
  const vo = parseValidateOptions(options, "loadAll", false);
  if (vo.armed) {
    // whole-stream validation BEFORE the parse (the ruby/py law): one
    // walk over every document, then the materialization
    const diags = validateWithOptions(mod, yaml, vo);
    if (diags.length > 0) {
      throw new ValidationError(diags);
    }
  }
  // JSON has no document markers: a strict-JSON text is ONE document
  const native = jsonInputValue(yaml);
  if (native !== undefined) {
    return [native];
  }
  return JSON.parse(run(mod, mod._yeptris_wasm_load_all, yaml));
}

// ---- the JSON -> JSON door (yeptris-ts#86 item 3) -------------------------
//
// loadJSON answers byte-minimal JSON. For strict-JSON text the
// compaction door does it with no tree at all: the engine validates
// the strict grammar (its one truth), then one linear pass drops the
// insignificant whitespace — a document that carries none IS its own
// compact form and answers the caller's own string. The DOM route it
// replaces (parse, then a 200k-node serialize walk: 19 ms of 29 on the
// 2.3 MB fixture) answered with a padding space after every ':' and
// between every member: +9.6% bytes against JSON.stringify.
//
// Numbers and string escapes keep the document's own spelling (the
// value is identical; `1.50` stays `1.50` where a canonical re-print
// would write `1.5`). Text that is not strict JSON — or a tree past
// the strict reader's depth cap — answers through the YAML engine's
// compact render instead, with the engine's error channel.

/** yeptris_wasm_json_compact's "nothing to remove" answer. */
const JW_ALREADY_COMPACT = -1;

function loadJSONCore(mod, input) {
  const [ptr, len] = cstr(mod, input);
  try {
    const st = mod._yeptris_wasm_json_compact(ptr, len);
    if (st === 0) {
      return decodeOut(mod);
    }
    if (st === JW_ALREADY_COMPACT) {
      return input;
    }
    if (mod._yeptris_wasm_load(ptr, len) !== 0) {
      throw failFrom(mod);
    }
    return decodeOut(mod);
  } finally {
    freeCstr(mod, ptr);
    mod._yeptris_wasm_out_free(); // idempotent (frees NULL = no-op)
  }
}

// ---- the strict-JSON DOM door (yeptris-ts#103) -------------------------
//
// The wasm twin of ruby Yeptris::JSON.load / py yeptris.json.loads / rs
// yeptris::json::parse — and of their dump / dumps / serialize pair.
// load()'s strict-JSON text answers through V8's own JSON.parse (nothing
// crossing the boundary builds values faster); THIS door is the engine's
// strict route instead: yeptris_parse_json is the RFC 8259 gate
// (scan/json.c's one truth — a comment, a trailing comma, single quotes,
// NaN, a leading zero, a second document all refuse, with the violating
// byte's line/column) and the DOM door (a lazy tape or a built tree)
// the other runtimes price; the engine's JSON writer carries the tree
// back and JSON.parse materializes it — load()'s own materialization
// door. The YAML engine never runs on this lane. The generation side is
// the py binding's dumps fast route: the value crosses as JSON.stringify's
// text, the strict gate types it, and the engine's JSON writer answers
// (the json.h float printer — the json gem's shape, never V8's).

/** The capability probe (the cbor/stream precedent): the door rides NEW
 * exports, so a dist built before it lacks them — refused loudly at
 * call time, naming the way out. */
function jsonProbe(mod, who) {
  if (typeof mod._yeptris_wasm_json_load !== "function" ||
      typeof mod._yeptris_wasm_json_dump !== "function") {
    throw new Error(
      `yeptris: ${who} needs a dist rebuilt with build.sh — the loaded ` +
        "wasm predates the strict-JSON faces (stale artifact)");
  }
}

/** The gate's self-render word address (yeptris-ts#115): the shim
 * publishes [selfrender] at a fixed heap word on every json_gate call,
 * so the host reads it straight off the heap with no extra crossing
 * (the out_info pattern). 0 on a dist built before the gate export. */
let jsonGateInfo = { mod: null, addr: 0 };

function jsonGateAddr(mod) {
  const probe = mod._yeptris_wasm_json_gate_info;
  if (typeof probe !== "function") {
    return 0;
  }
  if (jsonGateInfo.mod !== mod) {
    jsonGateInfo = { mod, addr: probe() };
  }
  return jsonGateInfo.addr;
}

/** The single-pass generation memo (yeptris-ts#115): the last strict
 * parse's text and the gate's self-render verdict for it. A gate
 * acceptance proves those bytes ARE that text and that the engine's
 * compact writer reproduces them byte for byte (no backslash, no
 * float outside strings — clean UTF-8 strings copy raw); when
 * serializeJson stringifies a value to the very same text, the answer
 * is that text — no second engine parse, no writer walk, no crossing.
 * Anything else (pretty, a different or edited value, a
 * non-self-rendering document) takes the full engine path unchanged.
 * The facts are a property of the text alone, so a stale memo can
 * only miss, never lie. The same memo answers a repeated parse of
 * equal text: JS strings are immutable, so the acceptance holds and
 * only JSON.parse runs (the value stays fresh on every call). */
const jsonParseMemo = { mod: null, text: null, selfRender: false, known: false };

/** The facts scan's result bits (the shim's yeptris_wasm_scan_json_facts
 * and src/yeptris_wasm_simd.c share these values). The scan runs in
 * wasm over the encoded bytes at every size: the SIMD128 scan + the
 * crossing prices ~0.15 us on the 142-byte doc, cheaper than a JS
 * char loop (and the memo makes repeats skip it). */
const JSON_FACT_SELF = 1; // the compact writer reproduces the text
const JSON_FACT_DEEP = 2; // a container reaches the engine's 256-level cap
const JSON_FACT_ESCAPE = 4; // a backslash byte exists (engine gate decides)

/** The one wire JSON.parse refuses: a NON-FINITE number. RFC 8259 puts
 * no range on a number, so the strict gate admits `1e400` and the engine
 * holds inf — which its writer spells "inf"/"-inf" (json.h: the words no
 * JSON grammar accepts). JSON.parse answers Infinity for that text, so
 * the door repairs the bare tokens (outside string literals) with the
 * overflow that re-parses to the same values. `nan` cannot arise: JSON
 * spells no NaN and JSON.stringify writes none — refused if ever met. */
function repairNonFinite(wire) {
  let out = "";
  let i = 0;
  const n = wire.length;
  while (i < n) {
    const c = wire[i];
    if (c === '"') { // a string literal copies verbatim ("inf" is a value)
      const start = i++;
      while (i < n && wire[i] !== '"') {
        i += wire[i] === "\\" ? 2 : 1;
      }
      i++; // the closing quote
      out += wire.slice(start, i);
    } else if (c === "i" && wire.startsWith("inf", i)) {
      out += "1e400";
      i += 3;
    } else if (c === "-" && wire.startsWith("-inf", i)) {
      out += "-1e400";
      i += 4;
    } else if (c === "n" && wire.startsWith("nan", i)) {
      throw new YamlError("a NaN has no JSON spelling", 0, 0);
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** parseJson's body: the strict gate + DOM door on the engine side, the
 * value through JSON.parse on ours. The two input doors are parseJsonTape's
 * (text crosses through the one-encodeInto cstr(); UTF-8 bytes through one
 * HEAPU8.set). Throws YamlError with line/column on anything the strict
 * grammar refuses. */
function parseJsonCore(mod, data) {
  jsonProbe(mod, "parseJson");
  const isStr = typeof data === "string";
  if (isStr && jsonParseMemo.mod === mod && jsonParseMemo.text === data &&
      jsonParseMemo.known) {
    // the same-text memo (yeptris-ts#115): JS strings are immutable,
    // so a strict acceptance already settled for this text still holds
    // (=== is a pointer fast path for the same string value, a content
    // compare otherwise) — JSON.parse materializes a fresh value and
    // the verdict is not re-derived
    return JSON.parse(data);
  }
  const gate = mod._yeptris_wasm_json_gate;
  const gateAddr = typeof gate === "function" ? jsonGateAddr(mod) : 0;
  if (isStr && gateAddr !== 0) {
    // the JSON.parse-first fast lane (yeptris-ts#115): V8 materializes
    // the value anyway, and for a backslash-free string the strict
    // gate's remaining guarantees beyond JSON.parse are the 256-level
    // container cap and UTF-8 (always valid for an encoded JS string).
    // The facts scan answers the cap and the self-render verdict, so
    // a backslash-free integer/clean-string doc never crosses into the
    // engine at all. Escaped or cap-reaching documents take the engine
    // gate (the escape grammar and the pinned refusal are the engine's).
    let value;
    let parsed = true;
    try {
      value = JSON.parse(data);
    } catch {
      parsed = false; // the engine gate below owns the pinned error
    }
    if (parsed) {
      const scanFacts = mod._yeptris_wasm_json_scan_facts;
      let facts;
      if (typeof scanFacts === "function") {
        const [ptr, len, owned] = textIn(mod, data);
        try {
          facts = scanFacts(ptr, len);
        } finally {
          freeIn(mod, ptr, owned);
        }
      } else {
        facts = JSON_FACT_ESCAPE; // no scan export: the engine gate decides
      }
      if (facts === 0 || facts === JSON_FACT_SELF) {
        jsonParseMemo.mod = mod;
        jsonParseMemo.text = data;
        jsonParseMemo.selfRender = facts === JSON_FACT_SELF;
        jsonParseMemo.known = true;
        return value;
      }
      const [ptr, len, owned] = textIn(mod, data);
      try {
        if (gate(ptr, len) !== 0) {
          jsonParseMemo.known = false;
          jsonParseMemo.text = null;
          throw failFrom(mod);
        }
        jsonParseMemo.mod = mod;
        jsonParseMemo.text = data;
        jsonParseMemo.selfRender = mod.HEAPU32[gateAddr >> 2] === 1;
        jsonParseMemo.known = true;
        return value;
      } finally {
        freeIn(mod, ptr, owned);
      }
    }
  }
  const [ptr, len, owned] = isStr
    ? textIn(mod, data)
    : bytesInTextArena(mod, data, "parseJson", "JSON bytes");
  try {
    let text = isStr ? data : null;
    if (gateAddr !== 0) {
      // the strict gate without the document build (yeptris-ts#115):
      // the same RFC 8259 verdict and error text, plus the self-render
      // verdict the generation face consumes (a heap word, no crossing)
      if (gate(ptr, len) !== 0) {
        jsonParseMemo.known = false;
        jsonParseMemo.text = null;
        throw failFrom(mod);
      }
      const selfRender = mod.HEAPU32[jsonGateAddr(mod) >> 2] === 1;
      if (text === null) {
        text = decoder.decode(mod.HEAPU8.subarray(ptr, ptr + len));
      }
      try {
        const value = JSON.parse(text);
        jsonParseMemo.mod = mod;
        jsonParseMemo.text = text;
        jsonParseMemo.selfRender = selfRender;
        jsonParseMemo.known = true;
        return value;
      } catch (err) {
        if (!(err instanceof SyntaxError)) throw err;
        // the gate accepted text V8 refuses — no such input on the
        // pinned engine (belt and braces): the render route decides
      }
    }
    if (typeof mod._yeptris_wasm_json_check === "function") {
      // the strict gate's verdict, then V8 materializes the caller's
      // own text (yeptris-ts#2013): the value is the one the engine's
      // compact render materialized (the render preserves key order
      // and duplicate-key last-wins and round-trips every number to
      // the same double), without the render walk, the output buffer
      // or the decode crossing.
      if (mod._yeptris_wasm_json_check(ptr, len) !== 0) {
        throw failFrom(mod);
      }
      if (text === null) {
        text = decoder.decode(mod.HEAPU8.subarray(ptr, ptr + len));
      }
      try {
        return JSON.parse(text);
      } catch (err) {
        if (!(err instanceof SyntaxError)) throw err;
        // the gate accepted text V8 refuses — no such input on the
        // pinned engine (belt and braces): the render route decides
      }
    }
    if (mod._yeptris_wasm_json_load(ptr, len) !== 0) {
      throw failFrom(mod);
    }
    const wire = decodeOut(mod);
    try {
      return JSON.parse(wire);
    } catch (err) {
      if (err instanceof SyntaxError) {
        return JSON.parse(repairNonFinite(wire)); // the non-finite corner
      }
      throw err;
    }
  } finally {
    freeIn(mod, ptr, owned);
    mod._yeptris_wasm_out_free(); // idempotent (frees NULL = no-op)
  }
}

/** serializeJson's options door: pretty (boolean) and — with pretty — the
 * indent unit: a string (written verbatim per depth, JSON.stringify's
 * contract) or a non-negative integer (that many spaces). Unknown or
 * mistyped options throw TypeError (the dump precedent); nothing is
 * silently ignored. */
const JSON_SERIALIZE_DEFAULTS = Object.freeze({ pretty: false, indent: undefined });

function parseSerializeJsonOptions(options, who) {
  if (options === undefined || options === null) {
    return JSON_SERIALIZE_DEFAULTS;
  }
  const o = { pretty: false, indent: undefined }; // undefined = two spaces
  if (typeof options !== "object") {
    throw new TypeError(`yeptris: ${who} options must be an object`);
  }
  for (const key of Object.keys(options)) {
    if (key !== "pretty" && key !== "indent") {
      throw new TypeError(
        `yeptris: ${who} option "${key}" is not supported (the surface is pretty + indent)`);
    }
  }
  if (options.pretty !== undefined) {
    if (typeof options.pretty !== "boolean") {
      throw new TypeError(`yeptris: ${who} option pretty must be a boolean`);
    }
    o.pretty = options.pretty;
  }
  if (options.indent !== undefined) {
    if (!o.pretty) {
      throw new TypeError(`yeptris: ${who} option indent needs pretty: true`);
    }
    const n = options.indent;
    if (typeof n === "number") {
      if (!Number.isInteger(n) || n < 0) {
        throw new TypeError(
          `yeptris: ${who} option indent must be a non-negative integer or a string`);
      }
      o.indent = " ".repeat(n);
    } else if (typeof n === "string") {
      o.indent = n;
    } else {
      throw new TypeError(
        `yeptris: ${who} option indent must be a non-negative integer or a string — got ${typeof n}`);
    }
  }
  return o;
}

/** serializeJson's body: V8 draws the wire (JSON.stringify — toJSON,
 * `undefined`, BigInt and cycle semantics stay native), the strict gate
 * types it, the engine's writer answers the text. Compact by default
 * (JSON.stringify's shape, the json gem's float spellings); pretty
 * answers JSON.pretty_generate's shape. Throws YamlError when the wire
 * fails the strict gate — a lone surrogate is the one JSON.stringify
 * output it refuses (malformed JS text has no UTF-8 spelling). */
function serializeJsonCore(mod, value, options) {
  jsonProbe(mod, "serializeJson");
  const { pretty, indent } = parseSerializeJsonOptions(options, "serializeJson");
  const text = JSON.stringify(value);
  if (text === undefined) {
    throw new TypeError(
      "yeptris: serializeJson needs a JSON-serializable value — JSON.stringify answered undefined");
  }
  if (!pretty && indent === undefined &&
      jsonParseMemo.mod === mod && jsonParseMemo.text === text &&
      jsonParseMemo.selfRender) {
    // the parsed document's bytes ARE the stringified wire and the
    // engine's compact writer reproduces them byte for byte
    // (yeptris-ts#115): the serialized answer is the wire itself — no
    // second engine parse, no writer walk, no crossing
    return text;
  }
  let ind = null;
  try {
    if (indent !== undefined) {
      ind = cstr(mod, indent);
    }
    return run(mod, mod._yeptris_wasm_json_dump, text, pretty ? 1 : 0,
               ind === null ? 0 : ind[0], ind === null ? 0 : ind[1]);
  } finally {
    if (ind !== null) {
      freeCstr(mod, ind[0]);
    }
  }
}

function dumpCore(mod, json, options) {
  const text = typeof json === "string" ? json : JSON.stringify(json);
  let canonical = 0;
  let lineWidth = 0; // <= 0 rides the library default (emit.h)
  let flow = false;
  if (options !== undefined && options !== null) {
    if (typeof options !== "object") {
      throw new TypeError("yeptris: dump options must be an object");
    }
    for (const key of Object.keys(options)) {
      if (key !== "lineWidth" && key !== "canonical" && key !== "flow") {
        throw new TypeError(
          `yeptris: dump option "${key}" is not supported ` +
            `(the engine surface is flow + lineWidth + canonical)`);
      }
    }
    if (options.lineWidth !== undefined) {
      const w = options.lineWidth;
      if (typeof w !== "number" || !Number.isInteger(w) || w === 0 || w < -1) {
        throw new TypeError(
          "yeptris: dump option lineWidth must be an integer > 0 (or -1 for no folding)");
      }
      // -1 is js-yaml's "unlimited": the engine folds only past the
      // width, so the largest width IS "never fold"
      lineWidth = w === -1 ? 0x7fffffff : w;
    }
    if (options.canonical !== undefined) {
      if (typeof options.canonical !== "boolean") {
        throw new TypeError("yeptris: dump option canonical must be a boolean");
      }
      canonical = options.canonical ? 1 : 0;
    }
    if (options.flow !== undefined) {
      if (typeof options.flow !== "boolean") {
        throw new TypeError("yeptris: dump option flow must be a boolean");
      }
      flow = options.flow;
    }
  }
  // BLOCK is the default door (js-yaml's shape). flow and canonical
  // ride the fidelity door: the recorded styles of the JSON wire
  // (flow collections, double-quoted strings) and the engine's fixed
  // form respectively.
  if (flow || canonical) {
    return run(mod, mod._yeptris_wasm_dump_ex, text, canonical, lineWidth);
  }
  return run(mod, mod._yeptris_wasm_dump_block, text, lineWidth);
}

// ---- the event face (the recorder's bulk drain) ------------------------
//
// The engine ships three event models over the one parse: push (a
// callback per event), pull (a StAX cursor) and the recorder (fixed
// 44-byte records plus one copied string arena). Across the wasm
// boundary the recorder wins: the whole stream drains as TWO spans
// read straight from the heap — O(1) crossings, no per-event callback
// marshalling. The record layout is ABI-pinned (events.h, 44B) and
// this decoder is the JS mirror of the ctypes/FFI readers the
// ruby/py/rs faces use over the same bytes.

// YeptrisEventType (events.h, ABI-pinned order).
const EV_KINDS = {
  1: "stream-start",
  2: "stream-end",
  3: "document-start",
  4: "document-end",
  5: "sequence-start",
  6: "sequence-end",
  7: "mapping-start",
  8: "mapping-end",
  9: "scalar",
  10: "alias",
};

// YeptrisScalarStyle (dom.h). 0 = ANY ("no recorded style" — the empty
// document's null scalar) and spells as an ABSENT style, not a lie.
const EV_STYLES = {
  1: "plain",
  2: "single",
  3: "double",
  4: "literal",
  5: "folded",
};

// YeptrisTagId (resolve.h) — the resolver's typing verdict, spelled as
// the kind name (the same vocabulary ruby/py/rs consume).
const EV_TAG_IDS = {
  0: "str",
  1: "int",
  2: "float",
  3: "bool",
  4: "null",
  5: "timestamp",
  6: "seq",
  7: "map",
  8: "binary",
  9: "merge",
  10: "value",
  11: "custom",
};

// YEPTRIS_EF_* flag bits (events.h).
const EF_FLOW = 1; // collection in flow style
const EF_EXPLICIT = 2; // document with a --- / ... marker
const EF_IMPLICIT = 4; // plain (unquoted, un-block) scalar style

const EV_RECORD_SIZE = 44; // sizeof(YeptrisEventRecord), ABI-pinned

let utf8Decoder = null;

function decodeArena(u8, off, len) {
  if (utf8Decoder === null) {
    utf8Decoder = new TextDecoder("utf-8");
  }
  return utf8Decoder.decode(u8.subarray(off, off + len));
}

/** The recorder's bulk drain -> plain event objects (the one-shot
 * events() face and the streaming eachEvent() face share this
 * decoder: the record layout is ABI-pinned, 44 bytes). Heap views
 * fetched AFTER the call: the feed may have grown the memory, and
 * the exported views are re-bound on growth. */
function decodeEventRecords(mod, n, recs, arena) {
  const u8 = mod.HEAPU8;
  const u32 = mod.HEAPU32;
  const out = new Array(n);
  for (let i = 0; i < n; i++) {
    const base = recs + i * EV_RECORD_SIZE;
    const p = base >> 2;
    const type = u8[base];
    const flags = u8[base + 2];
    const ev = {
      type: EV_KINDS[type],
      line: u32[p + 1],
      column: u32[p + 2],
      endLine: u32[p + 3],
      endColumn: u32[p + 4],
    };
    const valueLen = u32[p + 6];
    if (valueLen !== 0) {
      ev.value = decodeArena(u8, arena + u32[p + 5], valueLen);
    }
    const anchorLen = u32[p + 8];
    if (anchorLen !== 0) {
      ev.anchor = decodeArena(u8, arena + u32[p + 7], anchorLen);
    }
    const tagLen = u32[p + 10];
    if (tagLen !== 0) {
      ev.tag = decodeArena(u8, arena + u32[p + 9], tagLen);
    }
    if (type === 9) { // scalar
      const style = u8[base + 1];
      if (style !== 0) {
        ev.style = EV_STYLES[style];
      }
      if ((flags & EF_IMPLICIT) !== 0) {
        ev.implicit = true;
      }
      ev.tagId = EV_TAG_IDS[u8[base + 3]];
    }
    if ((flags & EF_FLOW) !== 0) {
      ev.flow = true;
    }
    if ((type === 3 || type === 4) && (flags & EF_EXPLICIT) !== 0) {
      ev.explicit = true;
    }
    out[i] = ev;
  }
  return out;
}

function eventsCore(mod, yaml, options) {
  const [ptr, len] = cstr(mod, yaml);
  try {
    const st = mod._yeptris_wasm_events(ptr, len);
    if (st !== 0) {
      throw new YamlError(
        mod.UTF8ToString(mod._yeptris_wasm_last_error()),
        mod._yeptris_wasm_last_error_line(),
        mod._yeptris_wasm_last_error_column());
    }
    const n = mod._yeptris_wasm_event_count();
    const recs = mod._yeptris_wasm_event_records();
    const arena = mod._yeptris_wasm_event_arena();
    return decodeEventRecords(mod, n, recs, arena);
  } finally {
    // the drain is decoded: release the recorder (nothing retained
    // past this call — the answer left the heap as JS objects)
    mod._yeptris_wasm_events_free();
  }
}

// ---- the streaming faces (Web Streams + async iterators; yeptris-ts#101) ---
//
// The issue-101 ask: a stream must never be buffered whole, and a
// document must be yielded the moment its boundary is sealed. Two
// engine handles per stream (shim slots, so interleaved walks cannot
// clobber each other):
//
//   the RECORDER (events.h) is the SEALING ORACLE. Each chunk feeds
//   it once (yeptris_recorder_feed; final only at the stream's end);
//   the engine's resumable stepping parses every document the moment
//   its boundary arrives, and the DOCUMENT_END count in the feed's
//   drain says exactly how many documents are complete in the window
//   below. (The framer alone cannot tell a complete trailing document
//   from a partial one — at its EOF every parse finishes.) The same
//   drain is eachEvent's source: the one-shot events() bulk drain,
//   per chunk.
//
//   the FRAMER (parse.h's stream iterator) is the DOCUMENT DOOR. Per
//   batch the host copies its unconsumed window in and steps the
//   iterator once per document the recorder sealed: each step is the
//   document's JSON through load's serialize door (JSON.parse here —
//   the eachDocument(string) materialization, byte for byte), and a
//   failed step answers the failed frame's OWN line/col and resyncs
//   (the tolerant walk's law). The window then advances past the
//   step's slice — read out of the iterator's ACTIVE buffer, so a
//   NEL/LS/PS normalization copy never misaligns the host's raw
//   window.
//
// The window holds the bytes since the last consumed document
// boundary: bounded by the largest document, never the whole stream
// (the yeptris_iterparse contract). A consumer breaking out of the
// `for await` early closes the framer and the recorder in the
// generator's finally — every heap span on every path.
//
// The faces: eachDocument(input) accepts a string (the shipped
// one-shot walk, untouched), bytes (one chunk), a ReadableStream of
// Uint8Array/string chunks, or any (async) iterable of them, and
// yields the same EachDocumentResult items either way. loadAllAsync
// rides the same walk (all-or-nothing: the first failed document
// raises YamlError), loadAsync answers the first document and
// releases the stream, and eachEvent(input) is the events() iterator
// over chunks.

const EMPTY_BYTES = new Uint8Array(0);

/** The capability probe (the cbor/each_open_ex precedent): the
 * streaming faces ride NEW exports, so a dist built before the face
 * lacks them — refused loudly at call time, naming the way out. */
function streamProbe(mod, who) {
  if (typeof mod._yeptris_wasm_stream_open !== "function") {
    throw new Error(
      `yeptris: ${who} needs a dist rebuilt with build.sh — the loaded wasm ` +
        "predates the streaming faces (stale artifact)");
  }
}

/** The stream door's input kinds: "text" (a string — the one-shot
 * faces' contract), "bytes" (one buffer = a one-chunk stream), or
 * "stream" (a WHATWG ReadableStream, or any async- or sync-iterable
 * of chunks). Anything else is refused with the candidates named. */
function inputKind(input, who) {
  if (typeof input === "string") return "text";
  if (input === null || input === undefined) {
    throw new TypeError(`yeptris: ${who} needs an input — a string, bytes, or a stream`);
  }
  if (input instanceof ArrayBuffer || ArrayBuffer.isView(input)) return "bytes";
  if (typeof input.getReader === "function") return "stream";
  if (typeof input[Symbol.asyncIterator] === "function") return "stream";
  if (typeof input[Symbol.iterator] === "function") return "stream";
  throw new TypeError(
    `yeptris: ${who} takes a string, Uint8Array/ArrayBuffer bytes, a ` +
      `ReadableStream, or an (async) iterable of chunks — got ${typeof input}`);
}

/** One stream chunk as bytes: strings encode once (the text faces'
 * UTF-8 law), Buffer/Uint8Array ride as views (no copy), any other
 * ArrayBuffer view or ArrayBuffer wraps. */
function toChunkBytes(value, who) {
  if (typeof value === "string") return encoder.encode(value);
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  throw new TypeError(
    `yeptris: ${who} stream chunks must be Uint8Array/Buffer or a string — got ` +
      (value === null ? "null" : typeof value));
}

/** The chunk source over a ReadableStream or any (async) iterable.
 * Yields Uint8Array chunks; the finally releases the source (a
 * ReadableStream's reader is cancelled, an iterator's return() runs),
 * so a consumer's early break stops the producer. A source failure
 * (a read() rejection) propagates untouched — it is I/O, not a
 * YamlError. */
async function* inputChunks(input, who) {
  if (typeof input.getReader === "function") {
    const reader = input.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        yield toChunkBytes(value, who);
      }
    } finally {
      try {
        await reader.cancel();
      } catch {
        // a cancelled/errored stream's rejection is not the consumer's
        // failure to see (the walk's own error, if any, travels first)
      }
    }
  }
  const it =
    typeof input[Symbol.asyncIterator] === "function"
      ? input[Symbol.asyncIterator]()
      : input[Symbol.iterator]();
  try {
    for (;;) {
      const { done, value } = await it.next();
      if (done) return;
      yield toChunkBytes(value, who);
    }
  } finally {
    try {
      await it.return?.();
    } catch {
      // the source's own cleanup refusal does not mask the walk
    }
  }
}

/** The one-chunk source for a single buffer (a Uint8Array/Buffer,
 * ArrayBuffer, or typed view) — the bytes door of the stream faces. */
async function* singleChunk(bytes) {
  yield bytes;
}

/** The unified input door of the async load faces: a string encodes
 * to one chunk, bytes ride as one chunk, a stream is read chunk by
 * chunk. */
function streamChunks(input, who) {
  const kind = inputKind(input, who);
  if (kind === "text") return singleChunk(encoder.encode(input));
  if (kind === "bytes") return singleChunk(toChunkBytes(input, who));
  return inputChunks(input, who);
}

/** The unconsumed window of a stream: the bytes since the last
 * consumed document boundary, never the whole stream. A growable
 * window with an amortized append (capacity is the largest document's
 * high-water mark) and a free-tail consume. */
class Window {
  constructor() {
    this.buf = new Uint8Array(0);
    this.start = 0;
    this.len = 0;
  }
  view() {
    return this.buf.subarray(this.start, this.start + this.len);
  }
  append(chunk) {
    const n = chunk.length;
    if (n === 0) return;
    if (this.start + this.len + n > this.buf.length) {
      if (this.len + n <= this.start) {
        // the consumed prefix is slack: compact in place, no growth
        this.buf.copyWithin(0, this.start, this.start + this.len);
      } else {
        let cap = this.buf.length || 4096;
        while (cap < this.len + n) cap *= 2;
        const nb = new Uint8Array(cap);
        nb.set(this.buf.subarray(this.start, this.start + this.len));
        this.buf = nb;
      }
      this.start = 0;
    }
    this.buf.set(chunk, this.start + this.len);
    this.len += n;
  }
  consume(n) {
    this.start += n;
    this.len -= n;
    if (this.len === 0) this.start = 0;
  }
  replace(bytes) {
    // the framer's normalized tail (a NEL/LS/PS copy): `bytes` is a
    // view over the heap span, copied before the framer closes
    const cap = Math.max(4096, bytes.length);
    if (this.buf.length < cap) this.buf = new Uint8Array(cap);
    this.buf.set(bytes, 0);
    this.start = 0;
    this.len = bytes.length;
  }
  reset() {
    this.start = 0;
    this.len = 0;
  }
}

/** stream_iter.c's next_marker: the tolerant walk's resync point — the
 * next line-start `---`/`...` marker after the window's first line
 * (raw bytes: the recovery path's best-effort law). Answers the
 * marker's offset, or `bytes.length` when the window holds none. */
function nextMarker(bytes) {
  const len = bytes.length;
  let i = 0;
  while (i < len && bytes[i] !== 0x0a && bytes[i] !== 0x0d) i++;
  if (i < len) i++;
  let lineStart = true;
  while (i < len) {
    const ch = bytes[i];
    if (ch === 0x0a || ch === 0x0d) {
      lineStart = true;
      i++;
      continue;
    }
    if (lineStart && ch === 0x2d && i + 2 < len && bytes[i + 1] === 0x2d && bytes[i + 2] === 0x2d &&
        (i + 3 === len || bytes[i + 3] === 0x20 || bytes[i + 3] === 0x0a ||
         bytes[i + 3] === 0x0d || bytes[i + 3] === 0x09)) {
      return i;
    }
    if (lineStart && ch === 0x2e && i + 2 < len && bytes[i + 1] === 0x2e && bytes[i + 2] === 0x2e &&
        (i + 3 === len || bytes[i + 3] === 0x20 || bytes[i + 3] === 0x0a ||
         bytes[i + 3] === 0x0d || bytes[i + 3] === 0x09)) {
      return i;
    }
    lineStart = false;
    i++;
  }
  return len;
}

/** Feed one chunk span to the slot's recorder: the bytes cross into
 * the heap once (HEAPU8.set), feed, and the span frees on every path.
 * The zero-length (final) flush passes the NULL span. */
function streamFeed(mod, h, bytes, final) {
  const len = bytes.length;
  if (len === 0) {
    return mod._yeptris_wasm_stream_feed(h, 0, 0, final ? 1 : 0);
  }
  const ptr = heapAlloc(mod, len);
  try {
    mod.HEAPU8.set(bytes, ptr);
    return mod._yeptris_wasm_stream_feed(h, ptr, len, final ? 1 : 0);
  } finally {
    freeCstr(mod, ptr);
  }
}

/** The stream walk behind eachDocument(stream) / loadAllAsync /
 * loadAsync: yields EachDocumentResult items in stream order — the
 * same contract eachDocument(string) ships (a parse-class failure is
 * one item carrying the failed document's own geometry, and the walk
 * resumes at the next line-start marker; the stream-fatal classes
 * end it). `chunks` is an async iterator of Uint8Array chunks. */
async function* streamWalk(mod, chunks, vo, who) {
  streamProbe(mod, who);
  const schemaKind = vo.kind >= 0 ? vo.kind : 0;
  let h = mod._yeptris_wasm_stream_open(schemaKind);
  if (h < 0) throw failFrom(mod);
  const win = new Window();
  let sealed = 0; // documents the recorder sealed, not yet materialized
  let index = 0; // the stream-global document index
  let live = true; // the recorder is healthy
  let pendingError = false; // a feed failed and its item is not yet reported
  let resync = false; // a failure was reported; waiting for the next marker
  let framing = false; // the framer is open over the window
  let done = false;

  const frameOpen = () => {
    const bytes = win.view();
    const ptr = heapAlloc(mod, bytes.length > 0 ? bytes.length : 1);
    // the framer takes ownership of the span: it frees it on every
    // path (the tape owned-twin law) — nothing to free here
    mod.HEAPU8.set(bytes, ptr);
    const st = mod._yeptris_wasm_frame_open(h, ptr, bytes.length, vo.kind, vo.maxDepth);
    if (st !== 0) throw failFrom(mod);
    framing = true;
  };
  const frameClose = () => {
    if (framing) {
      mod._yeptris_wasm_frame_close(h);
      framing = false;
    }
  };
  /** The window advances past the last step's slice: the remaining
   * bytes copy out of the framer's ACTIVE buffer (the host's own
   * bytes, or the iterator's NEL/LS/PS-normalized copy — reading the
   * active buffer keeps the window aligned either way). */
  const advanceWindow = () => {
    const cursor = mod._yeptris_wasm_frame_cursor(h);
    const buf = mod._yeptris_wasm_frame_buffer(h);
    const blen = mod._yeptris_wasm_frame_buffer_len(h);
    if (buf === 0 || cursor > blen) {
      win.reset();
      return;
    }
    win.replace(mod.HEAPU8.subarray(buf + cursor, buf + blen));
  };
  /** A fresh recorder over the window's current start: a failed feed
   * is terminal for its recorder (one stream per recorder). */
  const rebuild = () => {
    frameClose();
    mod._yeptris_wasm_stream_close(h);
    h = mod._yeptris_wasm_stream_open(schemaKind);
    if (h < 0) throw failFrom(mod);
    live = true;
    resync = false;
  };
  /** The tolerant walk's resync (the string face's next_marker law):
   * the next line-start marker after the window's first line; the
   * remainder re-feeds a fresh recorder from there. Without a marker
   * the walk waits for more bytes (or ends, at the stream's end). */
  const resyncFrom = (final) => {
    const at = nextMarker(win.view());
    if (at >= win.len) {
      if (final) done = true;
      else resync = true;
      return;
    }
    win.consume(at);
    rebuild();
    const st = streamFeed(mod, h, win.view(), final);
    sealed += mod._yeptris_wasm_stream_sealed(h);
    if (st !== 0) {
      live = false;
      pendingError = true;
    }
  };
  /** The frame-level error item: the failed frame's own line/col (the
   * iterator's per-document status — the eachDocument(string) shape). */
  const frameError = () =>
    new YamlError(
      mod.UTF8ToString(mod._yeptris_wasm_last_error()),
      mod._yeptris_wasm_last_error_line(),
      mod._yeptris_wasm_last_error_column());

  /** The drain: materialize what the recorder sealed (the framer steps
   * one document per seal), and on a failed frame — or a failed
   * recorder feed — yield the item and resync. The framer opens over
   * the CURRENT window and closes when the drain returns: the window
   * grows with every chunk, so a framer copy never outlives a batch. */
  const drain = function* (final) {
    try {
      for (;;) {
        if (sealed > 0 || pendingError) {
          const reportPending = sealed === 0; // a failed feed's item, not a seal
          if (reportPending) pendingError = false;
          if (!framing) frameOpen();
          const st = mod._yeptris_wasm_frame_next(h);
          const frameLive = st === 0 && mod._yeptris_wasm_frame_live(h) !== 0;
          if (st === 0 && !frameLive) {
            // the framer holds no more documents than the window's
            // parsed extent: a seal divergence guard (never a loop), or
            // the end of a stream whose failed feed reported nothing
            sealed = 0;
            if (reportPending) done = true;
            return;
          }
          if (st === 0) {
            if (reportPending) {
              // the full window parses what the recorder's cut prefix
              // refused: the framer's verdict is the walk's truth, and a
              // fresh recorder re-parses the window from its new start
              advanceWindow();
              rebuild();
              if (win.len > 0) {
                const rs = streamFeed(mod, h, win.view(), final);
                sealed += mod._yeptris_wasm_stream_sealed(h);
                if (rs !== 0) {
                  live = false;
                  pendingError = true;
                }
              }
            } else {
              sealed--;
              advanceWindow();
            }
            const document = JSON.parse(decodeOut(mod));
            const itemIndex = index++;
            yield { document, index: itemIndex, error: undefined };
            continue;
          }
          // a failed frame: the item, then the tolerant resync
          sealed = 0;
          const fatal = st === ST_MEMORY || st === ST_ENCODING;
          const error = frameError();
          const itemIndex = index++;
          resyncFrom(final);
          yield { document: undefined, index: itemIndex, error };
          if (fatal) {
            done = true;
            return;
          }
          continue;
        }
        return;
      }
    } finally {
      frameClose();
    }
  };

  try {
    for await (const chunk of chunks) {
      if (resync) {
        win.append(chunk);
        resyncFrom(false);
        if (resync) continue; // no marker yet: keep reading
      } else {
        if (chunk.length === 0) continue;
        win.append(chunk);
        if (live) {
          const st = streamFeed(mod, h, chunk, false);
          sealed += mod._yeptris_wasm_stream_sealed(h);
          if (st !== 0) {
            live = false;
            pendingError = true;
          }
        }
      }
      yield* drain(false);
      if (done) return;
    }
    // the end of the stream: flush the trailing document
    if (resync) return; // the tail never found a marker: the walk ends
    if (live) {
      const st = streamFeed(mod, h, EMPTY_BYTES, true);
      sealed += mod._yeptris_wasm_stream_sealed(h);
      if (st !== 0) {
        live = false;
        pendingError = true;
      }
    }
    yield* drain(true);
  } finally {
    frameClose();
    mod._yeptris_wasm_stream_close(h);
    mod._yeptris_wasm_out_free();
  }
}

/** eachEvent's core: the recorder's bulk drain per chunk, decoded to
 * plain event objects (the events() vocabulary, one cursor per
 * chunk). A parse failure raises YamlError with the engine's
 * stream-global line/column (the recorder carries status + position).
 * The recorder's handle closes in the finally — early break included. */
async function* eachEventCore(mod, chunks) {
  const h = mod._yeptris_wasm_stream_open(0);
  if (h < 0) throw failFrom(mod);
  try {
    for await (const chunk of chunks) {
      if (chunk.length === 0) continue;
      const st = streamFeed(mod, h, chunk, false);
      yield* drainEvents(mod, h);
      if (st !== 0) throw failFrom(mod);
    }
    const st = streamFeed(mod, h, EMPTY_BYTES, true);
    yield* drainEvents(mod, h);
    if (st !== 0) throw failFrom(mod);
  } finally {
    mod._yeptris_wasm_stream_close(h);
    mod._yeptris_wasm_out_free();
  }
}

/** One feed's records -> event objects (yielded one by one so a
 * consumer's early break stops the decode mid-drain). */
function* drainEvents(mod, h) {
  const n = mod._yeptris_wasm_stream_count(h);
  if (n === 0) return;
  const recs = mod._yeptris_wasm_stream_records(h);
  const arena = mod._yeptris_wasm_stream_arena(h);
  yield* decodeEventRecords(mod, n, recs, arena);
}

/** The no-options ride for the strict async load faces: the framer's
 * NULL opts (the engine defaults) and the core recorder (the sealing
 * oracle's resolver never types a document). */
const NO_EACH_OPTIONS = { kind: -1, maxDepth: 0 };

/** Parse a YAML stream from a stream of chunks and answer EVERY
 * document as a JavaScript value, in stream order — loadAll's
 * answer over the async input door. The input is a ReadableStream of
 * Uint8Array (or string) chunks, any (async) iterable of them, a
 * single Uint8Array/ArrayBuffer/view, or a string. All-or-nothing
 * like loadAll: the first failed document raises YamlError (the
 * failed document's own line/column). The whole stream is never
 * buffered: the window holds one document at a time (bounded by the
 * largest document), and a document is yielded as soon as its
 * boundary is sealed. */
export async function loadAllAsync(input) {
  const m = await mod();
  const out = [];
  for await (const item of streamWalk(m, streamChunks(input, "loadAllAsync"), NO_EACH_OPTIONS,
                                      "loadAllAsync")) {
    if (item.error !== undefined) throw item.error;
    out.push(item.document);
  }
  return out;
}

/** Parse a YAML stream and answer its FIRST document as a JavaScript
 * value — load's streaming twin. The stream is RELEASED (cancelled /
 * returned) the moment the first document's boundary is sealed: a
 * malformed later document is never read. Same input doors as
 * loadAllAsync. An empty or comment-only stream answers undefined; a
 * malformed first document raises YamlError with its line/column. */
export async function loadAsync(input) {
  const m = await mod();
  const walk = streamWalk(m, streamChunks(input, "loadAsync"), NO_EACH_OPTIONS, "loadAsync");
  for await (const item of walk) {
    if (item.error !== undefined) throw item.error;
    return item.document;
  }
  return undefined;
}

/** Parse a YAML stream chunk by chunk and yield EVERY event as it
 * arrives — events()'s async iterator twin over the recorder's bulk
 * drain (the same normalized YamlEvent vocabulary, the same
 * absent-properties-omitted shape). Chunked input is the same input
 * door loadAllAsync takes. Events arrive as their document seals (the
 * engine's stepping parses a document at its boundary), so a
 * single-document stream yields at the end. A malformed stream
 * raises YamlError with the engine's stream-global line/column at
 * the failing chunk. Breaking out early frees the recorder. */
export async function* eachEvent(input) {
  const m = await mod();
  streamProbe(m, "eachEvent");
  yield* eachEventCore(m, streamChunks(input, "eachEvent"));
}

// ---- the plan face (plan.h; the compiled columnar walk) ----------------
//
// The query surface, the rs face's shape (yeptris-rs 0.6.78, `pub mod
// plan`): a plan compiles ONCE from a strict-JSON spec
//
//   {"kind":"seq","path":"items","children":[
//      {"name":"id","kind":"int"}, {"name":"ok","kind":"bool"}, ...]}
//
// (kind: "seq" | "map" — the rows container's shape at the root; path:
// the root mapping's key holding the rows, a string or an ARRAY of
// strings for a segmented path walked mapping by mapping; leaf kinds:
// int, float, str, bool) and applies to a parsed document in ONE C
// pass, answering typed columns. Across the wasm boundary the walk is
// RETAINED state, the events-face lifecycle: the result BORROWS the
// document (its string columns are (ptr,len) views into the
// document's regions) and the document borrows its input — walk()
// retains all three until the host has copied its answers out, then
// free() releases them (a newer walk releases an undrained one
// defensively). Every accessor COPIES from the heap; nothing
// engine-owned survives free().

// YEP_PLAN_* (plan.h) -> the leaf-kind name.
const PLAN_KINDS = {
  0: "int",
  1: "float",
  2: "str",
  3: "bool",
};

/** The columnar result of one plan walk. Produced by Plan.walk(); a
 * shim-retained answer the accessors copy from — free() releases the
 * engine state. After free() reuse throws; so does a STALE result
 * (a newer walk() replaced the retained state) — never a silent wrong
 * answer. */
export class PlanResult {
  /** @private — produced by Plan.walk() only */
  constructor() {
    throw new TypeError(
      "yeptris: walk results come from plan.walk(), not new PlanResult()");
  }

  static _take(mod, seq) {
    const r = Object.create(PlanResult.prototype);
    r._mod = mod;
    r._seq = seq; // the shim's retained-walk generation this answer is
    r._freed = false;
    return r;
  }

  /** True once free() ran. */
  get freed() {
    return this._freed;
  }

  _requireLive(who) {
    if (this._freed) {
      throw new Error(
        `yeptris: the walk result is freed — ${who} after free() is ` +
          "refused (walk again for a fresh result)");
    }
    if (this._mod._yeptris_wasm_plan_seq() !== this._seq) {
      throw new Error(
        "yeptris: stale walk result — a newer walk() replaced the " +
          "retained state; read this result's columns before walking again");
    }
  }

  /** The number of rows (one per row of the rows container). */
  get rows() {
    this._requireLive("rows");
    return this._mod._yeptris_wasm_plan_rows();
  }

  /** The leaf kind of column `col`: "int" | "float" | "str" | "bool". */
  kind(col) {
    this._requireLive("kind");
    const k = this._mod._yeptris_wasm_plan_kind(col);
    return PLAN_KINDS[k] ?? `unknown-${k}`;
  }

  /** INT column values as JS numbers. BOOL columns read through here
   * too, as 0/1 — the engine's columnar contract (the rs face's
   * `ints()`). Exact within +/-2^53 (the load()'s JSON round-trip
   * law); the engine's int64 wider than that rounds, per JS number. */
  ints(col) {
    this._requireLive("ints");
    const k = this._mod._yeptris_wasm_plan_kind(col);
    if (k !== 0 && k !== 3) {
      throw new TypeError(
        `yeptris: ints() reads int and bool columns — column ${col} is ` +
          `${PLAN_KINDS[k] ?? `unknown-${k}`}`);
    }
    const rows = this._mod._yeptris_wasm_plan_rows();
    const p = this._mod._yeptris_wasm_plan_ints(col);
    if (!p || rows === 0) {
      return [];
    }
    // views fetched AFTER the calls (the memory may have grown); the
    // int64 lane composes from the u32 pair — wasm64 views are not a
    // given across the emcc eras this surface builds on
    const u32 = this._mod.HEAPU32;
    const base = p >> 2;
    const out = new Array(rows);
    for (let i = 0; i < rows; i++) {
      const hi = u32[base + i * 2 + 1];
      let v = hi * 4294967296 + u32[base + i * 2];
      if (hi >= 2147483648) {
        v -= 18446744073709551616;
      }
      out[i] = v;
    }
    return out;
  }

  /** FLOAT column values as JS numbers (the f64 lane, copied). */
  floats(col) {
    this._requireLive("floats");
    const k = this._mod._yeptris_wasm_plan_kind(col);
    if (k !== 1) {
      throw new TypeError(
        `yeptris: floats() reads float columns — column ${col} is ` +
          `${PLAN_KINDS[k] ?? `unknown-${k}`}`);
    }
    const rows = this._mod._yeptris_wasm_plan_rows();
    const p = this._mod._yeptris_wasm_plan_floats(col);
    if (!p || rows === 0) {
      return [];
    }
    const f64 = this._mod.HEAPF64;
    const base = p >> 3;
    return Array.from(f64.subarray(base, base + rows));
  }

  /** STR column values as JS strings (the DOM leg's (ptr,len) views,
   * decoded and copied out of the heap). */
  strs(col) {
    this._requireLive("strs");
    const k = this._mod._yeptris_wasm_plan_kind(col);
    if (k !== 2) {
      throw new TypeError(
        `yeptris: strs() reads str columns — column ${col} is ` +
          `${PLAN_KINDS[k] ?? `unknown-${k}`}`);
    }
    const rows = this._mod._yeptris_wasm_plan_rows();
    const p = this._mod._yeptris_wasm_plan_strs(col);
    if (!p || rows === 0) {
      return [];
    }
    // records of yeptris_plan_str { const char* p; size_t len; } —
    // 8 bytes on wasm32: one u32 pair per row
    const u8 = this._mod.HEAPU8;
    const u32 = this._mod.HEAPU32;
    const base = p >> 2;
    const out = new Array(rows);
    for (let i = 0; i < rows; i++) {
      const sp = u32[base + i * 2];
      const sl = u32[base + i * 2 + 1];
      out[i] = sl !== 0 ? decodeArena(u8, sp, sl) : "";
    }
    return out;
  }

  /** The column's null markers: 1 = the row's leaf was null or
   * missing. A Uint8Array copy of `rows` entries. */
  nulls(col) {
    this._requireLive("nulls");
    const rows = this._mod._yeptris_wasm_plan_rows();
    const p = this._mod._yeptris_wasm_plan_nulls(col);
    if (!p || rows === 0) {
      return new Uint8Array(0);
    }
    // slice COPIES: a subarray would view the heap that free() releases
    return this._mod.HEAPU8.slice(p, p + rows);
  }

  /** Releases the retained walk (result + document + input copy).
   * Idempotent. A STALE result only dies locally — the retained state
   * belongs to the walk that replaced it. */
  free() {
    if (this._freed) return;
    this._freed = true;
    if (this._mod._yeptris_wasm_plan_seq() === this._seq) {
      this._mod._yeptris_wasm_plan_walk_free();
    }
  }
}

/** A COMPILED plan (plan.h): the query spec parses once — its columns
 * and segmented path retained behind one opaque handle — and walks
 * MANY documents. Build with compilePlan(); direct construction is
 * refused. After free() the handle is dead: reuse throws. */
export class Plan {
  /** @private — produced by compilePlan() only */
  constructor() {
    throw new TypeError(
      "yeptris: build plans with compilePlan(), not new Plan()");
  }

  static _take(mod, handle) {
    const s = Object.create(Plan.prototype);
    s._mod = mod; // the module the handle lives in (compile ran => initialized)
    s._handle = handle;
    s._freed = false;
    return s;
  }

  /** True once free() ran. */
  get freed() {
    return this._freed;
  }

  _requireAlive(who) {
    if (this._freed) {
      throw new Error(
        `yeptris: the plan handle is freed — ${who} on a freed plan is ` +
          "refused (compile a fresh one with compilePlan())");
    }
  }

  /** The number of leaf columns the spec declared. */
  get columnCount() {
    this._requireAlive("columnCount");
    return this._mod._yeptris_wasm_plan_column_count(this._handle);
  }

  /** Apply the plan to a YAML document (the DOM leg): typed columns,
   * one C pass, no per-node host dispatch. Synchronous — the handle
   * only exists once the module is initialized. Throws YamlError when
   * the document does not parse or its shape disagrees with the plan
   * (the rows container the path names is not there). */
  walk(yaml) {
    this._requireAlive("walk");
    return planWalkCore(this._mod, this, yaml);
  }

  /** Frees the handle. Idempotent; afterwards reuse throws. */
  free() {
    if (this._freed) return;
    this._freed = true;
    this._mod._yeptris_wasm_plan_free(this._handle);
    this._handle = 0;
  }
}

function planWalkCore(mod, plan, yaml) {
  const [ptr, len] = cstr(mod, yaml);
  try {
    const st = mod._yeptris_wasm_plan_walk(plan._handle, ptr, len);
    if (st !== 0) {
      throw new YamlError(
        mod.UTF8ToString(mod._yeptris_wasm_last_error()),
        mod._yeptris_wasm_last_error_line(),
        mod._yeptris_wasm_last_error_column());
    }
    return PlanResult._take(mod, mod._yeptris_wasm_plan_seq());
  } finally {
    freeCstr(mod, ptr);
  }
}

function compilePlanCore(mod, spec) {
  if (spec === undefined || spec === null) {
    throw new TypeError("yeptris: plan spec bytes are required");
  }
  const bytes = typeof spec === "string" ? spec : JSON.stringify(spec);
  if (bytes.length === 0) {
    throw new TypeError("yeptris: plan spec holds no document");
  }
  const [ptr, len] = cstr(mod, bytes);
  let handle;
  try {
    handle = mod._yeptris_wasm_plan_compile(ptr, len);
  } finally {
    freeCstr(mod, ptr);
  }
  if (handle === 0) {
    throw failFrom(mod); // the engine's why rides last_error
  }
  return Plan._take(mod, handle);
}

/** Compile a plan from a strict-JSON spec document (object or string;
 * the shape plan.h spells: kind "seq"|"map", path string|string[],
 * children of { name, kind: int|float|str|bool }). Throws TypeError
 * for empty/absent spec bytes and YamlError (with the engine's
 * message) for bytes that do not parse or name no engine kind. */
export async function compilePlan(spec) {
  const m = await mod();
  return compilePlanCore(m, spec);
}

// ---- the tape face (tape.h; the columnar JSON parse) -------------------
//
// The simdjson-class materialization: one fused strict walk appends
// ONE record per token — no DOM nodes, no links, no views. Records
// are three parallel columns (kind byte, off, len); bools encode in
// the kind, container links ride the off column (matching
// open/close), numbers record spans only, and strings stay zero-copy
// spans into the caller's buffer — which is why the tape is RETAINED
// state across the wasm boundary (the events-face lifecycle again):
// parse() copies the input and retains tape + copy, the accessors
// copy their answers out, free() releases both. The record kinds are
// ABI-pinned (tape.h, appending-only) and exported below as data.
//
// THE COLUMN SNAPSHOT (yeptris-ts#97). columns() copies the three
// columns out of the heap because its answer OUTLIVES the tape (the
// contract: "the tape frees under these"). The copy's cost is the
// ALLOCATION, not the bytes: V8 keeps a typed array of at most 64 bytes
// on the JS heap (~25 ns) and gives anything larger an off-heap backing
// store (~350 ns on the measurement box) — so the three slices a
// 26-record tape used to answer cost ~900 ns, TWICE its parse, and the
// small-document lane ran at 0.30x native JSON.parse while medium and
// large led. ONE snapshot buffer now carries all three columns (the
// kinds bytes, then offs and lens at 4-byte-aligned offsets): one
// backing store instead of two, the same Uint8Array/Uint32Array
// answers, byte for byte. Below SNAPSHOT_LOOP_MAX records a plain JS
// loop fills the views (the three subarray() views set() would allocate
// cost more than the copy); above it, set() rides the bulk memcpy.
const SNAPSHOT_LOOP_MAX = 128;

/** The #97 column block: the shim republishes {seq, count, kinds, offs,
 * lens} at a FIXED heap address on every successful materialize, so the
 * host reads five words straight off the heap instead of paying four
 * more crossings for them. The address is a wasm static — read once per
 * module (there is one cached module; a second instance is keyed by
 * identity). An older dist lacks the door and answers 0: the per-word
 * doors carry on (the capability-probe law — never a hard requirement). */
let tapeInfo = { mod: null, addr: 0 };

function tapeInfoAddr(mod) {
  const probe = mod._yeptris_wasm_tape_info;
  if (typeof probe !== "function") {
    return 0;
  }
  if (tapeInfo.mod !== mod) {
    tapeInfo = { mod, addr: probe() };
  }
  return tapeInfo.addr;
}

/** The tape record kinds (tape.h's YEP_T_*, ABI-pinned). `kinds` in
 * columns() answers these raw bytes; the names spell the vocabulary. */
export const TAPE_KINDS = Object.freeze({
  doc: 0, // document boundary (records start after it)
  null: 1,
  true: 2, // the kind IS the value
  false: 3,
  int: 4, // off/len: signed digit span; convert materializes
  float: 5, // off/len: float text span
  str: 6, // off/len: raw span into the source (escapes untouched)
  "seq-open": 7, // off: index of the matching close
  "map-open": 8, // off: index of the matching close
  close: 9, // off: index of the matching open
  num: 10, // lenient route only: a number span the grammar has NOT
  // validated at parse — convert is the authority
});

/** The tape input arena (yeptris-ts#2013): ONE module-owned heap span
 * the tape parse encodes into directly — the shim's
 * yeptris_wasm_tape_parse_in parses it in place and the tape BORROWS it
 * as its source span (no malloc, no copy, ONE crossing). The next parse
 * overwrites the arena, staling the previous tape exactly as the owned
 * twin's free did; a document past TAPE_IN_MAX keeps the owned door, so
 * a large document is never retained by the arena. */
const TAPE_IN_MAX = 16384;
let tapeArena = { mod: null, ptr: 0, cap: 0, u8: null, view: null };

/** Reserves `need` bytes of the tape input arena, answering the cached
 * {ptr, cap, u8, view} or null when the module predates the arena
 * export (the capability probe) or the heap refused the growth (the
 * malloc door then owns the RangeError). One crossing only when the
 * cached capacity is short. */
function tapeArenaFor(mod, need) {
  const reserve = mod._yeptris_wasm_tape_input_reserve;
  if (typeof reserve !== "function") {
    return null;
  }
  const a = tapeArena;
  if (a.mod === mod && a.cap >= need) {
    return a;
  }
  const cap = Math.max(need, 1024);
  const ptr = reserve(cap);
  if (ptr === 0) {
    return null;
  }
  tapeArena = { mod, ptr, cap, u8: null, view: null };
  return tapeArena;
}

const TAPE_CTOR = Object.freeze({});

/** A parsed JSON tape (tape.h): the record stream of one strict
 * parse, retained behind the module. Build with parseJsonTape();
 * direct construction is refused. After free() reuse throws; a newer
 * parse() makes older tape objects stale — they refuse instead of
 * answering the newer records. */
export class JsonTape {
  /** @private — produced by parseJsonTape() only */
  constructor(token, mod, seq, srcLen, srcText, infoReady) {
    if (token !== TAPE_CTOR) {
      throw new TypeError(
        "yeptris: build tapes with parseJsonTape(), not new JsonTape()");
    }
    this._mod = mod;
    this._seq = seq; // the shim's retained-tape generation this answer is
    this._srcLen = srcLen; // the input's byte count (the retained source span)
    this._srcText = srcText; // the STRING door's own text, by reference —
    // already decoded, so strings() never decodes it again (undefined
    // on the bytes door: those decode from the heap once)
    this._freed = false;
    this._infoReady = infoReady === true; // the parse published this
    // tape's column block (g_tp_info): _columns reads it off the heap
    // with no crossing (#97's remainder)
  }

  static _take(mod, seq, srcLen, srcText, infoReady) {
    return new JsonTape(TAPE_CTOR, mod, seq, srcLen, srcText, infoReady);
  }

  /** True once free() ran. */
  get freed() {
    return this._freed;
  }

  _requireNotFreed(who) {
    if (this._freed) {
      throw new Error(
        `yeptris: the tape is freed — ${who} after free() is refused ` +
          "(parse again for a fresh tape)");
    }
  }

  _requireLive(who) {
    this._requireNotFreed(who);
    if (this._mod._yeptris_wasm_tape_seq() !== this._seq) {
      throw new Error(
        "yeptris: stale tape — a newer parseJsonTape() replaced the " +
          "retained state; read this tape's records before parsing again");
    }
  }

  /** The live tape's columns after ONE crossing (#97): materialize, then
   * read the shim's column block — the record count and the three column
   * pointers, then the seq (the stale guard `_requireLive` answers
   * through its own crossing) — straight off the heap. Answers
   * `{ count, kinds, offs, lens }`, the pointers as heap addresses. The
   * refusals are the faces' own, in their order: freed first, then the
   * materialization status, then stale. Internal to columns(),
   * strings() and stringAt(). */
  _columns(who) {
    this._requireNotFreed(who);
    const m = this._mod;
    const addr = tapeInfoAddr(m);
    if (addr !== 0 && this._infoReady) {
      // the parse doors publish the block (yeptris-ts#97's remainder):
      // on the strict route the columns are eager, so the heap words
      // ARE this tape's columns — no crossing. The seq word is the
      // stale guard: a newer parse (or a refused one, whose seq word is
      // cleared) misses it and falls to the crossing doors below, which
      // spell the same refusals in the same order.
      const words = m.HEAPU32;
      const w = addr >> 2;
      if (words[w] === this._seq) {
        return {
          count: words[w + 1],
          kinds: words[w + 2],
          offs: words[w + 3],
          lens: words[w + 4],
        };
      }
    }
    const st = m._yeptris_wasm_tape_columns();
    if (st !== 0) {
      throw new Error(
        `yeptris: tape column materialization failed (status ${st})`);
    }
    const cols = { count: 0, kinds: 0, offs: 0, lens: 0 };
    if (addr === 0) { // an older dist: the per-word doors, the seq by its own
      this._requireLive(who);
      cols.count = m._yeptris_wasm_tape_count();
      cols.kinds = m._yeptris_wasm_tape_kinds();
      cols.offs = m._yeptris_wasm_tape_offs();
      cols.lens = m._yeptris_wasm_tape_lens();
      return cols;
    }
    // the heap view is fetched AFTER the call (the memory may have
    // grown, and the exported views re-bind on growth); the block's
    // words describe the LIVE tape, so a seq of another generation is
    // this object's refusal — read last, only after a materialize
    const u32 = m.HEAPU32;
    const b = addr >> 2;
    cols.count = u32[b + 1];
    cols.kinds = u32[b + 2];
    cols.offs = u32[b + 3];
    cols.lens = u32[b + 4];
    if (u32[b] !== this._seq) {
      throw new Error(
        "yeptris: stale tape — a newer parseJsonTape() replaced the " +
        "retained state; read this tape's records before parsing again");
    }
    return cols;
  }

  /** The number of records (one per token, the document boundary
   * record included). */
  get count() {
    this._requireLive("count");
    return this._mod._yeptris_wasm_tape_count();
  }

  /** The three parallel columns, materialized (the shim runs
   * yeptris_tape_columns first — a no-op on the strict route) and
   * COPIED out of the heap: `{ kinds: Uint8Array, offs: Uint32Array,
   * lens: Uint32Array }`, one entry per record. `kinds` answers
   * TAPE_KINDS bytes; `offs`/`lens` are span starts and lengths into
   * the SOURCE for str/int/float records and container links for
   * open/close records. The copy OUTLIVES the tape (free() and the
   * next parse leave it untouched): the three arrays are views over
   * ONE snapshot buffer — `kinds` at byte 0, `offs` and `lens` at
   * 4-byte-aligned offsets after it (#97: one backing store where the
   * three slices allocated two). A small tape (the shim's packed
   * snapshot block, yeptris-ts#2013) copies with ONE native slice;
   * otherwise the columns are copied entry-wise (loop, or set() above
   * SNAPSHOT_LOOP_MAX). Read the bytes, never the buffer. */
  columns() {
    this._requireNotFreed("columns");
    const m = this._mod;
    if (this._infoReady) {
      const addr = tapeInfoAddr(m);
      if (addr !== 0) {
        const u32 = m.HEAPU32;
        const b = addr >> 2;
        if (u32[b] === this._seq) {
          const count = u32[b + 1];
          const snapPtr = u32[b + 5];
          if (snapPtr !== 0 && count !== 0) {
            // the shim packed the #97 snapshot layout (kinds, then
            // offs and lens at 4-byte-aligned offsets): ONE native slice
            // into a fresh ArrayBuffer — fresh per call, outliving the
            // tape, byte for byte the copy below
            const kEnd = (count + 3) & ~3;
            const ab = m.HEAPU8.slice(snapPtr, snapPtr + u32[b + 6]).buffer;
            return {
              kinds: new Uint8Array(ab, 0, count),
              offs: new Uint32Array(ab, kEnd, count),
              lens: new Uint32Array(ab, kEnd + 4 * count, count),
            };
          }
        }
      }
    }
    const { count, kinds: kp, offs: op, lens: lp } = this._columns("columns");
    if (count === 0 || kp === 0 || op === 0 || lp === 0) {
      // a degenerate tape (no materialized column): three empty arrays,
      // the shape the face always answered
      return {
        kinds: new Uint8Array(0),
        offs: new Uint32Array(0),
        lens: new Uint32Array(0),
      };
    }
    const u8 = this._mod.HEAPU8;
    const u32 = this._mod.HEAPU32;
    const kEnd = (count + 3) & ~3; // offs/lens need 4-byte alignment
    const snap = new ArrayBuffer(kEnd + 8 * count);
    const kinds = new Uint8Array(snap, 0, count);
    const offs = new Uint32Array(snap, kEnd, count);
    const lens = new Uint32Array(snap, kEnd + 4 * count, count);
    if (count <= SNAPSHOT_LOOP_MAX) {
      const ow = op >> 2;
      const lw = lp >> 2;
      for (let i = 0; i < count; i++) {
        kinds[i] = u8[kp + i];
        offs[i] = u32[ow + i];
        lens[i] = u32[lw + i];
      }
    } else {
      kinds.set(u8.subarray(kp, kp + count));
      offs.set(u32.subarray(op >> 2, (op >> 2) + count));
      lens.set(u32.subarray(lp >> 2, (lp >> 2) + count));
    }
    return { kinds, offs, lens };
  }

  /** Convert the number records in `[from, to)` (record indices; the
   * defaults convert every number record): answers
   * `{ ints: number[], floats: number[] }` — DENSE, in tape order:
   * the INT records' converted values and the FLOAT records' (a
   * lenient route's `num` record converts as a float — convert is the
   * grammar's authority there). Exact within +/-2^53 (the load()'s
   * JSON round-trip law). */
  convert(from = 0, to) {
    this._requireLive("convert");
    const count = this._mod._yeptris_wasm_tape_count();
    const end = to === undefined || to === null ? count : to;
    const reqIndex = (v, who) => {
      if (typeof v !== "number" || !Number.isInteger(v) || v < 0) {
        throw new TypeError(
          `yeptris: convert ${who} must be a non-negative integer ` +
            "(a record index)");
      }
    };
    reqIndex(from, "from");
    if (to !== undefined && to !== null) {
      reqIndex(to, "to");
    }
    if (from > end) {
      throw new TypeError("yeptris: convert from exceeds to");
    }
    if (end > count) {
      throw new TypeError(
        `yeptris: convert to ${end} exceeds the tape's ${count} records`);
    }
    const cols = this.columns(); // the kinds view drives the dense answer
    const bufN = count > 0 ? count : 1;
    // heapAlloc, not raw _malloc: a refused allocation answers 0, and
    // zeroing/writing through address 0 would corrupt the wasm stack
    // bottom instead of failing (the cstr note). The second refusal
    // releases the first span.
    const ivals = heapAlloc(this._mod, bufN * 8);
    let dvals;
    try {
      dvals = heapAlloc(this._mod, bufN * 8);
    } catch (err) {
      this._mod._yeptris_wasm_free(ivals);
      throw err;
    }
    try {
      // record-index-parallel slots, zeroed: the engine writes only
      // the number records' slots, the untouched ones read 0
      new Uint8Array(this._mod.HEAPU8.buffer, ivals, bufN * 8).fill(0);
      new Uint8Array(this._mod.HEAPU8.buffer, dvals, bufN * 8).fill(0);
      const n = this._mod._yeptris_wasm_tape_convert(from, end, ivals, dvals);
      if (n === -1) {
        throw new Error(
          "yeptris: a number span refused to convert (not a tape this " +
            "library produced)");
      }
      // views fetched AFTER the call: the mallocs may have grown the
      // memory, and the exported views re-bind on growth
      const u32 = this._mod.HEAPU32;
      const f64 = this._mod.HEAPF64;
      const ibase = ivals >> 2;
      const dbase = dvals >> 3;
      const ints = [];
      const floats = [];
      for (let i = from; i < end; i++) {
        const kind = cols.kinds[i];
        if (kind === TAPE_KINDS.int) {
          const hi = u32[ibase + i * 2 + 1];
          let v = hi * 4294967296 + u32[ibase + i * 2];
          if (hi >= 2147483648) {
            v -= 18446744073709551616;
          }
          ints.push(v);
        } else if (kind === TAPE_KINDS.float || kind === TAPE_KINDS.num) {
          floats.push(f64[dbase + i]);
        }
      }
      return { ints, floats };
    } finally {
      this._mod._yeptris_wasm_free(ivals);
      this._mod._yeptris_wasm_free(dvals);
    }
  }

  /** The source span the str records index: the retained bytes on the
   * heap (a VIEW — it dies with the tape) and their text — the string
   * door's own text by reference (already decoded; the tape keeps it
   * alive), or for the bytes door ONE TextDecoder over the whole
   * document (one native call beats one call per value by an order of
   * magnitude). Internal to the two strings faces. */
  _source(who) {
    const probe = this._mod._yeptris_wasm_tape_source;
    if (typeof probe !== "function") {
      throw new Error(
        `yeptris: ${who} needs a dist rebuilt with build.sh — the loaded ` +
          "wasm predates the tape source door (stale artifact)");
    }
    const src = probe.call(this._mod);
    if (src === 0) {
      throw new Error(`yeptris: ${who} found no retained source span`);
    }
    const u8 = this._mod.HEAPU8;
    const text = this._srcText !== undefined
      ? this._srcText
      : decoder.decode(u8.subarray(src, src + this._srcLen));
    return { u8, src, text };
  }

  /** Every str record's VALUE, decoded and unescaped — dense, one
   * entry per str record in tape order (keys and values both: a
   * mapping's key precedes its value; walk `columns().kinds` to place
   * them). The classic batch: the str spans index the source, so the
   * values are slices of one decoded text (or of the string door's
   * own text — no decode at all) instead of thousands of small
   * decodes (2.7x the lane on the 15001-string users document). Byte
   * offsets equal code-unit offsets for ASCII text (`text.length ===
   * byteLen` settles it for free); otherwise one walk counts the
   * UTF-8 continuation and 4-byte lead bytes in document order (spans
   * are recorded in document order, so the walk never backtracks; a
   * glue-side C walk measured within the band of this one and was
   * dropped). The engine validated the UTF-8 (ill-formed input
   * produces no tape), so the count is exact. Spans are RAW (escapes
   * untouched): a value with a backslash unescapes through the native
   * JSON parser. Opaque on a freed/stale tape. */
  strings() {
    const m = this._mod;
    const { count, kinds: kp, offs: op, lens: lp } = this._columns("strings");
    const { u8, src, text } = this._source("strings");
    // VIEWS, not copies: read here, while the tape is live (columns()
    // copies because its answer outlives the tape)
    const u32 = m.HEAPU32;
    const ow = op >> 2; // the column pointers as u32 indexes
    const lw = lp >> 2;
    const ascii = text.length === this._srcLen;
    let b = 0; // the walk's cursor
    let shift = 0; // bytes minus code units before the cursor
    const out = [];
    for (let i = 0; i < count; i++) {
      if (u8[kp + i] !== TAPE_KINDS.str) continue;
      let o = u32[ow + i];
      let l = u32[lw + i];
      if (!ascii) {
        while (b < o) {
          const c = u8[src + b++];
          if (c >= 0x80 && c < 0xC0) shift++; // a continuation byte
          else if (c >= 0xF0) shift--; // a 4-byte char: one point, two units
        }
        const before = shift;
        const end = o + l;
        while (b < end) {
          const c = u8[src + b++];
          if (c >= 0x80 && c < 0xC0) shift++;
          else if (c >= 0xF0) shift--;
        }
        o -= before;
        l -= shift - before;
      }
      out.push(unescapeJson(text.slice(o, o + l)));
    }
    return out;
  }

  /** The str record at record index `i`, its value decoded — the lazy
   * door for a consumer that reads few of the values: no whole-document
   * decode, no array; the one span decodes on demand (ASCII text from
   * the string door is a slice). Throws RangeError unless `i` names a
   * str record. Opaque on a freed/stale tape. */
  stringAt(i) {
    const m = this._mod;
    // ONE crossing for the columns (#97): count, the three pointers and
    // the stale guard ride the shim's block
    const { count, kinds: kp, offs: op, lens: lp } = this._columns("stringAt");
    if (!Number.isInteger(i) || i < 0 || i >= count) {
      throw new RangeError(
        `yeptris: stringAt(${i}) is not a record index (the tape holds ` +
          `${count} records)`);
    }
    if (m.HEAPU8[kp + i] !== TAPE_KINDS.str) {
      throw new RangeError(
        `yeptris: stringAt(${i}) — record ${i} is not a str record`);
    }
    const u32 = m.HEAPU32;
    const o = u32[(op >> 2) + i];
    const l = u32[(lp >> 2) + i];
    const { u8, src, text } = this._source("stringAt");
    const raw = text.length === this._srcLen
      ? text.slice(o, o + l)
      : decoder.decode(u8.subarray(src + o, src + o + l));
    return unescapeJson(raw);
  }

  /** Releases the retained tape and its input copy. Idempotent;
   * afterwards reuse throws. */
  free() {
    if (this._freed) return;
    this._freed = true;
    this._mod._yeptris_wasm_tape_free();
  }
}

function parseJsonTapeCore(mod, json) {
  // the input doors: a small text document encodes straight into the
  // module's tape arena and parses in place (ONE crossing, no malloc,
  // no copy — yeptris-ts#2013); a large one takes the cstr() door and
  // the OWNED twin (a dist with #78's shim) retains the host's buffer
  // as the tape's source copy — no second crossing; the copying twin
  // (an older dist) copies it and the host frees. Bytes (already UTF-8
  // — a file read as a Buffer, a fetch body, a TextEncoder the caller
  // ran once) cross through one HEAPU8.set and skip the encode
  // entirely (#78: 123 us -> 3 us on the 186 KB users document), into
  // the same arena when it fits. The capability probe law: never a
  // hard requirement.
  const isStr = typeof json === "string";
  let ptr;
  let len;
  let viaArena = false;
  if (isStr) {
    const need = json.length * 3 + 1;
    if (need <= TAPE_IN_MAX) {
      const a = tapeArenaFor(mod, need);
      if (a !== null) {
        const u8 = mod.HEAPU8; // after any reserve growth, fresh view
        let view = a.view;
        if (a.u8 !== u8 || view === null) {
          view = a.view = u8.subarray(a.ptr, a.ptr + a.cap);
          a.u8 = u8;
        }
        const { written } = encoder.encodeInto(json, view);
        u8[a.ptr + written] = 0;
        ptr = a.ptr;
        len = written;
        viaArena = true;
      }
    }
    if (!viaArena) {
      const r = cstr(mod, json);
      ptr = r[0];
      len = r[1];
    }
  } else {
    const view = bytesView(json, "parseJsonTape", "JSON bytes");
    if (view.byteLength <= TAPE_IN_MAX) {
      const a = tapeArenaFor(mod, view.byteLength > 0 ? view.byteLength : 1);
      if (a !== null) {
        mod.HEAPU8.set(view, a.ptr);
        ptr = a.ptr;
        len = view.byteLength;
        viaArena = true;
      }
    }
    if (!viaArena) {
      const r = bytesIn(mod, json, "parseJsonTape", "JSON bytes");
      ptr = r[0];
      len = r[1];
    }
  }
  const owned = typeof mod._yeptris_wasm_tape_parse_owned === "function";
  // the arena door's existence is the new shim's capability: its parse
  // doors publish the column block at parse time, so the seq and the
  // columns read straight off the heap (#97's remainder). A dist
  // without it keeps the per-crossing doors.
  const infoAtParse = typeof mod._yeptris_wasm_tape_parse_in === "function";
  try {
    let st;
    if (viaArena) {
      st = mod._yeptris_wasm_tape_parse_in(len);
    } else if (owned) {
      st = mod._yeptris_wasm_tape_parse_owned(ptr, len);
    } else {
      st = mod._yeptris_wasm_tape_parse(ptr, len);
    }
    if (st !== 0) {
      throw new YamlError(
        mod.UTF8ToString(mod._yeptris_wasm_last_error()),
        mod._yeptris_wasm_last_error_line(),
        mod._yeptris_wasm_last_error_column());
    }
    let seq = 0;
    let ready = false;
    if (infoAtParse) {
      const addr = tapeInfoAddr(mod);
      if (addr !== 0) {
        seq = mod.HEAPU32[addr >> 2]; // the word the shim just published
        ready = seq !== 0;
      }
    }
    if (!ready) {
      seq = mod._yeptris_wasm_tape_seq();
    }
    return JsonTape._take(
      mod, seq, len, isStr ? json : undefined, ready);
  } finally {
    if (!viaArena && !owned) {
      freeCstr(mod, ptr); // the owned twin consumed the buffer
    }
  }
}

/** Parse strict JSON into the columnar tape (tape.h): one record per
 * token, no DOM — the simdjson-class materialization. Scalar roots
 * ride (a single record after the boundary). `json` is the document
 * as a string (encoded once, natively) or as UTF-8 BYTES —
 * Uint8Array/ArrayBuffer/any typed array or DataView view (a Buffer
 * from fs, a Response body: no encode at all; the spans `columns()`
 * answers index these bytes). Throws YamlError with line/column on
 * malformed input — the strict route validates the number grammar at
 * parse, so a malformed span never reaches the tape (the lenient
 * route's deferred numbers are an engine door this face does not
 * open; convert remains the authority for `num` records). */
export function parseJsonTape(json) {
  return asyncDoor(parseJsonTapeCore, json);
}

/** The folded door (#97): the parse AND its column snapshot in ONE
 * promise — `{ tape, columns }`. `await parseJsonTape(x)` followed by
 * `await tape.columns()` is two awaits, and on a small document the
 * second alone is a sixth of the iteration; the tape row's own shape
 * (parseJsonTape + columns per iteration) is what this answers in one
 * crossing. `columns` is the very snapshot `tape.columns()` answers
 * (byte for byte; it outlives the tape); `tape` is the live tape —
 * strings()/convert()/free() ride it as usual. Same input doors and
 * refusals as parseJsonTape(). */
export function parseJsonTapeColumns(json) {
  return asyncDoor(parseJsonTapeColumnsCore, json);
}

/** The async door over a Sync core (#97): NOT an async function, on
 * purpose — the fixed cost of the small-document lane was a sixth promise
 * machinery. An async body pays its own implicit promise AND `await
 * mod()`: the cached module reached through a promise resolved with a
 * promise, two extra microtask turns per call (~330 ns of the 142-byte
 * lane's 2.1 us). Initialized: ONE already-resolved promise, the Sync
 * body's errors crossing as rejections exactly as before. Cold: the
 * lazy import's own promise carries the first call. */
function asyncDoor(core, arg, arg2) {
  if (cached === null) {
    return mod().then((m) => core(m, arg, arg2));
  }
  try {
    return Promise.resolve(core(cached, arg, arg2));
  } catch (err) {
    return Promise.reject(err);
  }
}

/** parseJsonTapeColumns' body: the parse, then the snapshot off the
 * fresh tape (its columns are live and of this generation — no stale
 * or freed refusal can land between the two). */
function parseJsonTapeColumnsCore(mod, json) {
  const tape = parseJsonTapeCore(mod, json);
  return { tape, columns: tape.columns() };
}

// ---- the CBOR face (cbor.h; RFC 8949) -----------------------------------
//
// The binary face, the wasm twin of the ruby (`Yeptris::CBOR`) and py
// (`yeptris.cbor`) surfaces: decode builds the DOM yeptris_parse
// would have and materializes through the COMPACT JSON render
// (JSON.parse — load's materialization door); encode re-parses the
// JSON wire through the dump face's parse route (JSON is a subset of
// YAML 1.2 flow) and hands the document to the C encoder. The engine
// sources ride every bundle already (build.sh's subsystem globs
// reach src/yeptris/cbor); these doors are the exports (the issue's
// parity ask: core/rs/ruby/python carry CBOR, the wasm lane did not).
//
// Bytes, not text: CBOR input crosses as a raw heap span (it carries
// every byte value including NULs — the stringToUTF8 route the text
// faces use would mangle it) and the encode answer leaves as RAW
// BYTES through the g_out discipline (out_len is a byte count;
// UTF8ToString would truncate at the first NUL). opts rides the
// engine's flag bits verbatim — YEPTRIS_CBOR_STRICT (decode) and
// YEPTRIS_CBOR_CANONICAL (encode; RFC 8949 s4.2.1 core deterministic
// profile: minimal lengths, definite lengths, preferred floats, map
// keys sorted bytewise on their encoded forms). The defaults are the
// faces' shared defaults: strict OFF (ruby/py load), canonical ON
// (ruby/py dump).
//
// Errors: CBOR diagnostics carry no line/column — the engine's message
// spells the byte offset ("... at byte N") and the YamlError rides it
// verbatim (line/column 0 suppress the position suffix, the class's
// own law).

/** The capability probe (the each_open_ex precedent): the CBOR doors
 * ride NEW exports, so a dist built before the face simply lacks them.
 * Refused loudly at call time, naming the way out; the test lane
 * skips cleanly when the loaded engine predates the face. */
function cborProbe(mod, who) {
  if (typeof mod._yeptris_wasm_cbor_load !== "function") {
    throw new Error(
      `yeptris: ${who} needs a dist rebuilt with build.sh — the loaded ` +
        "wasm predates the CBOR face (stale artifact)");
  }
}

/** Copies bytes onto the heap: a raw (ptr, len) span, never the text
 * route (CBOR; the tape face's bytes door). Accepts Uint8Array/
 * ArrayBuffer/any typed array or DataView view; a string is refused
 * (strings are not bytes — the caller encodes their text first, or
 * takes the string door the face offers). */
function bytesView(input, who, kind = "CBOR bytes") {
  let view;
  if (input instanceof ArrayBuffer) {
    view = new Uint8Array(input);
  } else if (ArrayBuffer.isView(input)) {
    view = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  if (view === undefined) {
    throw new TypeError(
      `yeptris: ${who} takes ${kind} (Uint8Array, ArrayBuffer, or a ` +
        `typed array / DataView view) — not ${typeof input}`);
  }
  return view;
}

function bytesInFromView(mod, view) {
  const ptr = heapAlloc(mod, view.byteLength > 0 ? view.byteLength : 1);
  // the view is fetched AFTER the malloc (it may grow the memory, and
  // the heap views re-bind on growth)
  mod.HEAPU8.set(view, ptr);
  return [ptr, view.byteLength];
}

function bytesIn(mod, input, who, kind = "CBOR bytes") {
  return bytesInFromView(mod, bytesView(input, who, kind));
}

/** The small-document bytes door (yeptris-ts#2013): copies the input
 * bytes into the text arena when the dist carries it and the span fits,
 * answering [ptr, len, owned] with owned = false; otherwise the malloc
 * door (owned = true). Used by parseJson's bytes input. */
function bytesInTextArena(mod, input, who, kind) {
  const view = bytesView(input, who, kind);
  const reserve = mod._yeptris_wasm_text_input_reserve;
  if (typeof reserve === "function" && view.byteLength <= TEXT_IN_MAX) {
    const need = view.byteLength + 1;
    let a = textArena;
    if (a.mod !== mod || a.cap < need) {
      const cap = Math.max(need, 1024);
      const ptr = reserve(cap);
      a = ptr !== 0 ? (textArena = { mod, ptr, cap, u8: null, view: null }) : null;
    }
    if (a !== null) {
      mod.HEAPU8.set(view, a.ptr);
      return [a.ptr, view.byteLength, false];
    }
  }
  const [ptr, len] = bytesInFromView(mod, view);
  return [ptr, len, true];
}

/** The raw-bytes answer: one COPIED Uint8Array out of the heap (slice,
 * never subarray — the heap span dies at out_free). The views are
 * fetched after the call for the same growth law. */
function bytesOut(mod) {
  const len = mod._yeptris_wasm_out_len();
  const p = mod._yeptris_wasm_out();
  const out = mod.HEAPU8.slice(p, p + len);
  mod._yeptris_wasm_out_free();
  return out;
}

function parseCborLoadOptions(options, who) {
  if (options === undefined || options === null) {
    return { strict: false }; // the faces' shared default
  }
  if (typeof options !== "object") {
    throw new TypeError(`yeptris: ${who} options must be an object`);
  }
  for (const key of Object.keys(options)) {
    if (key !== "strict") {
      throw new TypeError(
        `yeptris: ${who} option "${key}" is not supported ` +
          "(the surface is strict)");
    }
  }
  let strict = false;
  if (options.strict !== undefined) {
    if (typeof options.strict !== "boolean") {
      throw new TypeError(`yeptris: ${who} option strict must be a boolean`);
    }
    strict = options.strict;
  }
  return { strict };
}

function parseCborDumpOptions(options, who) {
  if (options === undefined || options === null) {
    return { canonical: true }; // ruby/py parity: dump canonicalizes
  }
  if (typeof options !== "object") {
    throw new TypeError(`yeptris: ${who} options must be an object`);
  }
  for (const key of Object.keys(options)) {
    if (key !== "canonical") {
      throw new TypeError(
        `yeptris: ${who} option "${key}" is not supported ` +
          "(the surface is canonical)");
    }
  }
  let canonical = true;
  if (options.canonical !== undefined) {
    if (typeof options.canonical !== "boolean") {
      throw new TypeError(`yeptris: ${who} option canonical must be a boolean`);
    }
    canonical = options.canonical;
  }
  return { canonical };
}

function loadCborCore(mod, bytes, co) {
  cborProbe(mod, "loadCbor");
  const [ptr, len] = bytesIn(mod, bytes, "loadCbor");
  try {
    const st = mod._yeptris_wasm_cbor_load(ptr, len, co.strict ? 1 : 0);
    if (st !== 0) {
      throw failFrom(mod);
    }
    return JSON.parse(decodeOut(mod));
  } finally {
    freeCstr(mod, ptr);
    mod._yeptris_wasm_out_free(); // idempotent (frees NULL = no-op)
  }
}

function loadCborAllCore(mod, bytes, co) {
  cborProbe(mod, "loadCborAll");
  const [ptr, len] = bytesIn(mod, bytes, "loadCborAll");
  try {
    const st = mod._yeptris_wasm_cbor_load_all(ptr, len, co.strict ? 1 : 0);
    if (st !== 0) {
      throw failFrom(mod);
    }
    return JSON.parse(decodeOut(mod));
  } finally {
    freeCstr(mod, ptr);
    mod._yeptris_wasm_out_free();
  }
}

function dumpCborCore(mod, value, co) {
  cborProbe(mod, "dumpCbor");
  const text = typeof value === "string" ? value : JSON.stringify(value);
  const [ptr, len] = cstr(mod, text); // the JSON wire is text
  try {
    const st = mod._yeptris_wasm_cbor_dump(ptr, len, co.canonical ? 2 : 0);
    if (st !== 0) {
      throw failFrom(mod);
    }
    return bytesOut(mod);
  } finally {
    freeCstr(mod, ptr);
    mod._yeptris_wasm_out_free();
  }
}

function dumpCborAllCore(mod, values, co) {
  cborProbe(mod, "dumpCborAll");
  if (!Array.isArray(values)) {
    throw new TypeError(
      "yeptris: dumpCborAll takes an array of values (the sequence's items)");
  }
  // the engine's sequence law: the sequence IS the concatenation of
  // its items — each rides dumpCbor's routes (the py face's join)
  const parts = values.map((v) => dumpCborCore(mod, v, co));
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

/** Decode ONE CBOR data item (RFC 8949) into a JavaScript value — the
 * binary face of load(), the wasm twin of the ruby
 * `Yeptris::CBOR.load` / py `yeptris.cbor.load`. `bytes` is
 * Uint8Array | ArrayBuffer | any typed array or DataView view (CBOR
 * carries every byte value — strings are not bytes and are refused,
 * never silently UTF-8'd). Materializes through the engine's compact
 * JSON render (JSON.parse), so the answer is the JSON data model:
 * integers beyond int64 and byte strings arrive as their documented
 * text forms (the decoder's representation ledger). options: strict —
 * the engine's STRICT profile (default false): rejects non-minimal
 * length arguments and non-text map keys; lenient materializes
 * diagnostic TEXT for scalar keys (the int key 1 arrives as the text
 * key "1" — JS objects have string keys by law). Throws YamlError on
 * malformed input — the message carries the byte offset (CBOR has no
 * line/column). */
export async function loadCbor(bytes, options) {
  const m = await mod();
  return loadCborCore(m, bytes, parseCborLoadOptions(options, "loadCbor"));
}

/** Decode a CBOR Sequence (RFC 8742): every concatenated data item,
 * in stream order (the binary face of loadAll(); ruby's
 * load_sequence / py's load_all). An empty sequence (and empty input)
 * answers []. options: strict (default false) — the engine's STRICT
 * profile across every item. Throws YamlError on malformed input,
 * with the engine's item index + byte offset on the message. */
export async function loadCborAll(bytes, options) {
  const m = await mod();
  return loadCborAllCore(m, bytes, parseCborLoadOptions(options, "loadCborAll"));
}

/** Encode one JSON-serializable value (or JSON text) as ONE CBOR data
 * item: the binary face of dump(), the wasm twin of the ruby
 * `Yeptris::CBOR.dump` / py `yeptris.cbor.dump`. Answers a Uint8Array
 * (a fresh copy — nothing retained). options: canonical (DEFAULT
 * true, the ruby/py parity) — RFC 8949 s4.2.1 core deterministic
 * profile: minimal lengths, definite lengths, preferred floats, map
 * keys sorted bytewise on their encoded forms; false keeps insertion
 * order. encode(decode(x)) is byte-stable across repeated calls. */
export async function dumpCbor(value, options) {
  const m = await mod();
  return dumpCborCore(m, value, parseCborDumpOptions(options, "dumpCbor"));
}

/** Encode an array of values as a CBOR Sequence (RFC 8742): the
 * CONCATENATION of the items (the engine's sequence law; ruby's
 * dump_sequence / py's dump_all). options: canonical (default true) —
 * each item rides dumpCbor's canonical profile. */
export async function dumpCborAll(values, options) {
  const m = await mod();
  return dumpCborAllCore(m, values, parseCborDumpOptions(options, "dumpCborAll"));
}

// ---- the TOML 1.0 face (toml.h; yeptris-ts#106) --------------------------
//
// The wasm twin of the ruby `Yeptris::TOML` face (leptris/yeptris#1950
// parse, #1997 emit): parse rides yeptris_toml_parse — the engine's
// TOML 1.0.0 reader builds the same DOM JSON/YAML build — and
// materializes through the compact JSON render (JSON.parse: load's
// materialization door); stringify rides yeptris_toml_emit over a
// document built from JSON.stringify's wire (the dumpCbor route). The
// engine's toml sources ride every bundle already (build.sh's
// subsystem globs reach src/yeptris/toml); these doors are the exports.
//
// Representation (the toml.h ledger, as JS values):
//   - tables are plain objects in document order, arrays arrays,
//     strings strings, booleans booleans; integers and floats are
//     numbers (TOML parse normalizes integers to canonical decimal;
//     a value past 2^53 rounds to the nearest double exactly as
//     JSON.parse reads it);
//   - the four TOML date/time kinds (offset date-time, local
//     date-time, local date, local time) are tag-STR scalars in the
//     DOM; JSON has no date kind, so they arrive as their VERBATIM
//     source text — the strings "1979-05-27T07:32:00Z",
//     "1979-05-27T07:32:00", "1979-05-27", "07:32:00" (the ruby
//     face's answer too);
//   - non-finite floats have no JSON spelling: TOML's `inf`, `-inf`
//     and `nan` arrive as the strings "Infinity", "-Infinity", "NaN"
//     (the JSON face's convention — load() spells YAML's .inf as
//     ".inf");
//   - TOML has no null value.
//
// Errors throw YamlError carrying the engine's 1-based line/column.
// The engine's TOML message already ends " at line L, column C", so
// that suffix is dropped before YamlError appends its own position —
// one spelling of the position, the class's.

/** The capability probe (the CBOR precedent): the TOML doors ride NEW
 * exports, so a dist built before the face lacks them — refused loudly
 * at call time, naming the way out. */
function tomlProbe(mod, who, fn) {
  if (typeof mod[fn] !== "function") {
    throw new Error(
      `yeptris: ${who} needs a dist rebuilt with build.sh — the loaded ` +
        "wasm predates the TOML face (stale artifact)");
  }
}

/** The TOML failure -> YamlError: strip the engine message's own
 * " at line L, column C" suffix (YamlError appends its position). */
function tomlErrorFrom(mod) {
  const line = mod._yeptris_wasm_last_error_line();
  const column = mod._yeptris_wasm_last_error_column();
  const raw = mod.UTF8ToString(mod._yeptris_wasm_last_error());
  return new YamlError(raw.replace(/ at line \d+, column \d+$/, ""), line, column);
}

function parseTomlCore(mod, input) {
  tomlProbe(mod, "parseToml", "_yeptris_wasm_toml_parse");
  const isStr = typeof input === "string";
  const [ptr, len, owned] = isStr
    ? textIn(mod, input)
    : bytesInTextArena(mod, input, "parseToml", "TOML bytes");
  try {
    const st = mod._yeptris_wasm_toml_parse(ptr, len);
    if (st !== 0) {
      throw tomlErrorFrom(mod);
    }
    return JSON.parse(decodeOut(mod));
  } finally {
    freeIn(mod, ptr, owned);
    mod._yeptris_wasm_out_free(); // idempotent (frees NULL = no-op)
  }
}

function stringifyTomlCore(mod, value) {
  tomlProbe(mod, "stringifyToml", "_yeptris_wasm_toml_emit");
  const text = JSON.stringify(value);
  if (text === undefined) {
    throw new TypeError(
      "yeptris: stringifyToml needs a JSON-serializable table value — " +
        "JSON.stringify answered undefined");
  }
  const [ptr, len, owned] = textIn(mod, text);
  try {
    const st = mod._yeptris_wasm_toml_emit(ptr, len);
    if (st !== 0) {
      throw tomlErrorFrom(mod);
    }
    return decodeOut(mod);
  } finally {
    freeIn(mod, ptr, owned);
    mod._yeptris_wasm_out_free(); // idempotent (frees NULL = no-op)
  }
}

// ---- the JMESPath query face (jmespath.h; yeptris-ts#106) ----------------
//
// The wasm twin of the ruby `Yeptris::JMESPath` face
// (leptris/yeptris#1945): one call compiles the expression (the query
// module's flat IR), builds the data document, evaluates in ONE C pass
// and serializes the result as compact strict JSON
// (yeptris_jmes_result_json), which JSON.parse materializes. The data
// routes are the ruby face's:
//
//   - a STRING is data TEXT: strict JSON first (yeptris_parse_json — a
//     strict parse leaves the lazy tape the evaluator walks in place,
//     no tree materialization), otherwise YAML (yeptris_parse; the DOM
//     leg, the FIRST document of a stream; an empty stream evaluates
//     null). A text neither format parses throws YamlError carrying
//     the YAML parse's diagnostic and line/column;
//   - any other value crosses as JSON.stringify's wire (the JSON data
//     model: toJSON, `undefined` members, BigInt and cycle semantics
//     stay V8's) and evaluates on the strict-JSON route. `undefined`
//     (and a function or symbol) has no JSON wire: TypeError.
//
// Errors are the engine's five JMESPath classes, keyed by error.h's
// appended YeptrisStatus values (ABI, appending-only):
// JmespathSyntaxError (12), JmespathUnknownFunctionError (13),
// JmespathInvalidArityError (14), JmespathInvalidTypeError (15),
// JmespathInvalidValueError (16). Every error carries #status and the
// 1-based #line/#column (compile diagnostics point at the expression
// column; evaluation errors carry 0/0). Any other status is a call
// failure — YamlError with the engine's position (a bad data text, an
// encoding or memory failure).
//
// Results are the JSON six kinds as JS values; non-finite numbers have
// no JSON spelling and arrive as the engine's quoted words ".inf" /
// "-.inf" / ".nan" (the JSON emitter's spelling for such a float).

/** The capability probe (the CBOR precedent): the JMESPath door rides a
 * NEW export, so a dist built before the face lacks it — refused loudly
 * at call time, naming the way out. */
function jmespathProbe(mod, who) {
  if (typeof mod._yeptris_wasm_jmespath_search !== "function") {
    throw new Error(
      `yeptris: ${who} needs a dist rebuilt with build.sh — the loaded ` +
        "wasm predates the JMESPath face (stale artifact)");
  }
}

/** The JMESPath query face's base error: the engine's status code plus
 * the 1-based position the engine reports (compile diagnostics point at
 * the expression column; 0/0 when none). The five engine classes are
 * its subclasses. */
export class JmespathError extends Error {
  constructor(message, status, line, column) {
    super(line ? `${message} (line ${line}, column ${column})` : message);
    this.name = "JmespathError";
    this.status = status;
    this.line = line;
    this.column = column;
  }
}

/** A lexical or syntax error at compile (status 12,
 * YEPTRIS_ERROR_JMESPATH_SYNTAX). */
export class JmespathSyntaxError extends JmespathError {
  constructor(message, status, line, column) {
    super(message, status, line, column);
    this.name = "JmespathSyntaxError";
  }
}

/** A function name outside the built-in table (status 13,
 * YEPTRIS_ERROR_JMESPATH_UNKNOWN_FUNCTION). */
export class JmespathUnknownFunctionError extends JmespathError {
  constructor(message, status, line, column) {
    super(message, status, line, column);
    this.name = "JmespathUnknownFunctionError";
  }
}

/** A wrong argument count for a built-in (status 14,
 * YEPTRIS_ERROR_JMESPATH_ARITY). */
export class JmespathInvalidArityError extends JmespathError {
  constructor(message, status, line, column) {
    super(message, status, line, column);
    this.name = "JmespathInvalidArityError";
  }
}

/** A function argument's type disagrees with its signature (status 15,
 * YEPTRIS_ERROR_JMESPATH_TYPE). */
export class JmespathInvalidTypeError extends JmespathError {
  constructor(message, status, line, column) {
    super(message, status, line, column);
    this.name = "JmespathInvalidTypeError";
  }
}

/** A semantically invalid value — a slice step of zero (status 16,
 * YEPTRIS_ERROR_JMESPATH_VALUE). */
export class JmespathInvalidValueError extends JmespathError {
  constructor(message, status, line, column) {
    super(message, status, line, column);
    this.name = "JmespathInvalidValueError";
  }
}

// error.h's appended YeptrisStatus values -> the error class (the ruby
// ERROR_CLASSES table; ABI-pinned, appending-only).
const JMESPATH_ERROR_CLASSES = {
  12: JmespathSyntaxError,
  13: JmespathUnknownFunctionError,
  14: JmespathInvalidArityError,
  15: JmespathInvalidTypeError,
  16: JmespathInvalidValueError,
};

function jmespathErrorFrom(mod, status) {
  const Ctor = JMESPATH_ERROR_CLASSES[status];
  if (Ctor === undefined) {
    return failFrom(mod); // a parse/encoding/memory failure: YamlError
  }
  return new Ctor(
    mod.UTF8ToString(mod._yeptris_wasm_last_error()),
    status,
    mod._yeptris_wasm_last_error_line(),
    mod._yeptris_wasm_last_error_column());
}

function searchJmespathCore(mod, expr, data) {
  jmespathProbe(mod, "searchJmespath");
  if (typeof expr !== "string") {
    throw new TypeError(
      `yeptris: searchJmespath expression must be a string — got ${typeof expr}`);
  }
  let text;
  if (typeof data === "string") {
    text = data;
  } else {
    text = JSON.stringify(data);
    if (text === undefined) {
      throw new TypeError(
        "yeptris: searchJmespath data must be a string of JSON/YAML text or a " +
          "JSON-serializable value — JSON.stringify answered undefined");
    }
  }
  // the expression crosses through the malloc door (a second small input
  // would alias the text arena's one span); the data text rides textIn
  const [eptr, elen] = cstr(mod, expr);
  try {
    const [dptr, dlen, downed] = textIn(mod, text);
    try {
      const st = mod._yeptris_wasm_jmespath_search(eptr, elen, dptr, dlen);
      if (st !== 0) {
        throw jmespathErrorFrom(mod, st);
      }
      return JSON.parse(decodeOut(mod));
    } finally {
      freeIn(mod, dptr, downed);
      mod._yeptris_wasm_out_free(); // idempotent (frees NULL = no-op)
    }
  } finally {
    freeCstr(mod, eptr);
  }
}

/** Parse a TOML 1.0.0 document into a JavaScript value — the engine's
 * TOML face (`yeptris_toml_parse`; the ruby `Yeptris::TOML.load` twin,
 * #106). `text` is a string or UTF-8 bytes (Uint8Array, ArrayBuffer,
 * any typed array / DataView view). The answer is the JSON data model:
 * tables are plain objects in document order, arrays arrays, strings
 * strings, integers and floats numbers, booleans booleans (TOML has no
 * null). The four TOML date/time kinds arrive as their VERBATIM source
 * text ("1979-05-27T07:32:00Z", "1979-05-27T07:32:00", "1979-05-27",
 * "07:32:00") — JSON has no date kind. Non-finite floats (inf / -inf /
 * nan) arrive as the strings "Infinity" / "-Infinity" / "NaN" — JSON
 * has no non-finite number (the JSON face's convention). Throws
 * YamlError carrying the engine's 1-based line/column on malformed
 * TOML (or an encoding/depth failure). */
export function parseToml(text) {
  return asyncDoor(parseTomlCore, text);
}

/** Emit a table value as a TOML 1.0.0 document — the engine's TOML
 * emit face (`yeptris_toml_emit`; #1997, #106). `value` is a
 * JSON-serializable object (the document root MUST be a table —
 * strings, numbers, arrays and booleans as the root throw YamlError):
 * entries in insertion order, nested objects as `[table]` headers,
 * non-empty arrays whose elements are all objects as
 * `[[array-of-tables]]` headers, other arrays single-line `[1, 2]`,
 * objects inside arrays as inline tables. Null has no TOML spelling (a
 * null anywhere throws YamlError, as does a duplicate key); date/times
 * are plain strings here (the parse face's answer is the verbatim
 * text). An empty object emits the empty document (""). Throws
 * TypeError when JSON.stringify answers undefined (undefined, a
 * function, a symbol) and YamlError on anything the emitter cannot
 * spell. */
export function stringifyToml(value) {
  return asyncDoor(stringifyTomlCore, value);
}

/** Evaluate a JMESPath expression over JSON/YAML text or a JavaScript
 * value — the engine's JMESPath query face (`yeptris_jmespath_*`; the
 * ruby `Yeptris::JMESPath.search` twin, #106). `expression` is the
 * JMESPath source; `data` is either:
 *
 *   - a STRING of data TEXT: strict JSON first (the engine's lazy-tape
 *     route), otherwise YAML (the DOM route, YAML 1.2 core typing, the
 *     FIRST document of a stream; an empty stream evaluates null). A
 *     text neither format parses throws YamlError with the YAML parse's
 *     line/column;
 *   - any other JSON-serializable value: crosses as JSON.stringify's
 *     wire (the JSON data model — toJSON, `undefined` members and Date
 *     semantics stay V8's) and evaluates on the strict-JSON route.
 *
 * The answer is the JSON six kinds as JS values (objects in member
 * order, arrays, strings, numbers, booleans, null; a non-finite number
 * arrives as the engine's quoted word ".inf" / "-.inf" / ".nan").
 * Errors: JmespathSyntaxError, JmespathUnknownFunctionError,
 * JmespathInvalidArityError (compile), JmespathInvalidTypeError and
 * JmespathInvalidValueError (evaluation) — each carrying #status and
 * the engine's 1-based #line/#column (compile diagnostics point at the
 * expression column). A bad data text or an unspellable value throws
 * YamlError / TypeError. */
export function searchJmespath(expression, data) {
  return asyncDoor(searchJmespathCore, expression, data);
}

/** Parse YAML text and return the document as a JavaScript value
 * (the engine's canonical JSON, JSON.parse'd). Throws YamlError with
 * line/column on malformed input. A multi-document stream answers
 * with the FIRST document (the engine's json contract); every
 * document of a stream comes from loadAll.
 *
 * Strict-JSON text answers through V8's own JSON.parse — the same
 * value, and the fastest route there is (jsonInputValue's note);
 * everything else is the engine's.
 *
 * options arms a validation gate (the ruby/py load law: validate
 * BEFORE loading) — schema: "core" | "json" | a compiled Schema,
 * jsonSchema: object | string. With diagnostics present the load
 * raises ValidationError carrying the whole report; with `collect:
 * true` it answers `{ document, diagnostics }` instead (collect
 * requires an armed gate). */
export async function load(yaml, options) {
  const m = await mod();
  return loadCore(m, yaml, options);
}

/** Parse a multi-document YAML stream and return EVERY document as a
 * JavaScript value, in stream order (js-yaml's loadAll shape). An
 * empty or comment-only stream answers []; an empty document
 * ("---\n---") answers null at its position. options arms a
 * whole-stream validation gate (schema:/jsonSchema:) that runs
 * BEFORE the parse and raises ValidationError carrying the whole
 * report (collect rides load() only). Throws YamlError with
 * line/column on malformed input. */
export async function loadAll(yaml, options) {
  const m = await mod();
  return loadAllCore(m, yaml, options);
}

/** Parse YAML text and return it as byte-minimal JSON (#86): no
 * padding space after ':' and none between members — JSON.stringify's
 * shape (a float keeps the engine's shortest spelling there, e.g.
 * `1e+21`). Strict-JSON text answers its own compact form (the
 * document's spelling, insignificant whitespace removed — see
 * loadJSONCore); anything else is the engine's compact render. Throws
 * YamlError with line/column on malformed input. A multi-document
 * stream answers with the FIRST document. */
export function loadJSON(yaml) {
  return asyncDoor(loadJSONCore, yaml);
}

/** Parse STRICT JSON (RFC 8259) into a JavaScript value — the engine's
 * strict-JSON DOM door (yeptris_parse_json; ruby Yeptris::JSON.load, py
 * yeptris.json.loads, rs yeptris::json::parse parity — yeptris-ts#103),
 * not the YAML door load() rides. The value is what load() answers
 * (objects/arrays/strings/numbers/booleans/null; duplicate keys keep the
 * last, V8's own law), materialized by JSON.parse over the caller's own
 * text once the engine's strict gate accepts it (the engine's compact
 * render carries the same value — yeptris-ts#2013). `data` is a string
 * (encoded once, natively) or UTF-8 BYTES — Uint8Array/ArrayBuffer/any
 * typed array or DataView view.
 *
 * What the strict grammar refuses throws YamlError with the violating
 * byte's line/column: comments, trailing commas, single/unquoted keys,
 * NaN/Infinity, leading zeros, `+1`/`.5`/`1.`, a BOM, raw controls in
 * strings, a lone surrogate escape, ill-formed UTF-8, trailing garbage
 * and a second document (`{}` `{}`); trailing whitespace is fine. Two
 * engine laws differ from JSON.parse: nesting past the strict reader's
 * cap refuses (256 levels on this engine) and a non-finite number
 * (1e400) answers Infinity exactly as JSON.parse does. */
export function parseJson(data) {
  return asyncDoor(parseJsonCore, data);
}

/** Serialize a JSON-serializable value as STRICT JSON through the
 * engine's JSON writer (yeptris_serialize_json_ex; ruby Yeptris::JSON.dump,
 * py yeptris.json.dumps, rs yeptris::json::serialize parity): compact by
 * default — JSON.stringify's shape (no padding, no trailing newline) with
 * the json gem's float spellings (json.h's ONE printer: 1e-7 is
 * "0.0000001", 1e14 "100000000000000.0"; integral text stays integral).
 * The value crosses as JSON.stringify's text, so toJSON, `undefined`,
 * BigInt and cycle semantics are V8's own (NaN/Infinity answer "null").
 *
 * options: `pretty` (true: JSON.pretty_generate's shape — one entry per
 * line, ": " after keys, empty collections inline) and, with it,
 * `indent` — a string written verbatim per depth (default two spaces) or
 * a non-negative integer (that many spaces). Unknown or mistyped options
 * throw TypeError. Throws YamlError when JSON.stringify's text fails the
 * strict gate (a lone surrogate — malformed JS text has no UTF-8
 * spelling). */
export function serializeJson(value, options) {
  return asyncDoor(serializeJsonCore, value, options);
}

// ---- the async entries (initialize on demand) ---------------------------

/** Parse YAML text and return EVERY event of the stream as an array
 * of plain objects, in stream order (leptris/yeptris#886). One event
 * is:
 *
 *   { type: "stream-start" | "stream-end" | "document-start" |
 *           "document-end" | "sequence-start" | "sequence-end" |
 *           "mapping-start" | "mapping-end" | "scalar" | "alias",
 *     line, column,        // 1-based start mark (0 = no position)
 *     endLine, endColumn,  // libyaml end_mark: col one past the end
 *     value?,              // scalar content; the alias NAME for alias
 *     anchor?, tag?,       // node properties, present when written
 *     style?,              // scalars: plain|single|double|literal|folded
 *     tagId?,              // scalars: the resolved kind (str|int|...)
 *     implicit?,           // scalars: plain style (the typing trigger)
 *     flow?,               // collection starts: flow context
 *     explicit? }          // document start/end: --- / ... marker seen
 *
 * Absent properties are omitted, never null. The faces of
 * ruby/py/rs consume the same normalized vocabulary (see
 * test/fixtures/events.json, whose header documents it as data).
 * options is accepted for call-site symmetry and reserved. Throws
 * YamlError on malformed input (position from the recorder's status;
 * its message is the generic "parse failed" — the recorder carries
 * status + position, not the error text). */
export async function events(yaml, options) {
  const m = await mod();
  return eventsCore(m, yaml, options);
}

/** Convert JSON text (or any JSON-serializable value) to the engine's
 * byte-stable YAML, in BLOCK style by default (#86) — js-yaml's shape:
 *
 *   name: yeptris
 *   langs:
 *   - c
 *   - rust
 *
 * A JavaScript value crosses as JSON.stringify's text (V8's own wire:
 * toJSON, `undefined` and cycle semantics stay native) and is re-typed
 * into a built document, because a built document emits block
 * collections (yeptris_wasm_dump_block's note). A string dumps PLAIN
 * exactly when it re-parses as the same string — the engine's
 * resolver rules; anything else takes single quotes (double where
 * escapes are needed); numbers and true/false/null keep their bytes.
 * Text that is YAML rather than JSON rides the fidelity door instead,
 * as before.
 *
 * options (js-yaml parity names over emit.h's yeptris_emit_options):
 *   flow — true: every collection renders flow, keys and strings
 *     double-quoted — the 0.6.110 output (js-yaml's `flowLevel: 0`).
 *     Default false: block (`flowLevel: -1`).
 *   lineWidth — in flow, fold collections once the current line
 *     exceeds this column (the engine's best_width; default 80); in
 *     block, the fold column of long plain scalars. -1 disables
 *     folding.
 *   canonical — the engine's fixed form: flow collections, quoted
 *     strings, typed words, shortest floats — a parse of the output
 *     re-serializes byte-identically. Default: false.
 *
 * `indent` and `flowLevel` have no engine option (the block indent is
 * fixed at 2; there is no flow-level override) — they are not accepted
 * here rather than silently ignored. Throws TypeError on a mistyped
 * known option; throws YamlError on malformed JSON input. */
export async function dump(json, options) {
  const m = await mod();
  return dumpCore(m, json, options);
}

/** The libyeptris version string. */
export async function version() {
  const m = await mod();
  return m.UTF8ToString(m._yeptris_wasm_version());
}

// ---- the Sync entries (usable once the module is initialized) ----------
//
// The wasm executes synchronously; every async form is async only
// because the FIRST call may initialize the module. After one await
// (init(), or any async call) the same bodies run synchronously. Each
// Sync twin refuses to run uninitialized — the lazy import is an
// async door and half-initializing it would be a lie — and names the
// way out in the error.

/** Parse YAML text (load's Sync twin). Throws unless the module is
 * initialized (await init() first). */
export function loadSync(yaml, options) {
  return loadCore(requireMod("loadSync"), yaml, options);
}

/** loadAll's Sync twin. Throws unless the module is initialized. */
export function loadAllSync(yaml, options) {
  return loadAllCore(requireMod("loadAllSync"), yaml, options);
}

/** loadJSON's Sync twin. Throws unless the module is initialized. */
export function loadJSONSync(yaml) {
  return loadJSONCore(requireMod("loadJSONSync"), yaml);
}

/** parseJson's Sync twin (string or UTF-8 bytes input). Throws unless
 * the module is initialized. */
export function parseJsonSync(data) {
  return parseJsonCore(requireMod("parseJsonSync"), data);
}

/** serializeJson's Sync twin. Throws unless the module is initialized. */
export function serializeJsonSync(value, options) {
  return serializeJsonCore(requireMod("serializeJsonSync"), value, options);
}

/** events' Sync twin. Throws unless the module is initialized. */
export function eventsSync(yaml, options) {
  return eventsCore(requireMod("eventsSync"), yaml, options);
}

/** dump's Sync twin. Throws unless the module is initialized. */
export function dumpSync(json, options) {
  return dumpCore(requireMod("dumpSync"), json, options);
}

/** validate's Sync twin. Throws unless the module is initialized. */
export function validateSync(input, options) {
  return validateWithOptions(
    requireMod("validateSync"), input, parseValidateOptions(options, "validate", false));
}

/** isValid's Sync twin. Throws unless the module is initialized. */
export function isValidSync(input, options) {
  return validateSync(input, options).length === 0;
}

/** compileSchema's Sync twin. Throws unless the module is initialized. */
export function compileSchemaSync(jsonSchema) {
  return compileSchemaCore(requireMod("compileSchemaSync"), jsonSchema);
}

/** compilePlan's Sync twin. Throws unless the module is initialized. */
export function compilePlanSync(spec) {
  return compilePlanCore(requireMod("compilePlanSync"), spec);
}

/** parseJsonTape's Sync twin. Throws unless the module is initialized. */
export function parseJsonTapeSync(json) {
  return parseJsonTapeCore(requireMod("parseJsonTapeSync"), json);
}

/** parseJsonTapeColumns' Sync twin. Throws unless the module is
 * initialized. */
export function parseJsonTapeColumnsSync(json) {
  return parseJsonTapeColumnsCore(requireMod("parseJsonTapeColumnsSync"), json);
}

/** loadCbor's Sync twin. Throws unless the module is initialized. */
export function loadCborSync(bytes, options) {
  return loadCborCore(
    requireMod("loadCborSync"),
    bytes,
    parseCborLoadOptions(options, "loadCborSync"));
}

/** loadCborAll's Sync twin. Throws unless the module is initialized. */
export function loadCborAllSync(bytes, options) {
  return loadCborAllCore(
    requireMod("loadCborAllSync"),
    bytes,
    parseCborLoadOptions(options, "loadCborAllSync"));
}

/** dumpCbor's Sync twin. Throws unless the module is initialized. */
export function dumpCborSync(value, options) {
  return dumpCborCore(
    requireMod("dumpCborSync"),
    value,
    parseCborDumpOptions(options, "dumpCborSync"));
}

/** dumpCborAll's Sync twin. Throws unless the module is initialized. */
export function dumpCborAllSync(values, options) {
  return dumpCborAllCore(
    requireMod("dumpCborAllSync"),
    values,
    parseCborDumpOptions(options, "dumpCborAllSync"));
}

/** parseToml's Sync twin (string or UTF-8 bytes input). Throws unless
 * the module is initialized. */
export function parseTomlSync(text) {
  return parseTomlCore(requireMod("parseTomlSync"), text);
}

/** stringifyToml's Sync twin. Throws unless the module is
 * initialized. */
export function stringifyTomlSync(value) {
  return stringifyTomlCore(requireMod("stringifyTomlSync"), value);
}

/** searchJmespath's Sync twin. Throws unless the module is
 * initialized. */
export function searchJmespathSync(expression, data) {
  return searchJmespathCore(requireMod("searchJmespathSync"), expression, data);
}

/** version's Sync twin. Throws unless the module is initialized. */
export function versionSync() {
  const m = requireMod("versionSync");
  return m.UTF8ToString(m._yeptris_wasm_version());
}

/** The wasm module instance this package caches (diagnostics:
 * heap/memory inspection, the engine's raw exports). The load/dump
 * calls all share this one instance. */
export async function wasmModule() {
  return mod();
}
