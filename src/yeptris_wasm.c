/* The wasm surface: one contained bridge over the zero-copy core.
 * Input bytes are copied INTO the wasm heap; the document's views live
 * inside the heap for the duration of the call; the answers (JSON from
 * YAML, YAML from JSON) leave before the document is freed. The host
 * never holds a heap pointer past the call — the C buffer-lifetime
 * contract stays internal. */
#include <emscripten/emscripten.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "yeptris/cbor.h"
#include "yeptris/dom.h"
#include "yeptris/emit.h"
#include "yeptris/error.h"
#include "yeptris/events.h"
#include "yeptris/jmespath.h"
#include "yeptris/json.h"
#include "yeptris/parse.h"
#include "yeptris/plan.h"
#include "yeptris/tape.h"
#include "yeptris/toml.h"
#include "yeptris/validate.h"
#include "yeptris/version.h"

/* Engine-internal headers for the strict-JSON gate (yeptris-ts#115):
 * yep_json_document is the RFC 8259 grammar's one truth (scan/json.c),
 * yep_utf8_validate its encoding companion, yep_text_active the wasm
 * SIMD128 kernel table our src/yeptris_wasm_simd.c provides. The engine
 * is pinned per release (leptris-runtime.toml), so these stay in
 * lockstep with the shim. */
#include "common/simd_text.h"
#include "encoding/encoding.h"
#include "scan/json.h"

static char *g_out;
static size_t g_out_len;

static char last_error[256];
static int last_error_line;
static int last_error_column;

static void capture_error(void) {
    uint32_t line = 0;
    uint32_t col = 0;
    const char *msg = yeptris_last_error(&line, &col);
    snprintf(last_error, sizeof last_error, "%s", msg ? msg : "parse failed");
    last_error_line = (int)line;
    last_error_column = (int)col;
}

static void capture_plain(const char *msg) {
    snprintf(last_error, sizeof last_error, "%s", msg);
    last_error_line = 0;
    last_error_column = 0;
}

/* The published answer's (ptr, len) at a fixed address
 * (yeptris-ts#2013): the host reads both words straight off the heap
 * instead of paying two crossings (out + out_len) for every text
 * answer. Republished on every publish_out, cleared on out_free.
 * wasm32 addresses are 32-bit, so the pointer rides one word. */
static uint32_t g_out_info[2]; /* ptr, len */

static void publish_out(char *out, size_t out_len) {
    g_out = out;
    g_out_len = out_len;
    g_out_info[0] = (uint32_t)(uintptr_t)out;
    g_out_info[1] = (uint32_t)out_len;
}

/* Every JSON answer this shim publishes is COMPACT (yeptris-ts#86 item
 * 3): no padding space after ':' and none between members —
 * yeptris_serialize_json_ex(compact = 1), the face the ruby gem's
 * JSON.dump and the py binding's yeptris.json.dumps already ride —
 * and no trailing newline (the engine's render closes with one; the
 * JSON-input door answers the caller's own text, which carries none).
 * JSON.stringify's and JSON.generate's shape, byte for byte. The
 * spaced render cost +9.6% bytes on the audit's record-shaped corpora
 * and those bytes crossed the boundary twice (the wasm write and the
 * JS decode). JSON.parse answers the same value for either spelling. */
static char *yw_json(YeptrisDocument doc, size_t *out_len) {
    char *out = yeptris_serialize_json_ex(doc, out_len, 1);
    if (out != NULL && *out_len > 0 && out[*out_len - 1] == '\n') {
        out[--*out_len] = '\0'; /* the buffer is NUL-terminated past len */
    }
    return out;
}

/* ---- multi-document streams -------------------------------------------
 *
 * yeptris_parse returns the WHOLE stream as one document set (the DOM
 * forest: yeptris_document_count / yeptris_document_root). The JSON
 * emitter answers for exactly one document (yep_emit_run's dcount==1
 * guard), so per-document JSON is produced by re-typing the forest
 * into a fresh document through the public build API:
 *
 *   - scalars copy value + style; plain re-resolves through the same
 *     schema resolver exactly like parse, quoted/block forces string
 *     — the JSON typing is identical by construction;
 *   - explicit tags ride BUILD_TAG;
 *   - aliases project to null and anchors drop — which IS the JSON
 *     projection law (emit_alias_ex writes null, JSON spells no
 *     anchors).
 *
 * The one extra nesting level the wrapper sequence adds is why the
 * recursion cap is the parser's cap + 1. */

#define YW_MAX_DEPTH 1001 /* parser default max_depth (1000) + wrapper */

typedef struct {
    YeptrisBuildEntry *entries;
    size_t n, cap;
    char *blob;
    size_t blen, bcap;
    int failed; /* 0 ok, else the YeptrisStatus */
    int depth;
} yw_rec;

static int yw_push_entry(yw_rec *r, uint8_t op, uint8_t style, size_t off, uint32_t len) {
    if (r->n == r->cap) {
        size_t ncap = r->cap ? r->cap * 2 : 64;
        YeptrisBuildEntry *ne = (YeptrisBuildEntry *)realloc(r->entries, ncap * sizeof *ne);
        if (ne == NULL) {
            r->failed = YEPTRIS_ERROR_MEMORY;
            return -1;
        }
        r->entries = ne;
        r->cap = ncap;
    }
    YeptrisBuildEntry *e = &r->entries[r->n++];
    e->op = op;
    e->style = style;
    e->reserved = 0;
    e->off = (uint32_t)off;
    e->len = len;
    return 0;
}

static long yw_push_blob(yw_rec *r, const char *p, size_t len) {
    if (r->blen + len > UINT32_MAX) { /* blob offsets are 32-bit */
        r->failed = YEPTRIS_ERROR_MEMORY;
        return -1;
    }
    if (r->blen + len > r->bcap) {
        size_t ncap = r->bcap ? r->bcap : 4096;
        while (ncap < r->blen + len) {
            ncap *= 2;
        }
        char *nb = (char *)realloc(r->blob, ncap);
        if (nb == NULL) {
            r->failed = YEPTRIS_ERROR_MEMORY;
            return -1;
        }
        r->blob = nb;
        r->bcap = ncap;
    }
    if (len > 0) {
        memcpy(r->blob + r->blen, p, len);
    }
    long off = (long)r->blen;
    r->blen += len;
    return off;
}

static int yw_tag_entry(yw_rec *r, YeptrisNode node) {
    size_t tl = 0;
    const char *t = yeptris_node_tag(node, &tl);
    if (t == NULL || tl == 0) {
        return 0;
    }
    long off = yw_push_blob(r, t, tl);
    if (off < 0) {
        return -1;
    }
    return yw_push_entry(r, YEPTRIS_BUILD_TAG, 0, (size_t)off, (uint32_t)tl);
}

/* Records one subtree into the build entry/blob buffers. */
static int yw_flatten(yw_rec *r, YeptrisNode node) {
    if (r->failed != 0) {
        return -1;
    }
    if (++r->depth > YW_MAX_DEPTH) {
        r->failed = YEPTRIS_ERROR_DEPTH;
        return -1;
    }
    switch (yeptris_node_kind(node)) {
    case YEPTRIS_NODE_ALIAS: {
        /* the JSON projection law: aliases dereference to null */
        long off = yw_push_blob(r, "null", 4);
        if (off < 0 ||
            yw_push_entry(r, YEPTRIS_BUILD_SCALAR, YEPTRIS_STYLE_PLAIN, (size_t)off, 4) != 0) {
            return -1;
        }
        break;
    }
    case YEPTRIS_NODE_SCALAR: {
        size_t vl = 0;
        const char *v = yeptris_node_value(node, &vl);
        /* a parsed empty document root carries STYLE_ANY (no recorded
         * style); the build API only types PLAIN scalars, and ANY
         * means "no recorded style" — i.e. plain — so normalize */
        uint8_t sty = (uint8_t)yeptris_node_style(node);
        if (sty == YEPTRIS_STYLE_ANY) {
            sty = YEPTRIS_STYLE_PLAIN;
        }
        long off = yw_push_blob(r, v ? v : "", vl);
        if (off < 0 || yw_push_entry(r, YEPTRIS_BUILD_SCALAR, sty, (size_t)off, (uint32_t)vl) != 0) {
            return -1;
        }
        if (yw_tag_entry(r, node) != 0) {
            return -1;
        }
        break;
    }
    default: { /* sequence or mapping */
        uint8_t op = yeptris_node_kind(node) == YEPTRIS_NODE_MAPPING ? YEPTRIS_BUILD_MAP
                                                                     : YEPTRIS_BUILD_SEQ;
        if (yw_push_entry(r, op, 0, 0, 0) != 0 || yw_tag_entry(r, node) != 0) {
            return -1;
        }
        size_t n = yeptris_node_children(node, NULL, 0);
        if (n > 0) {
            YeptrisNode *kids = (YeptrisNode *)malloc(n * sizeof *kids);
            if (kids == NULL) {
                r->failed = YEPTRIS_ERROR_MEMORY;
                return -1;
            }
            size_t got = yeptris_node_children(node, kids, n);
            for (size_t i = 0; i < got; i++) {
                if (yw_flatten(r, kids[i]) != 0) {
                    free(kids);
                    return -1;
                }
            }
            free(kids);
        }
        if (yw_push_entry(r, YEPTRIS_BUILD_END, 0, 0, 0) != 0) {
            return -1;
        }
        break;
    }
    }
    r->depth--;
    return 0;
}

static void yw_rec_free(yw_rec *r) {
    free(r->entries);
    free(r->blob);
    r->entries = NULL;
    r->blob = NULL;
}

/* Builds a fresh document from the recorder and serializes it as JSON
 * (engine-owned output buffer). r is freed either way. */
static char *yw_serialize_rebuilt(yw_rec *r, size_t *out_len) {
    if (r->failed != 0) {
        yw_rec_free(r);
        return NULL;
    }
    YeptrisDocument b = yeptris_document_new();
    if (b == NULL) {
        yw_rec_free(r);
        return NULL;
    }
    YeptrisStatus bst = yeptris_document_build(b, r->entries, r->n, r->blob, r->blen);
    yw_rec_free(r);
    if (bst != YEPTRIS_OK) {
        return NULL;
    }
    char *out = yw_json(b, out_len);
    yeptris_document_free(b);
    return out;
}

/* Builds the stream answer: a JSON array of every document. count==0
 * builds the empty wrapper ("[]"); every other stream wraps its
 * documents in one sequence, which serialize_json spells as the
 * array. */
static int yeptris_wasm_load_all_answer(YeptrisDocument doc, size_t count) {
    yw_rec r;
    memset(&r, 0, sizeof r);
    if (yw_push_entry(&r, YEPTRIS_BUILD_SEQ, 0, 0, 0) != 0) {
        capture_plain("document rebuild failed");
        return YEPTRIS_ERROR_MEMORY;
    }
    for (size_t i = 0; i < count; i++) {
        YeptrisNode root = yeptris_document_root(doc, i);
        if (root == NULL || yw_flatten(&r, root) != 0) {
            capture_plain(r.failed == YEPTRIS_ERROR_DEPTH ? "document nesting exceeds the rebuild depth cap"
                                                          : "document rebuild failed");
            yw_rec_free(&r);
            return r.failed != 0 ? r.failed : YEPTRIS_ERROR_MEMORY;
        }
    }
    if (yw_push_entry(&r, YEPTRIS_BUILD_END, 0, 0, 0) != 0) {
        capture_plain("document rebuild failed");
        return YEPTRIS_ERROR_MEMORY;
    }
    size_t out_len = 0;
    char *out = yw_serialize_rebuilt(&r, &out_len);
    if (out == NULL) {
        capture_plain("serialization failed");
        return YEPTRIS_ERROR_MEMORY;
    }
    publish_out(out, out_len);
    return YEPTRIS_OK;
}

/* YAML in -> canonical JSON out (the compact render — see yw_json). A
 * multi-document stream answers with the FIRST document — the json.h
 * contract; the emitter only writes dcount==1 forests directly, so
 * bigger streams re-type document 0 through the build API. An empty
 * stream (no documents) keeps the engine's answer: an empty output. */
EMSCRIPTEN_KEEPALIVE
int yeptris_wasm_load(const char *data, size_t len) {
    YeptrisStatus st = YEPTRIS_OK;
    YeptrisDocument doc = yeptris_parse(data, len, &st);
    if (doc == NULL || st != YEPTRIS_OK) {
        capture_error();
        return (int)st;
    }
    size_t out_len = 0;
    char *out = NULL;
    if (yeptris_document_count(doc) <= 1) {
        out = yw_json(doc, &out_len);
        yeptris_document_free(doc);
    } else {
        yw_rec r;
        memset(&r, 0, sizeof r);
        int rc = 0;
        YeptrisNode root = yeptris_document_root(doc, 0);
        if (root == NULL || yw_flatten(&r, root) != 0) {
            rc = r.failed != 0 ? r.failed : YEPTRIS_ERROR_MEMORY;
        } else {
            out = yw_serialize_rebuilt(&r, &out_len);
            rc = out == NULL ? YEPTRIS_ERROR_MEMORY : YEPTRIS_OK;
        }
        yeptris_document_free(doc);
        if (rc != YEPTRIS_OK) {
            capture_plain(rc == YEPTRIS_ERROR_DEPTH
                              ? "document nesting exceeds the rebuild depth cap"
                              : "document rebuild failed");
            return rc;
        }
    }
    if (out == NULL) {
        snprintf(last_error, sizeof last_error, "serialization failed");
        last_error_line = 0;
        last_error_column = 0;
        return YEPTRIS_ERROR_MEMORY;
    }
    publish_out(out, out_len);
    return YEPTRIS_OK;
}

/* YAML in -> a JSON array of every document in the stream (the
 * loadAll answer). An empty stream (and a failed-to-parse-with-OK
 * empty input, the engine's "zero documents" shape) answers "[]";
 * parse errors surface exactly like load's. */
EMSCRIPTEN_KEEPALIVE
int yeptris_wasm_load_all(const char *data, size_t len) {
    YeptrisStatus st = YEPTRIS_OK;
    YeptrisDocument doc = yeptris_parse(data, len, &st);
    if (doc == NULL) {
        if (st == YEPTRIS_OK) { /* empty/comment-only stream: no docs */
            return yeptris_wasm_load_all_answer(NULL, 0);
        }
        capture_error();
        return (int)st;
    }
    int rc = yeptris_wasm_load_all_answer(doc, yeptris_document_count(doc));
    yeptris_document_free(doc);
    return rc;
}

/* ---- strict JSON in -> the same document, byte-minimal, out ---------------
 *
 * The JSON->JSON face (loadJSON on JSON text), and the one place the
 * boundary beats V8's JSON.parse + JSON.stringify (yeptris-ts#86 item
 * 1's dump lane): a document that is already JSON needs NO tree — its
 * compact form is itself with the insignificant whitespace removed, a
 * single linear pass. The DOM route this replaced (parse, then
 * yeptris_serialize_json's 200k-node walk) measured 19 ms of the 29 ms
 * round trip on the 2.3 MB audit fixture; the strict grammar walk is
 * 2.8 ms of it.
 *
 * The ENGINE validates first (json.h: "an accepted input is guaranteed
 * to be pure JSON" — the strict grammar is scan/json.c's one truth),
 * so the scan below only ever sees well-formed text: a quote opens a
 * string the grammar already closed, an escape's second byte is never
 * a delimiter, and no control byte rides raw inside a string. Nothing
 * is re-spelled — numbers and string escapes keep the document's own
 * bytes — so the answer re-parses to exactly the input's value, and a
 * text that carries no insignificant whitespace IS its own compact
 * form: the door says so (-1) and publishes nothing, and the host
 * answers the caller's own string.
 *
 * Statuses: YEPTRIS_OK (published), -1 (already compact), else the
 * strict verdict's code — which the host treats as "not this door's
 * input" and routes to the YAML engine (a JSON tree nesting past the
 * strict reader's cap lands there too: 256 on the v0.6.110 engine). */

/* Index of the first insignificant-whitespace byte (outside string
 * literals); (size_t)-1 when the text carries none.
 *
 * The hot case is the answer "none" (an API body that is already
 * minified): a per-byte loop cost ~3.5 ms of the 11 ms door on the 2.3
 * MB audit fixture. The SWAR words skip eight bytes at a time wherever
 * nothing interesting can hide — outside a string, a byte below 0x21
 * (the four whitespace bytes; controls cannot occur there in validated
 * JSON) or a quote; inside one, a quote or a backslash (the grammar
 * already closed the literal and escaped nothing else). A window never
 * skips past the byte it is looking for: that byte's own word trips
 * the test, and the byte loop resumes from the window's start. */
#define YW_ONES 0x0101010101010101ull
#define YW_HIGH 0x8080808080808080ull
#define YW_Q 0x2222222222222222ull    /* '"' */
#define YW_BS 0x5c5c5c5c5c5c5c5cull   /* '\\' */
#define YW_DEL 0x7f7f7f7f7f7f7f7full  /* 0x7F, the has-zero probe */
/* nonzero when any byte of w is below n (n <= 128) — Bit Twiddling
 * Hacks' hasless; bytes >= 0x80 never trip it */
#define YW_HASLESS(w, n) (((w) - YW_ONES * (n)) & ~(w) & YW_HIGH)
#define YW_HASZERO(w) (((w) - YW_ONES) & ~(w) & YW_HIGH)

static size_t yw_json_ws_at(const char *p, size_t len) {
    size_t i = 0;
    while (i < len) {
        if (len - i >= 8) {
            uint64_t w;
            memcpy(&w, p + i, 8);
            if (YW_HASLESS(w, 0x21) == 0 && YW_HASZERO(w ^ YW_Q) == 0) {
                i += 8;
                continue;
            }
        }
        char c = p[i];
        if (c != '"') {
            if (c == ' ' || c == '\t' || c == '\n' || c == '\r') {
                return i;
            }
            i++;
            continue;
        }
        i++; /* inside the string literal: a quote closes it, a
              * backslash's next byte is never either delimiter */
        while (i < len) {
            if (len - i >= 8) {
                uint64_t w;
                memcpy(&w, p + i, 8);
                if (YW_HASZERO(w ^ YW_Q) == 0 && YW_HASZERO(w ^ YW_BS) == 0) {
                    i += 8;
                    continue;
                }
            }
            c = p[i++];
            if (c == '\\') {
                i++;
            } else if (c == '"') {
                break;
            }
        }
    }
    return (size_t)-1;
}

/* Writes p's compact form into out (>= len bytes): out[0..from) is the
 * caller's verbatim head copy, the walk resumes at the first
 * insignificant byte. Returns the byte count written. */
static size_t yw_json_compact_into(const char *p, size_t len, size_t from, char *out) {
    size_t i = from;
    size_t o = from;
    while (i < len) {
        char c = p[i];
        if (c == '"') {
            const char *s = p + i;
            i++;
            while (i < len && p[i] != '"') {
                i += (p[i] == '\\') ? 2 : 1;
            }
            i++; /* the closing quote */
            memcpy(out + o, s, (size_t)(p + i - s));
            o += (size_t)(p + i - s);
        } else if (c != ' ' && c != '\t' && c != '\n' && c != '\r') {
            out[o++] = c;
            i++;
        } else {
            i++;
        }
    }
    return o;
}

EMSCRIPTEN_KEEPALIVE
int yeptris_wasm_json_compact(const char *data, size_t len) {
    yeptris_json_tape tape;
    memset(&tape, 0, sizeof tape);
    YeptrisStatus st = yeptris_parse_json_tape(data, len, &tape);
    if (st != YEPTRIS_OK) {
        capture_error();
        return (int)st;
    }
    /* the tape was the verdict only: no record is read (the columns
     * stay unmaterialized; the walk below reads the source itself) */
    yeptris_tape_free(&tape);
    size_t ws = yw_json_ws_at(data, len);
    if (ws == (size_t)-1) {
        return -1; /* already its own compact form */
    }
    char *out = (char *)malloc(len); /* compaction only removes bytes */
    if (out == NULL) {
        capture_plain("json compaction failed");
        return YEPTRIS_ERROR_MEMORY;
    }
    memcpy(out, data, ws);
    publish_out(out, yw_json_compact_into(data, len, ws, out));
    return YEPTRIS_OK;
}

/* ---- the strict-JSON DOM door (yeptris-ts#103) --------------------------
 *
 * The wasm twin of the ruby Yeptris::JSON.load / py yeptris.json.loads /
 * rs yeptris::json::parse pair: yeptris_parse_json is the RFC 8259 gate
 * (scan/json.c's one truth — a comment, a trailing comma, single quotes,
 * NaN, a leading zero, a second document all refuse there) AND the DOM
 * door (a lazy tape or a built tree), and the engine's JSON writer
 * carries the tree back to the host, which materializes it with V8's
 * JSON.parse — load()'s own materialization door. The YAML engine never
 * runs on this lane: that is the whole point (the strict route is what
 * the other runtimes price).
 *
 * The strict gate reports a BYTE OFFSET, not a mark (json.h: "the
 * violation offset"; parse.c sets line/column 0), so the shim converts
 * the offset to the 1-based line/column the YAML door reports — one
 * error type carries both facts across this boundary.
 */
static void capture_json_error(const char *data, size_t len) {
    uint32_t line = 0;
    uint32_t col = 0;
    const char *msg = yeptris_last_error(&line, &col);
    snprintf(last_error, sizeof last_error, "%s", msg ? msg : "parse failed");
    last_error_line = (int)line;
    last_error_column = (int)col;
    if (line != 0 || col != 0) {
        return; /* a mark rode the channel: the engine's own position */
    }
    /* parse.c's strict messages spell the offset: "not strict JSON at
     * byte %zu" / "ill-formed UTF-8 at byte %zu" */
    static const char k_at[] = " at byte ";
    const char *at = strstr(last_error, k_at);
    if (at == NULL) {
        return;
    }
    size_t off = (size_t)strtoul(at + (sizeof k_at - 1), NULL, 10);
    if (off > len) {
        off = len;
    }
    size_t ln = 1;
    size_t line_start = 0;
    for (size_t i = 0; i < off; i++) {
        if (data[i] == '\n') {
            ln++;
            line_start = i + 1;
        }
    }
    last_error_line = (int)ln;
    last_error_column = (int)(off - line_start + 1); /* a BYTE column, like the YAML door */
}

/* The two doors' shared failure: the status, with the position set. */
static int yw_json_fail(YeptrisDocument doc, const char *data, size_t len, YeptrisStatus st) {
    if (doc != NULL) {
        yeptris_document_free(doc);
    }
    capture_json_error(data, len);
    return (int)st;
}

/* Strict JSON in -> the same document as byte-minimal JSON out (the
 * compact render, yw_json). Statuses: YEPTRIS_OK (published), else the
 * strict verdict's code with line/column set. */
EMSCRIPTEN_KEEPALIVE
int yeptris_wasm_json_load(const char *data, size_t len) {
    YeptrisStatus st = YEPTRIS_OK;
    YeptrisDocument doc = yeptris_parse_json(data, len, &st);
    if (doc == NULL || st != YEPTRIS_OK) {
        return yw_json_fail(doc, data, len, st);
    }
    size_t out_len = 0;
    char *out = yw_json(doc, &out_len);
    yeptris_document_free(doc);
    if (out == NULL) {
        /* json.h: a document with no JSON spelling answers NULL — the
         * strict gate let a non-finite number through (1e400) and the
         * writer refuses to spell "inf" */
        capture_plain("the document has no JSON spelling (a non-finite number?)");
        return YEPTRIS_ERROR_PARSE;
    }
    publish_out(out, out_len);
    return YEPTRIS_OK;
}

/* Strict JSON in -> the strict gate's verdict only (yeptris-ts#2013):
 * yeptris_parse_json is the one truth (the same call json_load makes),
 * the document it built is discarded. parseJson materializes the value
 * with V8's JSON.parse over the caller's own text — the SAME value the
 * compact render materializes (the engine's render preserves key order
 * and duplicate-key last-wins and round-trips every number to the same
 * double), without the render walk, the output buffer or the decode
 * crossing. Errors are json_load's exactly (the same gate, the same
 * offset-to-line/column conversion). */
EMSCRIPTEN_KEEPALIVE
int yeptris_wasm_json_check(const char *data, size_t len) {
    YeptrisStatus st = YEPTRIS_OK;
    YeptrisDocument doc = yeptris_parse_json(data, len, &st);
    if (doc == NULL || st != YEPTRIS_OK) {
        return yw_json_fail(doc, data, len, st);
    }
    yeptris_document_free(doc);
    return YEPTRIS_OK;
}

/* ---- the strict-JSON gate + self-render verdict (yeptris-ts#115) -------
 *
 * parseJson's validation leg without the document build the engine's
 * constructor pays: yep_json_document is the strict grammar's one
 * truth (the same call yeptris_parse_json's reject sequence runs) and
 * validates in place with no allocations; the UTF-8 check runs only
 * when the encoding gate (gate_scan) trips — the engine's own fallback
 * order, the same messages. A document yep_json_document refuses falls
 * to the constructor gate, so the accepted language (the 256-level
 * depth boundary the fused walk carries) and every error message and
 * line/column stay byte-identical to json_check.
 *
 * On accept the same call records ONE fact the host reads off a fixed
 * heap word (no crossing): whether the engine's compact writer would
 * answer this document's own bytes. That holds exactly when the text
 * carries no backslash and has no float ('./e/E' outside strings —
 * an exponent is an 'e'/'E' after a digit; the 'e' in true/false is
 * not): then every number token is an INT record (the writer copies
 * the span), every string a clean STR record (copied raw, UTF-8
 * included), and the literals/structure spell identically. serializeJson
 * compares JSON.stringify's text with the parsed text and, on
 * identity, answers the text itself — the single-pass generation face. */
static uint32_t g_json_gate_info[2]; /* [0] selfrender, [1] reserved */

/* The facts scan (src/yeptris_wasm_simd.c): bit0 self-render, bit1
 * container depth past 256, bit2 a backslash byte exists. */
extern int yeptris_wasm_scan_json_facts(const char *p, size_t len);

/* The engine's byte-offset error channel -> the 1-based line and BYTE
 * column capture_json_error derives from it, without an engine call
 * having set the error (the fast path's own reject sites). */
static void capture_json_offset(const char *what, const char *data, size_t len, size_t off) {
    snprintf(last_error, sizeof last_error, "%s at byte %zu", what, off);
    if (off > len) {
        off = len;
    }
    size_t ln = 1;
    size_t line_start = 0;
    for (size_t i = 0; i < off; i++) {
        if (data[i] == '\n') {
            ln++;
            line_start = i + 1;
        }
    }
    last_error_line = (int)ln;
    last_error_column = (int)(off - line_start + 1);
}

EMSCRIPTEN_KEEPALIVE
int yeptris_wasm_json_gate(const char *data, size_t len) {
    g_json_gate_info[0] = 0;
    if (data == NULL || len > (size_t)0xFFFFFFF0u) {
        /* the engine entry owns the NULL arg and the >4 GiB refusal */
        return yeptris_wasm_json_check(data, len);
    }
    size_t verr = 0;
    if (!yep_json_document(data, len, &verr)) {
        /* the constructor gate decides (it accepts depth 256 to the
         * document walk's 255) and owns the pinned error text */
        YeptrisStatus st = YEPTRIS_OK;
        YeptrisDocument doc = yeptris_parse_json(data, len, &st);
        if (doc == NULL || st != YEPTRIS_OK) {
            return yw_json_fail(doc, data, len, st);
        }
        yeptris_document_free(doc);
        g_json_gate_info[0] = (uint32_t)(yeptris_wasm_scan_json_facts(data, len) & 1);
        return YEPTRIS_OK;
    }
    if (len > 0 && yep_text_active()->gate_scan(data, len)) {
        size_t uerr = 0;
        if (!yep_utf8_validate((const unsigned char *)data, len, &uerr)) {
            capture_json_offset("ill-formed UTF-8", data, len, uerr);
            return YEPTRIS_ERROR_ENCODING;
        }
    }
    g_json_gate_info[0] = (uint32_t)(yeptris_wasm_scan_json_facts(data, len) & 1);
    return YEPTRIS_OK;
}

EMSCRIPTEN_KEEPALIVE
const uint32_t *yeptris_wasm_json_gate_info(void) { return g_json_gate_info; }

/* The facts scan export (yeptris-ts#115): parseJson's fast lane runs it
 * over a backslash-free string input whose grammar JSON.parse already
 * proved — the depth cap and the self-render verdict in one pass. The
 * host mirrors the bits: 1 self-render, 2 depth > 256, 4 backslash. */
EMSCRIPTEN_KEEPALIVE
int yeptris_wasm_json_scan_facts(const char *data, size_t len) {
    return yeptris_wasm_scan_json_facts(data, len);
}

/* JSON wire in -> strict JSON out (serializeJson's leg; the py binding's
 * dumps fast route). The host crosses the value as JSON.stringify's text
 * (V8's own wire — toJSON, undefined and cycle semantics stay native),
 * the STRICT gate types it (never the YAML engine: the wire is JSON by
 * construction), and the engine's JSON writer answers:
 *   pretty == 0 — yeptris_serialize_json_ex(compact = 1): JSON.generate /
 *                 JSON.stringify's shape, the json.h float printer;
 *   pretty != 0 — yeptris_serialize_json_pretty: JSON.pretty_generate's
 *                 shape (one entry per line, ": " after keys, empty
 *                 collections inline); indent is the indent unit written
 *                 verbatim per depth (NULL / 0 = the engine's two spaces).
 * The writer's trailing newline is dropped — JSON.stringify emits none. */
EMSCRIPTEN_KEEPALIVE
int yeptris_wasm_json_dump(const char *data, size_t len, int pretty, const char *indent,
                           size_t indent_len) {
    YeptrisStatus st = YEPTRIS_OK;
    YeptrisDocument doc = yeptris_parse_json(data, len, &st);
    if (doc == NULL || st != YEPTRIS_OK) {
        return yw_json_fail(doc, data, len, st);
    }
    size_t out_len = 0;
    char *out = pretty ? yeptris_serialize_json_pretty(doc, &out_len, indent, indent_len)
                       : yeptris_serialize_json_ex(doc, &out_len, 1);
    yeptris_document_free(doc);
    if (out == NULL) {
        capture_plain("json serialization failed");
        return YEPTRIS_ERROR_MEMORY;
    }
    if (out_len > 0 && out[out_len - 1] == '\n') {
        out[--out_len] = '\0'; /* the buffer is NUL-terminated past len */
    }
    publish_out(out, out_len);
    return YEPTRIS_OK;
}

/* The dump-options face (emit.h's yeptris_emit_options): canonical
 * selects the engine's fixed form (flow collections, quoted strings,
 * typed words, shortest floats); best_width folds flow collections
 * after a value once the line exceeds it (<= 0 rides the library
 * default, 80 — the libyaml parity). The defaults (0, 0) are
 * byte-identical to the no-options yeptris_serialize: opts_width
 * answers 80 for best_width <= 0 and canonical 0 is the fidelity
 * mode. */
EMSCRIPTEN_KEEPALIVE
int yeptris_wasm_dump_ex(const char *data, size_t len, int canonical, int best_width) {
    YeptrisStatus st = YEPTRIS_OK;
    YeptrisDocument doc = yeptris_parse(data, len, &st);
    if (doc == NULL || st != YEPTRIS_OK) {
        capture_error();
        return (int)st;
    }
    yeptris_emit_options opts;
    memset(&opts, 0, sizeof opts);
    opts.size = (uint32_t)sizeof opts; /* the size-versioned contract */
    opts.canonical = canonical;
    opts.best_width = best_width;
    size_t out_len = 0;
    char *out = yeptris_serialize_ex(doc, &opts, &out_len);
    yeptris_document_free(doc);
    if (out == NULL) {
        snprintf(last_error, sizeof last_error, "serialization failed");
        last_error_line = 0;
        last_error_column = 0;
        return YEPTRIS_ERROR_MEMORY;
    }
    publish_out(out, out_len); /* also publishes the out block */
    return YEPTRIS_OK;
}

/* JSON in -> canonical YAML out (JSON is a subset of YAML 1.2 flow, so
 * the one parse engine takes it; the emitter's canonical form is
 * byte-stable across round trips). */
EMSCRIPTEN_KEEPALIVE
int yeptris_wasm_dump(const char *data, size_t len) {
    return yeptris_wasm_dump_ex(data, len, 0, 0);
}

/* ---- JSON in -> BLOCK-style YAML out (yeptris-ts#86 item 2) ---------------
 *
 * A JavaScript value reaches this face as JSON text (the host runs
 * JSON.stringify — the native wire, so toJSON/undefined/cycle semantics
 * stay V8's), and JSON is flow YAML: a plain parse records every
 * collection flow and every string double-quoted, and the fidelity
 * emitter re-emits what the document recorded. That is why 0.6.110's
 * dump answered `{"config": {"database": {"host": "localhost", ...`
 * folded at width 80 — 2.7x js-yaml's bytes on the audit's large
 * fixture — and no option could ask for block style: emit.h carries
 * none (its style chooser is recorded-style driven, and the
 * flowLevel knob is a documented omission).
 *
 * The build API is the door: yeptris_document_build ignores `style`
 * for containers, so a document BUILT from build entries emits BLOCK
 * collections — the same route the py binding's dumper takes. This
 * walk re-types the parsed tree into entries and lets the engine
 * emit; it decides exactly one thing the emitter cannot:
 *
 *   SCALAR STYLES. A JSON string arrives double-quoted and re-emits
 *   in the block form: plain where it re-parses as the same string, a
 *   literal block where it holds line breaks — the emitter's own
 *   style route (writer.c sc_route) demotes whatever cannot ride that
 *   form to single/double quotes. What the emitter canNOT decide is
 *   TYPING: a plain `true` re-parses as a BOOL, and the RESOLVER's
 *   verdict is the engine's. So every string whose first byte can
 *   start a non-string core production is built PLAIN into a scratch
 *   document and read back through yeptris_node_tag_id (public API,
 *   one build for the whole tree); a non-STR verdict takes quotes.
 *   The empty string takes quotes too (an empty plain emits as
 *   nothing), and a byte the plain/single routes cannot spell raw —
 *   the C0/C1 non-printables, CR, the BOM/LS/PS/noncharacter twins —
 *   takes double quotes (yw_unprintable: the emitter's plain-safety
 *   walk never sees them in a PARSED scalar and does not reject them,
 *   and a built plain holding a line break takes a single-quoted
 *   multiline route whose break carries no continuation indent).
 *   Numbers and the three words stay PLAIN with their own bytes.
 *
 * The tree must BE the JSON wire for this to hold: a plain string, a
 * single-quoted/block scalar, a tag, an anchor or an alias means the
 * text was YAML (dump also accepts YAML text, undocumented) — the walk
 * stops and the fidelity door above answers, byte-identical to 0.6.110.
 * The strict-JSON reader parses first (2.4x cheaper than the YAML
 * engine on JSON); its depth cap (256 on v0.6.110) sends deeper JSON
 * to the YAML engine behind a lexical gate (yw_json_lexical), where
 * the same shape check keeps the verdict. */

typedef struct {
    YeptrisBuildEntry *e;
    size_t n, cap;
    char *blob;
    size_t blen, bcap;
    size_t *cand; /* entry indices of the strings that may retype as plain */
    size_t ncand, ccap;
    int failed;      /* 0 ok, else the YeptrisStatus */
    int json_shaped; /* 0: not a JSON wire — the fidelity door answers */
} yw_blk;

static void yw_blk_free(yw_blk *r) {
    free(r->e);
    free(r->blob);
    free(r->cand);
    r->e = NULL;
    r->blob = NULL;
    r->cand = NULL;
}

/* Per-depth child-handle scratch. The walk is depth-first, so exactly
 * one container is active at each depth and one buffer per depth
 * serves the whole tree with no per-container malloc (the
 * multi-document door's flatten pays one per container). Released at
 * the end of every call: nothing is retained past the answer. */
#define YW_KIDS_SLOTS (YW_MAX_DEPTH + 2)
static YeptrisNode *g_kids[YW_KIDS_SLOTS];
static size_t g_kids_cap[YW_KIDS_SLOTS];
static int g_kids_used;

static void yw_kids_release(void) {
    for (int i = 0; i < g_kids_used; i++) {
        free(g_kids[i]);
        g_kids[i] = NULL;
        g_kids_cap[i] = 0;
    }
    g_kids_used = 0;
}

static int yw_blk_push(yw_blk *r, uint8_t op, uint8_t style, size_t off, uint32_t len) {
    if (r->n == r->cap) {
        size_t ncap = r->cap ? r->cap * 2 : 64;
        YeptrisBuildEntry *ne = (YeptrisBuildEntry *)realloc(r->e, ncap * sizeof *ne);
        if (ne == NULL) {
            r->failed = YEPTRIS_ERROR_MEMORY;
            return -1;
        }
        r->e = ne;
        r->cap = ncap;
    }
    YeptrisBuildEntry *x = &r->e[r->n++];
    x->op = op;
    x->style = style;
    x->reserved = 0;
    x->off = (uint32_t)off;
    x->len = len;
    return 0;
}

static long yw_blk_blob(yw_blk *r, const char *p, size_t len) {
    if (r->blen + len > UINT32_MAX) { /* blob offsets are 32-bit */
        r->failed = YEPTRIS_ERROR_MEMORY;
        return -1;
    }
    if (r->blen + len > r->bcap) {
        size_t ncap = r->bcap ? r->bcap : 4096;
        while (ncap < r->blen + len) {
            ncap *= 2;
        }
        char *nb = (char *)realloc(r->blob, ncap);
        if (nb == NULL) {
            r->failed = YEPTRIS_ERROR_MEMORY;
            return -1;
        }
        r->blob = nb;
        r->bcap = ncap;
    }
    if (len > 0) {
        memcpy(r->blob + r->blen, p, len);
    }
    long off = (long)r->blen;
    r->blen += len;
    return off;
}

/* Can this string start a non-string core production? resolve/core12.c's
 * first-byte gate: digits, the signs, '.', the n/t/f word leads and
 * '~' (a y-lead is a string there, so it never candidates).
 *
 * Past the gate, the core productions are spelled from ONE small
 * alphabet (resolve/core12.c, yep_core12_plain's number path): digits
 * and the signs; '.', e/E; the 0o/0x leads and the hex digits a-f; the
 * letters of .inf/.nan; the letters of null/true/false. So a gated
 * string carrying ANY other byte ("2023-01-02T00:00:00Z" has a 'Z',
 * "1_000" an underscore) is a string by construction and skips the
 * scratch build below. A superset test, never the verdict: what passes
 * still asks the engine. '~' is the null word itself at length one. */
static int yw_word_byte(unsigned char c) {
    if (c >= '0' && c <= '9') {
        return 1;
    }
    switch (c) {
    case '+':
    case '-':
    case '.':
    case 'e':
    case 'E':
    case 'o':
    case 'O':
    case 'x':
    case 'X':
    case 'i':
    case 'I':
    case 'n':
    case 'N':
    case 'f':
    case 'F':
    case 'a':
    case 'A':
    case 't':
    case 'T':
    case 'r':
    case 'R':
    case 'u':
    case 'U':
    case 'l':
    case 'L':
    case 's':
    case 'S':
        return 1;
    default:
        return 0;
    }
}

static int yw_may_retype(const char *p, size_t len) {
    if (len == 0) {
        return 0;
    }
    char c = p[0];
    if (c == '~') {
        return len == 1; /* the null word */
    }
    if (!((c >= '0' && c <= '9') || c == '-' || c == '+' || c == '.' || c == 'n' || c == 'N' ||
          c == 't' || c == 'T' || c == 'f' || c == 'F')) {
        return 0;
    }
    for (size_t i = 0; i < len; i++) {
        if (!yw_word_byte((unsigned char)p[i])) {
            return 0;
        }
    }
    return 1;
}

/* Does this string carry a byte sequence the emitter's plain and
 * single-quoted routes would write RAW though the grammar will not
 * read it back as that character? YAML's c-printable set excludes the
 * C0 controls (save tab, LF, CR), DEL and the C1 controls (save NEL);
 * a CR is a line break on re-parse (it folds to a space in a quoted
 * scalar) and a BOM, LS, PS and the noncharacters are their twins.
 *
 * The emitter's own demotion does NOT cover this for a BUILT document:
 * yep_scan_plain_safe rejects breaks, tabs, blanks and indicators —
 * bytes a PARSED scalar can never carry raw — so a plain scalar built
 * with U+0001 inside is plain-safe by its walk and goes out raw
 * (writer.c sc_route; py's dumper guards the same set host-side).
 * Everything this answers 1 for takes double quotes, the only style
 * that escapes. Valid UTF-8 is the wire's guarantee (the engine
 * validated it), so the walk reads lead bytes without re-validation. */
static int yw_unprintable(const char *p, size_t len) {
    size_t i = 0;
    /* The SWAR head: eight printable-ASCII bytes ([0x20, 0x7E] and
     * nothing else) at a time — the bulk of every real document. The
     * three tests are exact (checked over 20M+ words, every position
     * pair): a byte below 0x20, a high bit, and DEL itself (the
     * has-zero test on w ^ 0x7F — the first cut here missed it, and a
     * DEL inside an 8-character string went out raw). The exact walk
     * resumes at the first word that is not all-printable; every byte
     * before it was ASCII, so it starts on a code point. */
    while (len - i >= 8) {
        uint64_t w;
        memcpy(&w, p + i, 8);
        if (YW_HASLESS(w, 0x20) != 0 || (w & YW_HIGH) != 0 || YW_HASZERO(w ^ YW_DEL) != 0) {
            break;
        }
        i += 8;
    }
    for (; i < len; i++) {
        unsigned char c = (unsigned char)p[i];
        if (c < 0x80) {
            /* tab survives single quotes; LF is the multiline route */
            if ((c < 0x20 && c != '\t' && c != '\n') || c == 0x7f) {
                return 1;
            }
        } else if (c < 0xC2) {
            return 1; /* a stray continuation or overlong lead */
        } else if (c == 0xC2) {
            i++;
            if (i < len && (unsigned char)p[i] < 0xA0) {
                return 1; /* U+0080..U+009F: the C1 controls and NEL */
            }
        } else if (c < 0xE0) {
            i++; /* U+00A0..U+07FF: printable (surrogates cannot occur) */
        } else if (c < 0xF0) {
            unsigned char b1 = i + 1 < len ? (unsigned char)p[i + 1] : 0;
            unsigned char b2 = i + 2 < len ? (unsigned char)p[i + 2] : 0;
            if ((b1 == 0xBB && b2 == 0xBF) || /* U+FEFF: a leading BOM re-parses as one */
                (b1 == 0xBF && b2 >= 0xBE) || /* U+FFFE, U+FFFF */
                (b1 == 0xB7 && b2 >= 0x90 && b2 <= 0xAF) || /* U+FDD0..U+FDEF */
                (b1 == 0x80 && (b2 == 0xA8 || b2 == 0xA9))) { /* LS, PS: breaks */
                return 1;
            }
            i += 2;
        } else {
            /* U+10000..U+10FFFF: only the noncharacters' twins (U+nFFFE,
             * U+nFFFF) are unprintable — last two bytes BF BE / BF BF */
            if (i + 3 < len && (unsigned char)p[i + 2] == 0xBF && (unsigned char)p[i + 3] >= 0xBE) {
                return 1;
            }
            i += 3;
        }
    }
    return 0;
}

static int yw_blk_candidate(yw_blk *r, size_t entry) {
    if (r->ncand == r->ccap) {
        size_t ncap = r->ccap ? r->ccap * 2 : 64;
        size_t *nc = (size_t *)realloc(r->cand, ncap * sizeof *nc);
        if (nc == NULL) {
            r->failed = YEPTRIS_ERROR_MEMORY;
            return -1;
        }
        r->cand = nc;
        r->ccap = ncap;
    }
    r->cand[r->ncand++] = entry;
    return 0;
}

static int yw_blk_walk(yw_blk *r, YeptrisNode node, int depth) {
    if (r->failed != 0 || !r->json_shaped) {
        return -1;
    }
    if (depth > YW_MAX_DEPTH) {
        r->failed = YEPTRIS_ERROR_DEPTH;
        return -1;
    }
    YeptrisNodeKind kind = yeptris_node_kind(node);
    size_t alen = 0;
    size_t tlen = 0;
    (void)yeptris_node_anchor(node, &alen);
    (void)yeptris_node_tag(node, &tlen);
    if (kind == YEPTRIS_NODE_ALIAS || alen != 0 || tlen != 0) {
        r->json_shaped = 0;
        return -1;
    }
    if (kind == YEPTRIS_NODE_SCALAR) {
        size_t vl = 0;
        const char *v = yeptris_node_value(node, &vl);
        YeptrisScalarStyle sty = yeptris_node_style(node);
        if (sty == YEPTRIS_STYLE_ANY) {
            sty = YEPTRIS_STYLE_PLAIN; /* "no recorded style" is plain */
        }
        /* only a string that ARRIVED quoted may retype: a native plain
         * (a number, true/false/null) already carries its own type */
        int was_string = sty == YEPTRIS_STYLE_DOUBLE_QUOTED;
        if (was_string) {
            if (vl == 0) {
                /* an empty plain emits as nothing (null on re-parse) */
                sty = YEPTRIS_STYLE_SINGLE_QUOTED;
            } else if (yw_unprintable(v, vl)) {
                /* a byte the plain/single routes cannot spell raw */
                sty = YEPTRIS_STYLE_DOUBLE_QUOTED;
            } else if (yw_may_retype(v, vl)) {
                /* may re-parse as another type: the resolver's verdict
                 * decides (the scratch build below) — plain meanwhile */
                sty = YEPTRIS_STYLE_PLAIN;
            } else {
                /* LITERAL is "the block form when the content allows
                 * one, your own demotion otherwise" (sc_route's sty 4/5
                 * arm): a multiline string answers a literal block —
                 * js-yaml's and PyYAML's shape — an unblockable one
                 * (a trailing blank, a space before a break) and a
                 * multiline KEY take double quotes, and a single-line
                 * string falls through to the plain/single/double
                 * routes exactly as a plain would. It must not ride
                 * PLAIN here: a built plain holding a line break takes
                 * the single-quoted multiline route, which writes the
                 * break with no continuation indent — output that does
                 * not re-parse. */
                sty = YEPTRIS_STYLE_LITERAL;
            }
        } else if (sty != YEPTRIS_STYLE_PLAIN) {
            r->json_shaped = 0; /* single-quoted or block: YAML text */
            return -1;
        } else if (yeptris_node_tag_id(node) == YEPTRIS_TAG_STR) {
            r->json_shaped = 0; /* a plain string: `{a: 1}` is flow YAML */
            return -1;
        }
        long off = yw_blk_blob(r, v ? v : "", vl);
        if (off < 0 ||
            yw_blk_push(r, YEPTRIS_BUILD_SCALAR, (uint8_t)sty, (size_t)off, (uint32_t)vl) != 0) {
            return -1;
        }
        if (was_string && sty == YEPTRIS_STYLE_PLAIN && yw_may_retype(v, vl)) {
            return yw_blk_candidate(r, r->n - 1);
        }
        return 0;
    }
    uint8_t op = kind == YEPTRIS_NODE_MAPPING ? YEPTRIS_BUILD_MAP : YEPTRIS_BUILD_SEQ;
    if (yw_blk_push(r, op, 0, 0, 0) != 0) {
        return -1;
    }
    size_t n = kind == YEPTRIS_NODE_MAPPING ? yeptris_node_map_count(node) * 2
                                             : yeptris_node_seq_count(node);
    if (n > 0) {
        if (g_kids_cap[depth] < n) {
            size_t ncap = g_kids_cap[depth] ? g_kids_cap[depth] : 16;
            while (ncap < n) {
                ncap *= 2;
            }
            YeptrisNode *nk = (YeptrisNode *)realloc(g_kids[depth], ncap * sizeof *nk);
            if (nk == NULL) {
                r->failed = YEPTRIS_ERROR_MEMORY;
                return -1;
            }
            g_kids[depth] = nk;
            g_kids_cap[depth] = ncap;
        }
        if (depth + 1 > g_kids_used) {
            g_kids_used = depth + 1;
        }
        size_t got = yeptris_node_children(node, g_kids[depth], n);
        for (size_t i = 0; i < got; i++) {
            if (yw_blk_walk(r, g_kids[depth][i], depth + 1) != 0) {
                return -1;
            }
        }
    }
    return yw_blk_push(r, YEPTRIS_BUILD_END, 0, 0, 0);
}

/* The resolver's verdict on every candidate string: ONE scratch
 * document — a sequence of the candidates as PLAIN scalars over the
 * same blob — built and read back through yeptris_node_tag_id. A
 * non-STR verdict rewrites that entry's style to single quotes (the
 * typed word would otherwise re-parse as its type; the unprintable
 * class already rides double quotes, and multiline/exotic content is
 * the emitter's own SINGLE -> DQ demotion). 0 on success. */
static int yw_blk_verdict(yw_blk *r) {
    YeptrisDocument s = yeptris_document_new();
    if (s == NULL) {
        return -1;
    }
    size_t n = r->ncand + 2;
    YeptrisBuildEntry *e = (YeptrisBuildEntry *)malloc(n * sizeof *e);
    YeptrisNode *kids = (YeptrisNode *)malloc(r->ncand * sizeof *kids);
    int rc = -1;
    if (e != NULL && kids != NULL) {
        memset(e, 0, n * sizeof *e);
        e[0].op = YEPTRIS_BUILD_SEQ;
        for (size_t i = 0; i < r->ncand; i++) {
            e[i + 1] = r->e[r->cand[i]];
        }
        e[n - 1].op = YEPTRIS_BUILD_END;
        YeptrisNode root;
        if (yeptris_document_build(s, e, n, r->blob, r->blen) == YEPTRIS_OK &&
            (root = yeptris_document_root(s, 0)) != NULL &&
            yeptris_node_children(root, kids, r->ncand) == r->ncand) {
            for (size_t i = 0; i < r->ncand; i++) {
                /* STR: it re-parses as the same string and takes the
                 * strings' block form; anything else takes quotes */
                r->e[r->cand[i]].style = yeptris_node_tag_id(kids[i]) == YEPTRIS_TAG_STR
                                             ? YEPTRIS_STYLE_LITERAL
                                             : YEPTRIS_STYLE_SINGLE_QUOTED;
            }
            rc = 0;
        }
    }
    free(kids);
    free(e);
    yeptris_document_free(s);
    return rc;
}

/* Can any YAML-only indicator byte occur OUTSIDE a string literal? A
 * JSON document's structural vocabulary is `{ } [ ] : ,`, numbers,
 * three words and whitespace — a comment '#', an anchor '&', an alias
 * '*', a tag '!', a block scalar '|' or '>', a single quote, a
 * directive '%', the reserved '@' and '`', and the explicit-key '?' are
 * YAML and only YAML. This is the fallback path's second gate: the
 * strict reader refused the text (a tree past its depth cap — or YAML
 * that merely LOOKS like a JSON wire once parsed: `"d" # a comment`
 * is one double-quoted scalar and a comment the DOM never sees), so
 * the bytes decide. 1 = nothing but JSON can be out here. */
static int yw_json_lexical(const char *p, size_t len) {
    for (size_t i = 0; i < len; i++) {
        char c = p[i];
        if (c == '"') {
            i++;
            while (i < len && p[i] != '"') {
                i += (p[i] == '\\') ? 2 : 1;
            }
            continue;
        }
        switch (c) {
        case '#':
        case '&':
        case '*':
        case '!':
        case '|':
        case '>':
        case '\'':
        case '%':
        case '@':
        case '`':
        case '?':
            return 0;
        default:
            break;
        }
    }
    return 1;
}

/* The block door: JSON text in, BLOCK-style YAML out (best_width rides
 * yeptris_emit_options — the block scalar fold column; <= 0 is the
 * library default). Text that is not a JSON wire answers through the
 * fidelity door above, unchanged. */
EMSCRIPTEN_KEEPALIVE
int yeptris_wasm_dump_block(const char *data, size_t len, int best_width) {
    YeptrisStatus st = YEPTRIS_OK;
    YeptrisDocument doc = yeptris_parse_json(data, len, &st);
    if (doc == NULL) {
        /* past the strict reader's depth cap — or not JSON at all. The
         * bytes settle it before the YAML engine is asked to parse: a
         * YAML-only indicator outside a string means YAML text, and the
         * fidelity door answers it exactly as it always has */
        if (!yw_json_lexical(data, len)) {
            return yeptris_wasm_dump_ex(data, len, 0, best_width);
        }
        st = YEPTRIS_OK;
        doc = yeptris_parse(data, len, &st);
        if (doc == NULL) {
            /* unparsable (or an empty stream): the fidelity door's own
             * answer and error channel, verbatim */
            return yeptris_wasm_dump_ex(data, len, 0, best_width);
        }
    }
    yw_blk r;
    memset(&r, 0, sizeof r);
    r.json_shaped = 1;
    /* Pre-size from the wire: JSON carries about one build entry per six
     * bytes and never more scalar bytes than the text itself. The
     * doubling growth from 64 entries re-copied these multi-MB buffers a
     * dozen times on the audit's large fixture (9% of the walk). */
    r.cap = len / 6 + 64;
    r.e = (YeptrisBuildEntry *)malloc(r.cap * sizeof *r.e);
    r.bcap = len + 1;
    r.blob = (char *)malloc(r.bcap);
    if (r.e == NULL || r.blob == NULL) {
        yw_blk_free(&r);
        capture_plain("document rebuild failed");
        return YEPTRIS_ERROR_MEMORY;
    }
    int rc = -1;
    if (yeptris_document_count(doc) == 1) {
        YeptrisNode root = yeptris_document_root(doc, 0);
        if (root != NULL) {
            rc = yw_blk_walk(&r, root, 0);
        }
    } else {
        r.json_shaped = 0; /* a multi-document stream is YAML text */
    }
    yeptris_document_free(doc);
    yw_kids_release();
    if (!r.json_shaped) {
        yw_blk_free(&r);
        return yeptris_wasm_dump_ex(data, len, 0, best_width);
    }
    if (rc != 0) {
        int status = r.failed != 0 ? r.failed : YEPTRIS_ERROR_MEMORY;
        yw_blk_free(&r);
        capture_plain(status == YEPTRIS_ERROR_DEPTH ? "document nesting exceeds the rebuild depth cap"
                                                    : "document rebuild failed");
        return status;
    }
    if (r.ncand > 0 && yw_blk_verdict(&r) != 0) {
        yw_blk_free(&r);
        capture_plain("document rebuild failed");
        return YEPTRIS_ERROR_MEMORY;
    }
    YeptrisDocument b = yeptris_document_new();
    /* a tree with no scalar bytes (numbers only) carries no blob: the
     * build API refuses a NULL blob even at length 0 */
    YeptrisStatus bst = b == NULL
                            ? YEPTRIS_ERROR_MEMORY
                            : yeptris_document_build(b, r.e, r.n, r.blen > 0 ? r.blob : "", r.blen);
    yw_blk_free(&r);
    if (bst != YEPTRIS_OK) {
        yeptris_document_free(b);
        capture_plain(bst == YEPTRIS_ERROR_DEPTH ? "document nesting exceeds the rebuild depth cap"
                                                 : "document rebuild failed");
        return bst;
    }
    yeptris_emit_options opts;
    memset(&opts, 0, sizeof opts);
    opts.size = (uint32_t)sizeof opts; /* the size-versioned contract */
    opts.best_width = best_width;
    size_t out_len = 0;
    char *out = yeptris_serialize_ex(b, &opts, &out_len);
    yeptris_document_free(b);
    if (out == NULL) {
        snprintf(last_error, sizeof last_error, "serialization failed");
        last_error_line = 0;
        last_error_column = 0;
        return YEPTRIS_ERROR_MEMORY;
    }
    publish_out(out, out_len);
    return YEPTRIS_OK;
}

EMSCRIPTEN_KEEPALIVE
const char *yeptris_wasm_last_error(void) { return last_error; }

EMSCRIPTEN_KEEPALIVE
int yeptris_wasm_last_error_line(void) { return last_error_line; }

EMSCRIPTEN_KEEPALIVE
int yeptris_wasm_last_error_column(void) { return last_error_column; }

EMSCRIPTEN_KEEPALIVE
const char *yeptris_wasm_out(void) { return g_out; }

EMSCRIPTEN_KEEPALIVE
int yeptris_wasm_out_len(void) { return (int)g_out_len; }

/* The out-block address (yeptris-ts#2013): {ptr, len} at a fixed heap
 * word pair, published by publish_out. An older dist lacks the export
 * and the host keeps the two per-word doors (the capability probe). */
EMSCRIPTEN_KEEPALIVE
const uint32_t *yeptris_wasm_out_info(void) { return g_out_info; }

EMSCRIPTEN_KEEPALIVE
void yeptris_wasm_out_free(void) {
    yeptris_free(g_out);
    g_out = NULL;
    g_out_len = 0;
    g_out_info[0] = 0;
    g_out_info[1] = 0;
}

EMSCRIPTEN_KEEPALIVE
void yeptris_wasm_free(void *p) { yeptris_free(p); }

EMSCRIPTEN_KEEPALIVE
const char *yeptris_wasm_version(void) { return yeptris_version(); }

/* ---- events (the recorder bulk drain) ----------------------------------
 *
 * The engine ships three event models over the one parse: push (a
 * callback per event), pull (a StAX cursor) and the recorder (fixed
 * 44-byte records plus one copied string arena). Across the wasm
 * boundary the RECORDER is the fit: the whole stream answers as two
 * spans — the record array and the arena — which the host reads
 * straight from the heap in one pass. That is O(1) crossings per
 * stream; push would cross once per event and pull would need a
 * cursor protocol whose strings die at the next call. This mirrors
 * exactly what the ctypes/FFI readers of the ruby/py/rs faces do with
 * the same record layout.
 *
 * Lifecycle is the load pattern: one C call (feed, final), the drain
 * retained in globals until the host has decoded it, then an explicit
 * free. */
static YeptrisRecorder g_ev_rec;
static size_t g_ev_count;
static size_t g_ev_arena_len;

EMSCRIPTEN_KEEPALIVE
int yeptris_wasm_events(const char *data, size_t len) {
    if (g_ev_rec != NULL) { /* defensive: the previous drain was not freed */
        yeptris_recorder_free(g_ev_rec);
        g_ev_rec = NULL;
    }
    g_ev_count = 0;
    g_ev_arena_len = 0;
    YeptrisRecorder rec = yeptris_recorder_new();
    if (rec == NULL) {
        capture_plain("recorder allocation failed");
        return YEPTRIS_ERROR_MEMORY;
    }
    /* One chunk, final: the recorder v1 buffers to the stream end, so
     * a whole-input feed IS the drain (mid-stream feeds arrive with the
     * engine's resumable stepping and keep this shape). */
    YeptrisStatus st = yeptris_recorder_feed(rec, data, len, 1);
    if (st != YEPTRIS_OK) {
        uint32_t line = 0;
        uint32_t col = 0;
        yeptris_recorder_status(rec, &line, &col);
        /* the recorder carries status + 1-based position, no message
         * string (its errors are parse errors by construction) */
        snprintf(last_error, sizeof last_error, "parse failed");
        last_error_line = (int)line;
        last_error_column = (int)col;
        yeptris_recorder_free(rec);
        return (int)st;
    }
    g_ev_rec = rec;
    yeptris_recorder_records(rec, &g_ev_count);
    yeptris_recorder_arena(rec, &g_ev_arena_len);
    return YEPTRIS_OK;
}

EMSCRIPTEN_KEEPALIVE
const YeptrisEventRecord *yeptris_wasm_event_records(void) {
    return g_ev_rec != NULL ? yeptris_recorder_records(g_ev_rec, NULL) : NULL;
}

EMSCRIPTEN_KEEPALIVE
int yeptris_wasm_event_count(void) { return (int)g_ev_count; }

EMSCRIPTEN_KEEPALIVE
const char *yeptris_wasm_event_arena(void) {
    return g_ev_rec != NULL ? yeptris_recorder_arena(g_ev_rec, NULL) : NULL;
}

EMSCRIPTEN_KEEPALIVE
int yeptris_wasm_event_arena_len(void) { return (int)g_ev_arena_len; }

EMSCRIPTEN_KEEPALIVE
void yeptris_wasm_events_free(void) {
    yeptris_recorder_free(g_ev_rec);
    g_ev_rec = NULL;
    g_ev_count = 0;
    g_ev_arena_len = 0;
}

/* ---- the tolerant per-document stream iterator (parse.h) ----------------
 *
 * loadAll is all-or-nothing: one bad document fails the whole stream.
 * The stream iterator walks document by document: a parse-class failure
 * surfaces as ONE failed item (the failed document's own line/col via
 * the iterator's status accessor) and the walk RESUMES at the next
 * line-start marker — the valid documents after a bad one are kept.
 * The MEMORY/ENCODING classes are stream-fatal; the iterator is done.
 *
 * The wasm boundary needs a RETAINED walk (one next() per JS call),
 * which means the shim retains two things across calls: the iterator
 * handle and a COPY of the input — the engine iterator only borrows
 * its buffer until free, and the host's feed pointer dies when the
 * JS call that opened the walk returns. Lifecycle mirrors the events
 * face: open (feed, copy, construct), next() repeatedly, close always
 * (the JS generator's finally is the owner).
 *
 * The base four functions (new/next/status/free) — this face ships
 * against the v0.6.60 engine, whose iterator predates the slice
 * accessors; the frame document crosses as JSON through the same
 * g_out discipline every answer uses (a frame is a dcount==1 forest,
 * so serialize_json answers it directly — the load path).
 *
 * The options door (ruby/py parity): open_ex carries (schema_kind,
 * max_depth) and fills the engine's YeptrisParseOptions for the walk —
 * the resolver family every frame types through and the per-frame
 * nesting cap. The options struct is RETAINED (g_it_opts): the engine
 * iterator only borrows its options (parse.h) and dereferences them
 * on every next(), so a stack copy would die when open returns.
 * schema_kind < 0 keeps the NULL ride — the engine defaults, the v1
 * contract — and zeroed fields are the parse defaults, so only the
 * two live fields ride (strict/tab_policy/recover stay reserved pins).
 * The door is a NEW export, never a signature change of the v1 open
 * above: this wasm surface's ABI is append-only, and the host probes
 * the door's presence instead of trusting an export's arity. */
static yeptris_stream_iter *g_it;
static char *g_it_buf; /* the borrowed input's retained copy */
static size_t g_it_buf_len;
static int g_it_frame;  /* 1: g_out carries a document JSON; 0: none */
static int g_it_index;  /* the last next() step's consumed stream index */
static YeptrisParseOptions g_it_opts; /* borrowed by the iterator */

static int each_open_common(const char *data, size_t len, int schema_kind, int max_depth) {
    if (g_it != NULL) { /* defensive: the previous walk was not closed */
        yeptris_stream_iter_free(g_it);
        g_it = NULL;
    }
    free(g_it_buf);
    g_it_buf = NULL;
    g_it_buf_len = 0;
    g_it_frame = 0;
    g_it_index = 0;
    g_it_buf = (char *)malloc(len > 0 ? len : 1);
    if (g_it_buf == NULL) {
        capture_plain("stream iterator allocation failed");
        return YEPTRIS_ERROR_MEMORY;
    }
    if (len > 0) {
        memcpy(g_it_buf, data, len);
    }
    g_it_buf_len = len;
    if (schema_kind < 0) {
        /* the v1 contract: NULL opts rides the engine defaults */
        g_it = yeptris_stream_iter_new(g_it_buf, len, NULL);
    } else {
        memset(&g_it_opts, 0, sizeof g_it_opts); /* zero = the parse defaults */
        g_it_opts.schema = (YeptrisSchema)schema_kind;
        g_it_opts.max_depth = max_depth;
        g_it = yeptris_stream_iter_new(g_it_buf, len, &g_it_opts);
    }
    if (g_it == NULL) {
        free(g_it_buf);
        g_it_buf = NULL;
        g_it_buf_len = 0;
        capture_plain("stream iterator allocation failed");
        return YEPTRIS_ERROR_MEMORY;
    }
    return YEPTRIS_OK;
}

/* The v1 open: NULL opts — the engine defaults, the face's shipped
 * contract, byte-identical on every dist era. */
EMSCRIPTEN_KEEPALIVE
int yeptris_wasm_each_open(const char *data, size_t len) {
    return each_open_common(data, len, -1, 0);
}

/* The options door (the v1 contract grown, not changed — see above). */
EMSCRIPTEN_KEEPALIVE
int yeptris_wasm_each_open_ex(const char *data, size_t len, int schema_kind, int max_depth) {
    return each_open_common(data, len, schema_kind, max_depth);
}

EMSCRIPTEN_KEEPALIVE
int yeptris_wasm_each_next(void) {
    if (g_it == NULL) {
        capture_plain("the walk is closed");
        return YEPTRIS_ERROR_ARG;
    }
    YeptrisDocument doc = NULL;
    size_t index = 0;
    YeptrisStatus st = yeptris_stream_iter_next(g_it, &doc, &index);
    g_it_index = (int)index;
    if (st == YEPTRIS_OK && doc == NULL) { /* the stream is over */
        g_it_frame = 0;
        return YEPTRIS_OK;
    }
    if (st == YEPTRIS_OK) {
        size_t out_len = 0;
        char *out = yw_json(doc, &out_len);
        yeptris_document_free(doc);
        if (out == NULL) {
            capture_plain("serialization failed");
            return YEPTRIS_ERROR_MEMORY;
        }
        publish_out(out, out_len);
        g_it_frame = 1;
        return YEPTRIS_OK;
    }
    /* A failed document (parse/depth class; the walk may continue) or
     * a stream-fatal verdict (MEMORY/ENCODING; it may not). The why
     * rides the engine's error channel; the position rides the
     * iterator's per-document status accessor — the authoritative
     * source for the failed document's own mark. */
    g_it_frame = 0;
    capture_error();
    uint32_t line = 0;
    uint32_t col = 0;
    yeptris_stream_iter_status(g_it, &line, &col);
    last_error_line = (int)line;
    last_error_column = (int)col;
    return (int)st;
}

/* 1 when the last successful next() published a document JSON into
 * g_out; 0 when the stream is over (the JS door's end sentinel). */
EMSCRIPTEN_KEEPALIVE
int yeptris_wasm_each_frame(void) { return g_it_frame; }

/* The 0-based stream index the last next() consumed — failures
 * consume an index too, so the yield order is the stream's. */
EMSCRIPTEN_KEEPALIVE
int yeptris_wasm_each_index(void) { return g_it_index; }

EMSCRIPTEN_KEEPALIVE
void yeptris_wasm_each_close(void) {
    yeptris_stream_iter_free(g_it);
    g_it = NULL;
    free(g_it_buf);
    g_it_buf = NULL;
    g_it_buf_len = 0;
    g_it_frame = 0;
    g_it_index = 0;
}

/* ---- the streaming faces (events.h's chunked recorder + the framer) ------
 *
 * The Web Streams / async-iterator door (yeptris-ts#101): no face
 * buffers the whole stream. One slot carries a stream's two engine
 * handles, so interleaved walks cannot clobber each other (the
 * singleton each/events slots keep their shipped contracts):
 *
 *   the RECORDER (events.h) is the SEALING ORACLE. Every chunk feeds
 *   it once (yeptris_recorder_feed; final only at end of stream); the
 *   engine's resumable stepping parses each document the moment its
 *   boundary arrives and records its events, so a feed's DOCUMENT_END
 *   count says exactly how many documents are COMPLETE in the host's
 *   window and safe to yield. The framer alone cannot tell a complete
 *   trailing document from a partial one (at its EOF every parse
 *   finishes). The records are also the events iterator's source:
 *   the same bulk drain the one-shot events() face reads, per chunk,
 *   decoded in the host (the shim carries the raw records only).
 *
 *   the FRAMER (parse.h's stream iterator) is the DOCUMENT DOOR: per
 *   batch the host copies its unconsumed window in (frame_open takes
 *   ownership of the host's malloc'd span — the tape owned-twin law)
 *   and steps the iterator once per document the recorder sealed.
 *   Each step answers the document's JSON through yw_json (load's
 *   serialize door) plus the slice cursor; a failed step answers the
 *   failed frame's own line/col - the tolerant eachDocument(string)
 *   law. The host then advances its window past the slice: the
 *   active-buffer span is read from the ITERATOR's buffer
 *   (yeptris_stream_iter_buffer), so a NEL/LS/PS normalization copy
 *   never misaligns the window.
 *
 * Lifecycle: stream_open (a slot, a recorder), stream_feed per chunk,
 * frame_open/frame_next/frame_close per sealed batch, stream_close
 * always (the host's generator finally owns it). The framer's window
 * copy frees at frame_close and at the next frame_open; everything a
 * slot holds frees at stream_close. */

#define YW_STREAM_SLOTS 8

typedef struct {
    YeptrisRecorder rec;
    yeptris_stream_iter *it;
    char *itbuf; /* the framer's window copy (owned from the host) */
    size_t itbuf_len;
    YeptrisParseOptions opts; /* borrowed by the iterator */
    size_t rec_n;             /* the last feed's record count */
    size_t rec_arena_len;
    int rec_sealed; /* DOCUMENT_END records in the last feed's drain */
    int frame_live; /* 1: the last frame_next() published a document JSON */
    int frame_index;
    size_t frame_cursor; /* the last successful step's cursor in the framer's active buffer */
} yw_stream;

static yw_stream g_st[YW_STREAM_SLOTS];

static int st_valid(int h) { return h >= 0 && h < YW_STREAM_SLOTS && g_st[h].rec != NULL; }

/* Opens a stream slot: answers the handle (0..YW_STREAM_SLOTS-1) or
 * -1 with last_error set (the table is full, or the recorder could
 * not allocate). schema_kind rides the recorder's resolver family
 * (events.h's new_ex: 0 core, 1 compat11, 2 json). */
EMSCRIPTEN_KEEPALIVE
int yeptris_wasm_stream_open(int schema_kind) {
    int h = -1;
    for (int i = 0; i < YW_STREAM_SLOTS; i++) {
        if (g_st[i].rec == NULL) {
            h = i;
            break;
        }
    }
    if (h < 0) {
        capture_plain("too many live streams (8 slots)");
        return -1;
    }
    YeptrisSchema schema = YEPTRIS_SCHEMA_12_CORE;
    if (schema_kind == (int)YEPTRIS_SCHEMA_12_JSON) {
        schema = YEPTRIS_SCHEMA_12_JSON;
    } else if (schema_kind == (int)YEPTRIS_SCHEMA_11_COMPAT) {
        schema = YEPTRIS_SCHEMA_11_COMPAT;
    }
    YeptrisRecorder rec = yeptris_recorder_new_ex(schema);
    if (rec == NULL) {
        capture_plain("stream recorder allocation failed");
        return -1;
    }
    memset(&g_st[h], 0, sizeof g_st[h]);
    g_st[h].rec = rec;
    return h;
}

EMSCRIPTEN_KEEPALIVE
int yeptris_wasm_stream_feed(int h, const char *data, size_t len, int final) {
    if (!st_valid(h)) {
        capture_plain("the stream is closed");
        return YEPTRIS_ERROR_ARG;
    }
    yw_stream *s = &g_st[h];
    YeptrisStatus st = yeptris_recorder_feed(s->rec, data, len, final);
    size_t alen = 0;
    size_t count = 0;
    const YeptrisEventRecord *recs = yeptris_recorder_records(s->rec, &count);
    yeptris_recorder_arena(s->rec, &alen);
    s->rec_n = recs != NULL ? count : 0;
    s->rec_arena_len = alen;
    int sealed = 0;
    for (size_t i = 0; recs != NULL && i < count; i++) {
        if (recs[i].type == YEPTRIS_EV_DOCUMENT_END) {
            sealed++;
        }
    }
    s->rec_sealed = sealed;
    if (st != YEPTRIS_OK) {
        uint32_t line = 0;
        uint32_t col = 0;
        yeptris_recorder_status(s->rec, &line, &col);
        snprintf(last_error, sizeof last_error, "parse failed");
        last_error_line = (int)line;
        last_error_column = (int)col;
        return (int)st;
    }
    return YEPTRIS_OK;
}

/* How many documents the LAST feed sealed (its drain's DOCUMENT_END
 * count); the host accumulates the batches across feeds. */
EMSCRIPTEN_KEEPALIVE
int yeptris_wasm_stream_sealed(int h) { return st_valid(h) ? g_st[h].rec_sealed : 0; }

/* The LAST feed's record array / arena (the eachEvent drain). */
EMSCRIPTEN_KEEPALIVE
int yeptris_wasm_stream_count(int h) { return st_valid(h) ? (int)g_st[h].rec_n : 0; }

EMSCRIPTEN_KEEPALIVE
const YeptrisEventRecord *yeptris_wasm_stream_records(int h) {
    return st_valid(h) ? yeptris_recorder_records(g_st[h].rec, NULL) : NULL;
}

EMSCRIPTEN_KEEPALIVE
const char *yeptris_wasm_stream_arena(int h) {
    return st_valid(h) ? yeptris_recorder_arena(g_st[h].rec, NULL) : NULL;
}

EMSCRIPTEN_KEEPALIVE
int yeptris_wasm_stream_arena_len(int h) { return st_valid(h) ? (int)g_st[h].rec_arena_len : 0; }

/* Closes the framer half (the per-batch window copy + iterator). */
EMSCRIPTEN_KEEPALIVE
void yeptris_wasm_frame_close(int h) {
    if (h < 0 || h >= YW_STREAM_SLOTS) {
        return;
    }
    yw_stream *s = &g_st[h];
    if (s->it != NULL) {
        yeptris_stream_iter_free(s->it);
        s->it = NULL;
    }
    free(s->itbuf);
    s->itbuf = NULL;
    s->itbuf_len = 0;
    s->frame_live = 0;
    s->frame_index = 0;
    s->frame_cursor = 0;
}

/* Opens the framer over the host's window: `data` is a heap span the
 * host owns and HANDS OVER (allocated with this module's malloc, freed
 * here on every path — the tape owned-twin law). schema_kind < 0
 * rides the engine defaults (NULL opts, the v1 each walk's contract);
 * otherwise the parse-options door fills (schema, max_depth) exactly
 * like each_open_ex. */
EMSCRIPTEN_KEEPALIVE
int yeptris_wasm_frame_open(int h, char *data, size_t len, int schema_kind, int max_depth) {
    if (!st_valid(h)) {
        free(data);
        capture_plain("the stream is closed");
        return YEPTRIS_ERROR_ARG;
    }
    yw_stream *s = &g_st[h];
    yeptris_wasm_frame_close(h); /* defensive: an undrained batch */
    if (data == NULL) {
        capture_plain("stream framer allocation failed");
        return YEPTRIS_ERROR_MEMORY;
    }
    s->itbuf = data;
    s->itbuf_len = len;
    if (schema_kind < 0) {
        s->it = yeptris_stream_iter_new(data, len, NULL);
    } else {
        memset(&s->opts, 0, sizeof s->opts);
        s->opts.schema = (YeptrisSchema)schema_kind;
        s->opts.max_depth = max_depth;
        s->it = yeptris_stream_iter_new(data, len, &s->opts);
    }
    if (s->it == NULL) {
        free(s->itbuf);
        s->itbuf = NULL;
        s->itbuf_len = 0;
        capture_plain("stream framer allocation failed");
        return YEPTRIS_ERROR_MEMORY;
    }
    return YEPTRIS_OK;
}

/* One framer step — each_next's twin over the stream slot: the
 * document's JSON rides g_out (frame_live() = 1 + frame_cursor()
 * advanced), a failed frame answers its own line/col, OK with
 * frame_live() = 0 is the window's end. */
EMSCRIPTEN_KEEPALIVE
int yeptris_wasm_frame_next(int h) {
    if (!st_valid(h) || g_st[h].it == NULL) {
        capture_plain("the frame walk is closed");
        return YEPTRIS_ERROR_ARG;
    }
    yw_stream *s = &g_st[h];
    s->frame_live = 0;
    s->frame_cursor = 0;
    YeptrisDocument doc = NULL;
    size_t index = 0;
    YeptrisStatus st = yeptris_stream_iter_next(s->it, &doc, &index);
    s->frame_index = (int)index;
    if (st == YEPTRIS_OK && doc == NULL) {
        return YEPTRIS_OK; /* the window holds no (more) documents */
    }
    if (st == YEPTRIS_OK) {
        size_t off = 0;
        size_t len = 0;
        size_t out_len = 0;
        char *out = yw_json(doc, &out_len);
        yeptris_document_free(doc);
        if (out == NULL) {
            capture_plain("serialization failed");
            return YEPTRIS_ERROR_MEMORY;
        }
        if (yeptris_stream_iter_slice(s->it, &off, &len) == YEPTRIS_OK) {
            s->frame_cursor = off + len;
        }
        publish_out(out, out_len);
        s->frame_live = 1;
        return YEPTRIS_OK;
    }
    capture_error();
    uint32_t line = 0;
    uint32_t col = 0;
    yeptris_stream_iter_status(s->it, &line, &col);
    last_error_line = (int)line;
    last_error_column = (int)col;
    return (int)st;
}

/* 1 when the last frame_next() published a document JSON into g_out. */
EMSCRIPTEN_KEEPALIVE
int yeptris_wasm_frame_live(int h) { return st_valid(h) ? g_st[h].frame_live : 0; }

/* The last step's window-relative document index (the framer's own
 * count; the host keeps the stream-global one). */
EMSCRIPTEN_KEEPALIVE
int yeptris_wasm_frame_index(int h) { return st_valid(h) ? g_st[h].frame_index : 0; }

/* The last successful step's cursor in the framer's ACTIVE buffer
 * (slice end — what the host's window advances past). */
EMSCRIPTEN_KEEPALIVE
int yeptris_wasm_frame_cursor(int h) { return st_valid(h) ? (int)g_st[h].frame_cursor : 0; }

/* The framer's active buffer (the window as the iterator sees it: the
 * host's bytes, or the normalized copy after NEL/LS/PS folding) and
 * its length — the host copies the unconsumed tail out of HERE so a
 * normalization never misaligns its window. NULL when no framer is
 * open. */
EMSCRIPTEN_KEEPALIVE
const char *yeptris_wasm_frame_buffer(int h) {
    if (!st_valid(h) || g_st[h].it == NULL) {
        return NULL;
    }
    const char *buf = NULL;
    size_t len = 0;
    if (yeptris_stream_iter_buffer(g_st[h].it, &buf, &len) != YEPTRIS_OK) {
        return NULL;
    }
    return buf;
}

EMSCRIPTEN_KEEPALIVE
int yeptris_wasm_frame_buffer_len(int h) {
    if (!st_valid(h) || g_st[h].it == NULL) {
        return 0;
    }
    const char *buf = NULL;
    size_t len = 0;
    if (yeptris_stream_iter_buffer(g_st[h].it, &buf, &len) != YEPTRIS_OK) {
        return 0;
    }
    return (int)len;
}

/* Closes the whole slot: framer, recorder, every span. */
EMSCRIPTEN_KEEPALIVE
void yeptris_wasm_stream_close(int h) {
    if (h < 0 || h >= YW_STREAM_SLOTS) {
        return;
    }
    yeptris_wasm_frame_close(h);
    if (g_st[h].rec != NULL) {
        yeptris_recorder_free(g_st[h].rec);
    }
    memset(&g_st[h], 0, sizeof g_st[h]);
}

/* ---- validation (validate.h) -------------------------------------------
 *
 * The engine ships three validation doors — the SCHEMA-FAMILY walk
 * (yeptris_validate, the YeptrisSchema kind rides as a plain int
 * parameter), the one-shot JSON SCHEMA walk (yeptris_json_schema_
 * validate) and the COMPILED economy (yeptris_schema_compile /
 * yeptris_schema_validate / yeptris_schema_free: parse the schema
 * once, validate many streams).
 *
 * Diagnostics cross as DATA, never as pointers: the whole report
 * drains once into the same g_out arena the JSON answers use, spelled
 * as one JSON array of raw records
 *
 *   {"code":N,"path":"...","message":"...","line":N,"col":N,"offset":N}
 *
 * `path` is the engine's JSON-pointer instance path ("/a/b/0", ~0/~1
 * escaped; "" at the root), `message` its bounded detail. The
 * code -> keyword mapping is binding-owned (the same law the ruby/py
 * faces follow) and lives in src/index.js — the shim carries the raw
 * record only. The report frees inside the shim on every path; the
 * JS answer arrives via the g_out discipline (read + out_free), so
 * nothing engine-owned survives the call.
 *
 * Statuses through the wasm boundary: YEPTRIS_OK (valid) and
 * YEPTRIS_ERROR_SCHEMA (invalid: the report carries diagnostics) both
 * publish the array; every other status is a call failure —
 * last_error carries the why, g_out is untouched. The host reads
 * g_out for statuses 0 and 9 only.
 *
 * The compiled handle crosses as an opaque i32 (a wasm32 pointer):
 * the host stores it and hands it back; free rides
 * yeptris_wasm_schema_free. A compile failure answers 0 with
 * last_error set. The engine carries NO schema KIND on the compile
 * door (a compiled handle is a JSON-Schema document by
 * validate.h's contract) — the family kind selection lives on the
 * validate door, exactly as the C surface spells it. */

/* A growable append buffer for the report JSON. */
typedef struct {
    char *p;
    size_t len, cap;
    int failed;
} yw_buf;

static void yw_buf_grow(yw_buf *b, size_t need) {
    if (b->failed || b->len + need <= b->cap) {
        return;
    }
    size_t ncap = b->cap ? b->cap : 256;
    while (ncap < b->len + need) {
        ncap *= 2;
    }
    char *np = (char *)realloc(b->p, ncap);
    if (np == NULL) {
        free(b->p);
        b->p = NULL;
        b->failed = 1;
        return;
    }
    b->p = np;
    b->cap = ncap;
}

static void yw_buf_puts(yw_buf *b, const char *s) {
    size_t n = strlen(s);
    yw_buf_grow(b, n + 1);
    if (b->failed) {
        return;
    }
    memcpy(b->p + b->len, s, n);
    b->len += n;
}

/* Appends s as one JSON string literal: quote, escape (the bounded
 * detail text can carry quotes, backslashes and control characters —
 * the instance's own scalars appear in it), close. */
static void yw_buf_putjson(yw_buf *b, const char *s) {
    yw_buf_grow(b, 1);
    if (b->failed) {
        return;
    }
    b->p[b->len++] = '"';
    for (const unsigned char *c = (const unsigned char *)s; *c != '\0'; c++) {
        char esc[8];
        switch (*c) {
        case '"':
            yw_buf_puts(b, "\\\"");
            break;
        case '\\':
            yw_buf_puts(b, "\\\\");
            break;
        case '\b':
            yw_buf_puts(b, "\\b");
            break;
        case '\f':
            yw_buf_puts(b, "\\f");
            break;
        case '\n':
            yw_buf_puts(b, "\\n");
            break;
        case '\r':
            yw_buf_puts(b, "\\r");
            break;
        case '\t':
            yw_buf_puts(b, "\\t");
            break;
        default:
            if (*c < 0x20) {
                snprintf(esc, sizeof esc, "\\u%04x", (unsigned)*c);
                yw_buf_puts(b, esc);
            } else {
                yw_buf_grow(b, 1);
                if (b->failed) {
                    return;
                }
                b->p[b->len++] = (char)*c;
            }
            break;
        }
        if (b->failed) {
            return;
        }
    }
    yw_buf_grow(b, 2);
    if (b->failed) {
        return;
    }
    b->p[b->len++] = '"';
    b->p[b->len] = '\0';
}

static void yw_buf_putint(yw_buf *b, long v) {
    char tmp[32];
    snprintf(tmp, sizeof tmp, "%ld", v);
    yw_buf_puts(b, tmp);
}

/* Drains the whole report into g_out as the JSON array and frees the
 * report — exactly once, on every path. rep may be NULL (an empty
 * answer: the parse-failed statuses never reach here, but an engine
 * that hands back no report for a valid empty stream does). */
static int yeptris_wasm_publish_report(yeptris_validate_report *rep) {
    size_t n = rep != NULL ? yeptris_validate_report_count(rep) : 0;
    yw_buf b;
    memset(&b, 0, sizeof b);
    yw_buf_puts(&b, "[");
    for (size_t i = 0; i < n; i++) {
        const yeptris_diagnostic *d = yeptris_validate_report_at(rep, i);
        if (d == NULL) {
            break;
        }
        if (i != 0) {
            yw_buf_puts(&b, ",");
        }
        yw_buf_puts(&b, "{\"code\":");
        yw_buf_putint(&b, (long)d->code);
        yw_buf_puts(&b, ",\"path\":");
        yw_buf_putjson(&b, d->path);
        yw_buf_puts(&b, ",\"message\":");
        yw_buf_putjson(&b, d->detail);
        yw_buf_puts(&b, ",\"line\":");
        yw_buf_putint(&b, (long)d->line);
        yw_buf_puts(&b, ",\"col\":");
        yw_buf_putint(&b, (long)d->col);
        yw_buf_puts(&b, ",\"offset\":");
        yw_buf_putint(&b, (long)d->offset);
        yw_buf_puts(&b, "}");
    }
    yw_buf_puts(&b, "]");
    yeptris_validate_report_free(rep);
    if (b.failed) {
        return YEPTRIS_ERROR_MEMORY;
    }
    /* Ownership moves to g_out: yeptris_wasm_out_free releases it via
     * yeptris_free (plain free) — the same allocator this realloc/malloc
     * pair rides, so the hand-off is symmetric. */
    publish_out(b.p, b.len);
    return YEPTRIS_OK;
}

/* The status a validate call answers with: OK and ERROR_SCHEMA both
 * publish the report; the caller (JS) reads g_out for those two and
 * treats the rest as a call failure. */
static int yeptris_wasm_validate_status(YeptrisStatus st, yeptris_validate_report *rep) {
    if (st != YEPTRIS_OK && st != YEPTRIS_ERROR_SCHEMA) {
        capture_error();
        return (int)st;
    }
    if (yeptris_wasm_publish_report(rep) != 0) {
        capture_plain("diagnostic serialization failed");
        return YEPTRIS_ERROR_MEMORY;
    }
    return (int)st;
}

/* The SCHEMA-FAMILY walk: schema_kind is YeptrisSchema (resolve.h) —
 * the engine validates that the kind IS a validation family and
 * answers YEPTRIS_ERROR_ARG otherwise. */
EMSCRIPTEN_KEEPALIVE
int yeptris_wasm_validate(const char *data, size_t len, int schema_kind) {
    yeptris_validate_report *rep = NULL;
    YeptrisStatus st = yeptris_validate(data, len, (YeptrisSchema)schema_kind, &rep);
    return yeptris_wasm_validate_status(st, rep);
}

/* The one-shot JSON SCHEMA walk (draft 2020-12 subset; validate.h). */
EMSCRIPTEN_KEEPALIVE
int yeptris_wasm_json_schema_validate(const char *schema, size_t schema_len, const char *data,
                                      size_t len) {
    yeptris_validate_report *rep = NULL;
    YeptrisStatus st = yeptris_json_schema_validate(schema, schema_len, data, len, &rep);
    return yeptris_wasm_validate_status(st, rep);
}

/* The COMPILED economy. The handle is an opaque wasm32 pointer the
 * host stores verbatim; 0 = compile failed (last_error carries the
 * why). */
EMSCRIPTEN_KEEPALIVE
yeptris_schema *yeptris_wasm_schema_compile(const char *bytes, size_t n) {
    yeptris_schema *s = yeptris_schema_compile(bytes, n);
    if (s == NULL) {
        capture_error();
    }
    return s;
}

EMSCRIPTEN_KEEPALIVE
int yeptris_wasm_schema_validate(yeptris_schema *s, const char *data, size_t len) {
    yeptris_validate_report *rep = NULL;
    YeptrisStatus st = yeptris_schema_validate(s, data, len, &rep);
    return yeptris_wasm_validate_status(st, rep);
}

EMSCRIPTEN_KEEPALIVE
void yeptris_wasm_schema_free(yeptris_schema *s) { yeptris_schema_free(s); }

/* ---- the plan face (plan.h) --------------------------------------------
 *
 * The compiled columnar walk: a plan compiles once from a strict-JSON
 * spec (kind seq/map, a path — string or segmented string array — and
 * typed leaf children) and applies to a parsed document in ONE C pass,
 * answering typed columns. yeptris-rs 0.6.78 `pub mod plan` is the
 * reference wrapper shape.
 *
 * Across the wasm boundary the walk is RETAINED state, same lifecycle
 * as the events drain: the result BORROWS the document (its string
 * columns are (ptr,len) views into the document's regions) and the
 * document borrows its input — so walk() retains the input copy, the
 * document and the result in globals, the host reads its answers out
 * through the accessor exports (every column accessor hands back a raw
 * heap pointer the host copies from), and plan_walk_free releases all
 * three. A new walk releases a previous undrained one defensively.
 *
 * The result pointer itself is never handed to the host — the retained
 * globals are the single source, and a monotonically rising seq guard
 * lets the host refuse a stale result object instead of silently
 * answering the newer walk's data (the module-guard law: a stale read
 * refuses loudly, never lies). */

static YeptrisDocument g_pw_doc;
static char *g_pw_buf;
static yeptris_plan_result *g_pw_res;
static unsigned g_pw_seq;

static void yeptris_wasm_plan_walk_release(void) {
    /* the result borrows the document, the document the buffer — this
     * order, always */
    yeptris_plan_result_free(g_pw_res);
    g_pw_res = NULL;
    yeptris_document_free(g_pw_doc);
    g_pw_doc = NULL;
    free(g_pw_buf);
    g_pw_buf = NULL;
}

/* The plan handle crosses as an opaque wasm32 pointer the host stores
 * verbatim (the compiled-schema pattern): 0 = compile failed, with the
 * why on the error channel. A spec that PARSES but is then rejected
 * (an unknown kind value, a malformed child) sets no engine message —
 * the channel would answer a stale why from an earlier call. Compare
 * the channel across the call: unchanged means the engine said
 * nothing, and the generic reason stands instead of a lie. */
EMSCRIPTEN_KEEPALIVE
yeptris_plan *yeptris_wasm_plan_compile(const char *spec, size_t len) {
    char prev[256];
    const char *b = yeptris_last_error(NULL, NULL);
    snprintf(prev, sizeof prev, "%s", b ? b : "");
    YeptrisStatus st = YEPTRIS_OK;
    yeptris_plan *plan = yeptris_plan_compile(spec, len, &st);
    if (plan != NULL) {
        return plan;
    }
    const char *after = yeptris_last_error(NULL, NULL);
    if (after != NULL && after[0] != '\0' && strcmp(after, prev) != 0) {
        capture_error(); /* the engine's why + position (spec JSON refused) */
    } else {
        capture_plain(st == YEPTRIS_ERROR_ARG ? "the plan spec is not a valid plan document"
                                              : "the plan spec failed to parse");
    }
    return NULL;
}

EMSCRIPTEN_KEEPALIVE
int yeptris_wasm_plan_column_count(const yeptris_plan *plan) {
    return plan != NULL ? (int)yeptris_plan_column_count(plan) : 0;
}

EMSCRIPTEN_KEEPALIVE
void yeptris_wasm_plan_free(yeptris_plan *plan) { yeptris_plan_free(plan); }

EMSCRIPTEN_KEEPALIVE
int yeptris_wasm_plan_walk(const yeptris_plan *plan, const char *data, size_t len) {
    yeptris_wasm_plan_walk_release(); /* defensive: an undrained walk */
    g_pw_buf = (char *)malloc(len > 0 ? len : 1);
    if (g_pw_buf == NULL) {
        capture_plain("plan walk allocation failed");
        return YEPTRIS_ERROR_MEMORY;
    }
    if (len > 0) {
        memcpy(g_pw_buf, data, len);
    }
    YeptrisStatus st = YEPTRIS_OK;
    g_pw_doc = yeptris_parse(g_pw_buf, len, &st);
    if (g_pw_doc == NULL) {
        capture_error(); /* the YAML itself refused: the engine's why */
        free(g_pw_buf);
        g_pw_buf = NULL;
        return (int)st;
    }
    g_pw_res = yeptris_document_plan_walk(g_pw_doc, plan, &st);
    if (g_pw_res == NULL) {
        /* the shape-disagreement class (PARSE) carries no engine
         * message; everything else is memory/arg — say so directly,
         * never a stale channel text */
        capture_plain(st == YEPTRIS_ERROR_PARSE ? "the document shape disagrees with the plan"
                                                : "the plan walk failed");
        yeptris_document_free(g_pw_doc);
        g_pw_doc = NULL;
        free(g_pw_buf);
        g_pw_buf = NULL;
        return (int)st;
    }
    g_pw_seq++;
    return YEPTRIS_OK;
}

EMSCRIPTEN_KEEPALIVE
unsigned yeptris_wasm_plan_seq(void) { return g_pw_seq; }

EMSCRIPTEN_KEEPALIVE
int yeptris_wasm_plan_rows(void) {
    return g_pw_res != NULL ? (int)yeptris_plan_result_rows(g_pw_res) : 0;
}

EMSCRIPTEN_KEEPALIVE
int yeptris_wasm_plan_kind(size_t col) {
    return g_pw_res != NULL ? yeptris_plan_result_kind(g_pw_res, col) : -1;
}

EMSCRIPTEN_KEEPALIVE
const int64_t *yeptris_wasm_plan_ints(size_t col) {
    return g_pw_res != NULL ? yeptris_plan_result_ints(g_pw_res, col) : NULL;
}

EMSCRIPTEN_KEEPALIVE
const double *yeptris_wasm_plan_floats(size_t col) {
    return g_pw_res != NULL ? yeptris_plan_result_floats(g_pw_res, col) : NULL;
}

EMSCRIPTEN_KEEPALIVE
const yeptris_plan_str *yeptris_wasm_plan_strs(size_t col) {
    return g_pw_res != NULL ? yeptris_plan_result_strs(g_pw_res, col) : NULL;
}

EMSCRIPTEN_KEEPALIVE
const uint8_t *yeptris_wasm_plan_nulls(size_t col) {
    return g_pw_res != NULL ? yeptris_plan_result_nulls(g_pw_res, col) : NULL;
}

EMSCRIPTEN_KEEPALIVE
void yeptris_wasm_plan_walk_free(void) { yeptris_wasm_plan_walk_release(); }

/* ---- the tape face (tape.h) --------------------------------------------
 *
 * The compact JSON tape: one fused strict walk appends ONE record per
 * token — no DOM, no links, no views. Records are three parallel
 * columns (kind byte, off, len); numbers record spans only (the
 * grammar is validated at parse on the strict route; convert is the
 * authority for the lenient route's deferred records). Strings stay
 * zero-copy spans into the caller's buffer — so the shim retains a
 * COPY of the input for the tape's lifetime, same law as the walk:
 * parse (feed, copy, construct), the accessor reads, then an explicit
 * free. A new parse releases a previous undrained tape defensively.
 *
 * The engine hands the tape back through a caller-provided struct
 * (parse memsets it), so the retained state is one static struct plus
 * the buffer copy — and the seq guard idiom carries over: the host
 * refuses a stale tape object instead of silently answering the newer
 * parse's records. yeptris_tape_columns runs before every pointer
 * hand-out (the compat columns materialize lazily on the interleaved
 * route; a no-op when already materialized). */

static yeptris_json_tape g_tp;
static char *g_tp_buf;
static int g_tp_buf_owned; /* g_tp_buf is the host's malloc (owned twin) */
static unsigned g_tp_seq;
static int g_tp_live;

/* The live tape's column block (yeptris-ts#97): the seq, record count
 * and three column pointers at a fixed address, so the host reads them
 * straight off the heap. Published after every successful parse (the
 * strict route's columns are eager — tape.h column-primary — so the
 * block is valid with no materialize call) and republished by
 * yeptris_wasm_tape_columns for the lazy record-primary routes and
 * older hosts (#97's remainder). The seq word is cleared on every
 * parse start, parse failure and free: a block word of 0 can never
 * name a live generation (g_tp_seq starts at 1). wasm32 addresses are
 * 32-bit.
 *
 * Words 5 and 6 (yeptris-ts#2013, appended): the packed small-tape
 * snapshot (pointer, byte length), or 0/0 above the record threshold.
 * See g_tp_snap below. */
static uint32_t g_tp_info[7]; /* seq, count, kinds, offs, lens, snap, snap_len */

/* The small-tape snapshot block (yeptris-ts#2013): the strict route's
 * columns are three separate carves of the tape block, and the host's
 * columns() answer is ONE backing store in the #97 layout (kinds, then
 * offs and lens at 4-byte-aligned offsets). Below SNAP_MAX_RECORDS the
 * shim packs that contiguous layout once at publication (a few hundred
 * bytes of memcpy), so the host copies ONE heap span natively — a
 * single slice — instead of running a per-record JS loop, which in a
 * cold V8 tier priced at ~3 us of the 10 us small-document row. Above
 * the threshold the host keeps the loop/set() snapshot path (a large
 * document never pays the pack). */
#define TAPE_SNAP_MAX_RECORDS 256u
static uint8_t g_tp_snap[(TAPE_SNAP_MAX_RECORDS + 3u) + 8u * TAPE_SNAP_MAX_RECORDS];

static void tape_publish_info(void) {
    g_tp_info[0] = g_tp_seq;
    g_tp_info[1] = (uint32_t)g_tp.count;
    g_tp_info[2] = (uint32_t)(uintptr_t)g_tp.kinds;
    g_tp_info[3] = (uint32_t)(uintptr_t)g_tp.offs;
    g_tp_info[4] = (uint32_t)(uintptr_t)g_tp.lens;
    g_tp_info[5] = 0;
    g_tp_info[6] = 0;
    size_t count = g_tp.count;
    if (count == 0 || count > TAPE_SNAP_MAX_RECORDS || g_tp.kinds == NULL ||
        g_tp.offs == NULL || g_tp.lens == NULL) {
        return;
    }
    size_t k_end = (count + 3u) & ~(size_t)3u;
    memcpy(g_tp_snap, g_tp.kinds, count);
    memcpy(g_tp_snap + k_end, g_tp.offs, count * sizeof(uint32_t));
    memcpy(g_tp_snap + k_end + count * sizeof(uint32_t), g_tp.lens,
           count * sizeof(uint32_t));
    g_tp_info[5] = (uint32_t)(uintptr_t)g_tp_snap;
    g_tp_info[6] = (uint32_t)(k_end + 8u * count);
}

/* Releases the retained source. The owned twin's buffer is the host's
 * malloc (freed here); the arena twin's is g_tape_in (borrowed — the
 * arena outlives every tape). */
static void tape_release_source(void) {
    if (g_tp_buf_owned) {
        free(g_tp_buf);
    }
    g_tp_buf = NULL;
    g_tp_buf_owned = 0;
}

/* Drops any live tape before a new parse (the defensive law: a tape
 * the host did not free is released here) and clears the column
 * block so an older tape's generation can never match it. */
static void tape_reset(void) {
    if (g_tp_live) {
        yeptris_tape_free(&g_tp);
        g_tp_live = 0;
    }
    tape_release_source();
    g_tp_info[0] = 0;
    g_tp_info[5] = 0;
    g_tp_info[6] = 0;
}

/* The small-document input arena (yeptris-ts#2013): one module-owned
 * span the host encodes into directly, so a small parse pays NO
 * per-call malloc/free crossing and NO source copy — the tape borrows
 * the arena as its source span and the next parse overwrites it,
 * staling the previous tape exactly as the owned twin's free did. The
 * host grows it through yeptris_wasm_tape_input_reserve only when its
 * cached capacity is short; a document past the host's threshold
 * keeps the malloc/owned doors, so a large document is never retained
 * here. */
static char *g_tape_in;
static size_t g_tape_in_cap;

EMSCRIPTEN_KEEPALIVE
char *yeptris_wasm_tape_input_reserve(size_t len) {
    if (len <= g_tape_in_cap) {
        return g_tape_in;
    }
    size_t cap = g_tape_in_cap != 0 ? g_tape_in_cap : 1024;
    while (cap < len) {
        cap *= 2;
    }
    char *p = (char *)realloc(g_tape_in, cap);
    if (p == NULL) {
        capture_plain("tape input allocation failed");
        return NULL;
    }
    g_tape_in = p;
    g_tape_in_cap = cap;
    return g_tape_in;
}

/* The transient small-document TEXT arena (yeptris-ts#2013): the DOM
 * faces that take JSON text (parseJson's input, serializeJson's wire,
 * the load/dump doors) encode into this module-owned span and pass
 * (ptr, len) straight in — no host malloc/free crossing. Independent
 * of g_tape_in so a live tape's borrowed source can never be clobbered
 * by a DOM call. */
static char *g_text_in;
static size_t g_text_in_cap;

EMSCRIPTEN_KEEPALIVE
char *yeptris_wasm_text_input_reserve(size_t len) {
    if (len <= g_text_in_cap) {
        return g_text_in;
    }
    size_t cap = g_text_in_cap != 0 ? g_text_in_cap : 1024;
    while (cap < len) {
        cap *= 2;
    }
    char *p = (char *)realloc(g_text_in, cap);
    if (p == NULL) {
        capture_plain("text input allocation failed");
        return NULL;
    }
    g_text_in = p;
    g_text_in_cap = cap;
    return g_text_in;
}

EMSCRIPTEN_KEEPALIVE
int yeptris_wasm_tape_parse(const char *data, size_t len) {
    tape_reset();
    char *buf = (char *)malloc(len > 0 ? len : 1);
    if (buf == NULL) {
        capture_plain("tape allocation failed");
        return YEPTRIS_ERROR_MEMORY;
    }
    if (len > 0) {
        memcpy(buf, data, len);
    }
    g_tp_buf = buf;
    g_tp_buf_owned = 1;
    YeptrisStatus st = yeptris_parse_json_tape(buf, len, &g_tp);
    if (st != YEPTRIS_OK) {
        capture_error();
        tape_release_source();
        return (int)st;
    }
    g_tp_live = 1;
    g_tp_seq++;
    tape_publish_info();
    return YEPTRIS_OK;
}

EMSCRIPTEN_KEEPALIVE
unsigned yeptris_wasm_tape_seq(void) { return g_tp_seq; }

/* The OWNED twin (yeptris-ts#78): the host's malloc'd input becomes
 * the retained source copy DIRECTLY — the engine only borrows the
 * buffer (tape.h), so the copying twin's malloc + memcpy of the whole
 * document was a second crossing of the same bytes. Ownership passes
 * on EVERY outcome: a parse error frees the buffer here, so the host
 * never frees what it handed over (it allocated it with this
 * module's malloc — one allocator, one free). The string face's
 * TextEncoder span and the bytes face's HEAPU8.set span both ride
 * this door; the host probes for the export and falls back to the
 * copying twin on an older dist. */
EMSCRIPTEN_KEEPALIVE
int yeptris_wasm_tape_parse_owned(char *data, size_t len) {
    tape_reset();
    g_tp_buf = data;
    g_tp_buf_owned = 1;
    if (g_tp_buf == NULL) {
        capture_plain("tape allocation failed");
        return YEPTRIS_ERROR_MEMORY;
    }
    YeptrisStatus st = yeptris_parse_json_tape(g_tp_buf, len, &g_tp);
    if (st != YEPTRIS_OK) {
        capture_error();
        tape_release_source();
        return (int)st;
    }
    g_tp_live = 1;
    g_tp_seq++;
    tape_publish_info();
    return YEPTRIS_OK;
}

/* The ARENA twin (yeptris-ts#2013): the input already sits in the
 * module's own g_tape_in span (yeptris_wasm_tape_input_reserve's
 * answer, encoded by the host in place) and the tape BORROWS it as
 * its source span — no malloc, no copy, ONE crossing for the whole
 * parse. The info block is published on success, so the host's seq
 * read and columns() need no crossings at all. */
EMSCRIPTEN_KEEPALIVE
int yeptris_wasm_tape_parse_in(size_t len) {
    if (g_tape_in == NULL || len > g_tape_in_cap) {
        tape_reset();
        capture_plain("tape input arena was not reserved");
        return YEPTRIS_ERROR_ARG;
    }
    tape_reset();
    g_tp_buf = g_tape_in;
    g_tp_buf_owned = 0;
    YeptrisStatus st = yeptris_parse_json_tape(g_tp_buf, len, &g_tp);
    if (st != YEPTRIS_OK) {
        capture_error();
        tape_release_source();
        return (int)st;
    }
    g_tp_live = 1;
    g_tp_seq++;
    tape_publish_info();
    return YEPTRIS_OK;
}

/* The retained source span — the bytes the str records' offs/lens
 * index (the owned twin's buffer, the copying twin's copy or the
 * borrowed input arena). The host's strings face decodes every str
 * value from it in ONE pass (#78); NULL when no tape is live. The span
 * dies with the tape (free / the next parse) — the host slices it
 * while live. */
EMSCRIPTEN_KEEPALIVE
const char *yeptris_wasm_tape_source(void) { return g_tp_live ? g_tp_buf : NULL; }

EMSCRIPTEN_KEEPALIVE
int yeptris_wasm_tape_count(void) { return g_tp_live ? (int)g_tp.count : 0; }

/* The column block's address (yeptris-ts#97; the block itself is
 * declared with the tape state above). The materialize call below
 * republishes it for the lazy record-primary routes and for older
 * hosts that call it before reading; the parse doors publish it
 * directly on the strict route (#97's remainder). */
EMSCRIPTEN_KEEPALIVE
const uint32_t *yeptris_wasm_tape_info(void) { return g_tp_info; }

EMSCRIPTEN_KEEPALIVE
int yeptris_wasm_tape_columns(void) {
    if (!g_tp_live) {
        return YEPTRIS_ERROR_ARG;
    }
    if (yeptris_tape_columns(&g_tp) != 0) {
        return YEPTRIS_ERROR_MEMORY;
    }
    tape_publish_info();
    return YEPTRIS_OK;
}

EMSCRIPTEN_KEEPALIVE
const uint8_t *yeptris_wasm_tape_kinds(void) { return g_tp_live ? g_tp.kinds : NULL; }

EMSCRIPTEN_KEEPALIVE
const uint32_t *yeptris_wasm_tape_offs(void) { return g_tp_live ? g_tp.offs : NULL; }

EMSCRIPTEN_KEEPALIVE
const uint32_t *yeptris_wasm_tape_lens(void) { return g_tp_live ? g_tp.lens : NULL; }

/* Converts the number records in [from, to): ivals/dvals are the
 * HOST's malloc'd record-index-parallel buffers (the JS door zeroes
 * them and reads only the number records' slots). A span that refuses
 * to re-scan as a number answers SIZE_MAX — impossible for a tape
 * this library produced — and crosses as -1. */
EMSCRIPTEN_KEEPALIVE
int yeptris_wasm_tape_convert(size_t from, size_t to, int64_t *ivals, double *dvals) {
    if (!g_tp_live) {
        return -1;
    }
    size_t n = yeptris_tape_convert(&g_tp, from, to, ivals, dvals);
    return n == (size_t)-1 ? -1 : (int)n;
}

EMSCRIPTEN_KEEPALIVE
void yeptris_wasm_tape_free(void) {
    if (g_tp_live) {
        yeptris_tape_free(&g_tp);
        g_tp_live = 0;
    }
    tape_release_source();
    g_tp_info[0] = 0;
    g_tp_info[5] = 0;
    g_tp_info[6] = 0;
}

/* ---- the CBOR face (cbor.h) --------------------------------------------
 *
 * RFC 8949 over the same DOM: decode builds the document yeptris_parse
 * would have, encode consumes one (the dump feed re-parses the JSON
 * wire through yeptris_parse — the dump face's route; see below).
 * The engine's cbor sources compile into this bundle already (the
 * build globs every subsystem dir under src/yeptris); these exports
 * are the wasm doors.
 *
 * Byte fidelity across the boundary: CBOR INPUT may carry every byte
 * value including NULs, so it crosses as a raw (ptr,len) span the host
 * copies onto the heap (never stringToUTF8, which mangles binary); the
 * DECODE answer leaves as the compact JSON render
 * (yeptris_serialize_json_ex — JSON.parse's materialization door, the
 * same door load uses); the ENCODE answer leaves as RAW BYTES through
 * the g_out discipline (g_out_len is the byte count; the host slices
 * the heap span and out_free releases it — UTF8ToString would truncate
 * at the first NUL).
 *
 * opts rides the engine's flag bits verbatim: YEPTRIS_CBOR_STRICT
 * (decode: minimal-length arguments and text-string map keys only) and
 * YEPTRIS_CBOR_CANONICAL (encode: RFC 8949 s4.2.1 core deterministic
 * profile — minimal lengths, definite lengths, preferred floats, map
 * keys sorted bytewise on their encoded forms). The JS door spells
 * them strict / canonical (the ruby/py parity; canonical defaults ON
 * for dump, strict OFF for load — the faces' shared default).
 *
 * Errors: CBOR diagnostics carry no line/column — the engine's channel
 * holds the byte offset in the message ("... at byte N") and
 * capture_error copies it verbatim, so the JS YamlError lands with
 * line/column 0 and the offset spelled in the text. A sequence item
 * that fails mid-walk aborts the sink (nonzero return); every item the
 * sink already delivered was owned and freed by the sink itself. */

EMSCRIPTEN_KEEPALIVE
int yeptris_wasm_cbor_load(const char *data, size_t len, int opts) {
    YeptrisStatus st = YEPTRIS_OK;
    YeptrisDocument doc = yeptris_cbor_decode(data, len, (uint32_t)opts, &st);
    if (doc == NULL) {
        capture_error();
        return (int)st;
    }
    size_t out_len = 0;
    char *out = yeptris_serialize_json_ex(doc, &out_len, 1);
    yeptris_document_free(doc);
    if (out == NULL) {
        capture_plain("serialization failed");
        return YEPTRIS_ERROR_MEMORY;
    }
    publish_out(out, out_len);
    return YEPTRIS_OK;
}

/* The load_all sink: appends each item's compact JSON into one array
 * text. The callback OWNS every item (cbor.h) — freed here on both
 * paths; a serialize failure aborts the walk (nonzero). */
static int yw_cbor_seq_item(void *ctx, YeptrisDocument item, size_t index) {
    (void)index; /* the array spells order positionally */
    yw_buf *b = (yw_buf *)ctx;
    size_t out_len = 0;
    char *out = yeptris_serialize_json_ex(item, &out_len, 1);
    yeptris_document_free(item);
    if (out == NULL) {
        return 1; /* abort the iteration; the caller reports MEMORY */
    }
    if (b->len != 1) { /* after the opening '[': comma between items */
        yw_buf_puts(b, ",");
    }
    yw_buf_grow(b, out_len);
    if (!b->failed) {
        memcpy(b->p + b->len, out, out_len);
        b->len += out_len;
    }
    free(out);
    return b->failed ? 1 : 0;
}

/* CBOR Sequences (RFC 8742) -> a JSON array of every item, in stream
 * order. An empty sequence (and empty input) answers "[]"; a
 * truncated/malformed tail fails with the engine's item-index + byte
 * offset on the channel. The py face's defensive rule rides too: a
 * nonempty input that delivers zero items without an error status is
 * a parse failure, never a silent empty answer. */
EMSCRIPTEN_KEEPALIVE
int yeptris_wasm_cbor_load_all(const char *data, size_t len, int opts) {
    yw_buf b;
    memset(&b, 0, sizeof b);
    yw_buf_puts(&b, "[");
    YeptrisStatus st = YEPTRIS_OK;
    size_t n = yeptris_cbor_decode_sequence(data, len, (uint32_t)opts, yw_cbor_seq_item, &b, &st);
    if (b.failed) {
        free(b.p);
        capture_plain("a sequence item failed to serialize");
        return YEPTRIS_ERROR_MEMORY;
    }
    if (st != YEPTRIS_OK) {
        free(b.p);
        capture_error();
        return (int)st;
    }
    if (n == 0 && len > 0) {
        free(b.p);
        capture_plain("no CBOR items decoded");
        return YEPTRIS_ERROR_PARSE;
    }
    yw_buf_puts(&b, "]");
    if (b.failed) {
        free(b.p);
        capture_plain("sequence serialization failed");
        return YEPTRIS_ERROR_MEMORY;
    }
    /* Ownership moves to g_out: yeptris_wasm_out_free releases it via
     * yeptris_free (plain free) — the same allocator this realloc/
     * malloc pair rides, so the hand-off is symmetric (the report
     * drain's precedent). */
    publish_out(b.p, b.len);
    return YEPTRIS_OK;
}

/* Strict JSON IN -> one CBOR data item OUT (raw bytes in g_out). The
 * feed rides yeptris_parse — the same route the wasm dump face rides
 * (JSON is a subset of YAML 1.2 flow, so the one parse engine takes
 * it; the stringify wire's quoted strings ride in as quoted scalars,
 * its numbers/words as resolver-typed plains). The strict-JSON reader
 * is not the feed on purpose: its grammar walk depth-caps below the
 * DOM's own cap on this engine pin and refuses a quoted-string root —
 * both legal JSON.stringify shapes. The unencodable class (an alias
 * cannot arrive over a JSON wire; a non-decimal tag spell cannot
 * either) answers UNSUPPORTED with the engine's why on the channel —
 * guarded against a stale channel the way the plan-compile door is:
 * unchanged means the engine said nothing, and a generic reason
 * stands instead of a lie. */
EMSCRIPTEN_KEEPALIVE
int yeptris_wasm_cbor_dump(const char *data, size_t len, int opts) {
    char prev[256];
    const char *b0 = yeptris_last_error(NULL, NULL);
    snprintf(prev, sizeof prev, "%s", b0 ? b0 : "");
    YeptrisStatus st = YEPTRIS_OK;
    YeptrisDocument doc = yeptris_parse(data, len, &st);
    if (doc == NULL) {
        capture_error(); /* the JSON itself refused: the engine's why */
        return (int)st;
    }
    size_t out_len = 0;
    void *out = yeptris_cbor_encode(doc, (uint32_t)opts, &out_len);
    yeptris_document_free(doc);
    if (out == NULL) {
        const char *after = yeptris_last_error(NULL, NULL);
        if (after != NULL && after[0] != '\0' && strcmp(after, prev) != 0) {
            capture_error();
        } else {
            capture_plain("cbor encode failed");
        }
        return YEPTRIS_ERROR_UNSUPPORTED;
    }
    publish_out((char *)out, out_len);
    return YEPTRIS_OK;
}

/* ---- the TOML 1.0 face (toml.h; #1950 parse, #1997 emit) ---------------
 *
 * Parse: TOML in -> the DOM yeptris_toml_parse builds, out as the
 * compact JSON render (yw_json) the host materializes with JSON.parse
 * — the same door loadCbor and json_load use. The representation
 * ledger rides toml.h: tables -> JSON objects, arrays -> arrays; the
 * four date/time kinds are tag-STR scalars whose tag text is ignored
 * in JSON mode and whose source text is emitted quoted (so they arrive
 * as their verbatim strings); integers are canonical decimal numbers;
 * non-finite floats have no JSON spelling and ride quoted as their
 * normalized words ("Infinity" / "-Infinity" / "NaN"). The engine's
 * TOML diagnostics carry a 1-based line:col on the channel (and spell
 * the same position in the message; the host strips the duplicate).
 *
 * Emit: JSON wire in -> TOML 1.0.0 text out (yeptris_toml_emit). The
 * feed rides yeptris_parse — JSON is a subset of YAML 1.2 flow, the
 * dumpCbor route — so the host's JSON.stringify wire types like any
 * JSON document. The root must be a mapping (a TOML document is a
 * table); anything with no TOML spelling (a null, an alias, ...)
 * answers UNSUPPORTED with the engine's why on the channel. */

EMSCRIPTEN_KEEPALIVE
int yeptris_wasm_toml_parse(const char *data, size_t len) {
    YeptrisStatus st = YEPTRIS_OK;
    YeptrisDocument doc = yeptris_toml_parse((const void *)data, len, 0, &st);
    if (doc == NULL) {
        capture_error();
        return (int)st;
    }
    size_t out_len = 0;
    char *out = yw_json(doc, &out_len);
    yeptris_document_free(doc);
    if (out == NULL) {
        capture_plain("serialization failed");
        return YEPTRIS_ERROR_MEMORY;
    }
    publish_out(out, out_len);
    return YEPTRIS_OK;
}

EMSCRIPTEN_KEEPALIVE
int yeptris_wasm_toml_emit(const char *data, size_t len) {
    YeptrisStatus st = YEPTRIS_OK;
    YeptrisDocument doc = yeptris_parse(data, len, &st);
    if (doc == NULL) {
        capture_error();
        return (int)st;
    }
    char *out = NULL;
    size_t out_len = 0;
    YeptrisStatus es = yeptris_toml_emit(doc, &out, &out_len);
    yeptris_document_free(doc);
    if (es != YEPTRIS_OK || out == NULL) {
        capture_error();
        return (int)(es != YEPTRIS_OK ? es : YEPTRIS_ERROR_INTERNAL);
    }
    publish_out(out, out_len);
    return YEPTRIS_OK;
}

/* ---- the JMESPath query face (jmespath.h; #1945) -----------------------
 *
 * One call: compile the expression, build the data document, evaluate,
 * serialize the result as compact strict JSON
 * (yeptris_jmes_result_json), free everything, publish. The data
 * routes are the ruby face's:
 *   - strict JSON first (yeptris_parse_json — a strict parse leaves the
 *     lazy tape the evaluator walks in place, no materialization);
 *   - otherwise YAML (yeptris_parse; the DOM leg, the FIRST document of
 *     the stream; an empty stream evaluates the null document);
 *   - a text neither parses answers the YAML parse's diagnostic.
 * The result borrows the document (and a strict document borrows the
 * source span): the JSON render happens before either is freed.
 *
 * Statuses pass through verbatim — the five JMESPATH_* classes (the
 * host maps them to its error classes), PARSE/ENCODING for a bad data
 * text, ARG, MEMORY, DEPTH — with the position on the channel (compile
 * diagnostics point at the expression column; evaluation errors carry
 * none). */

EMSCRIPTEN_KEEPALIVE
int yeptris_wasm_jmespath_search(const char *expr, size_t elen, const char *data, size_t dlen) {
    YeptrisStatus st = YEPTRIS_OK;
    yeptris_jmespath *compiled = yeptris_jmespath_compile(expr, elen, &st);
    if (compiled == NULL) {
        capture_error();
        return (int)st;
    }
    YeptrisDocument doc = yeptris_parse_json(data, dlen, &st);
    if (doc == NULL) {
        doc = yeptris_parse(data, dlen, &st);
        if (doc == NULL) {
            if (st == YEPTRIS_OK) {
                /* an empty YAML stream (no document): evaluate null
                 * (YAML.load's answer, the ruby face's law) */
                doc = yeptris_parse_json("null", 4, &st);
            }
            if (doc == NULL) {
                capture_error();
                yeptris_jmespath_free(compiled);
                return (int)st;
            }
        }
    }
    yeptris_jmes_result *res = NULL;
    YeptrisStatus rc = yeptris_document_jmespath_eval(doc, compiled, &res);
    if (rc != YEPTRIS_OK || res == NULL) {
        capture_error();
        if (res != NULL) {
            yeptris_jmes_result_free(res);
        }
        yeptris_document_free(doc);
        yeptris_jmespath_free(compiled);
        return (int)(rc != YEPTRIS_OK ? rc : YEPTRIS_ERROR_INTERNAL);
    }
    size_t out_len = 0;
    char *out = yeptris_jmes_result_json(res, &out_len);
    yeptris_jmes_result_free(res);
    yeptris_document_free(doc);
    yeptris_jmespath_free(compiled);
    if (out == NULL) {
        capture_plain("jmespath result serialization failed");
        return YEPTRIS_ERROR_MEMORY;
    }
    publish_out(out, out_len);
    return YEPTRIS_OK;
}
