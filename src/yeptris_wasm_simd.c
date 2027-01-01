/* yeptris_wasm_simd.c — the wasm SIMD128 backend for the engine's text
 * kernel table (common/simd_text.h).
 *
 * The engine ships AOT dispatch for AVX2 / AVX-512 / NEON; a wasm32
 * build has none of those architectures, so yep_text_active() would
 * select the scalar reference table. This TU is the binding's wasm
 * backend: it defines yep_text_active() (the engine's own dispatch TU,
 * common/simd_text.c, is left out of the build by build.sh) and fills
 * the table with wasm_simd128 kernels for the scans the JSON faces
 * ride. Kernels the JSON lane never reaches stay on the engine's
 * scalar references — the table is one struct, so each slot is
 * independent and the scalar reference remains the truth for it.
 *
 * Every kernel is bit-identical to the scalar reference (the engine's
 * simd_text.h contract): 16-byte chunks, scalar tails, never a read
 * past len. The scans are the same ones simd_text_avx2.c implements;
 * this is their 128-bit wasm twin.
 *
 * Also here: yeptris_wasm_scan_json_facts — the strict-JSON face's
 * one-pass facts scan (self-render verdict, container depth past the
 * engine cap, backslash presence), which lets parseJson/materialize
 * and serializeJson cut the double engine pass (yeptris-ts#115).
 */

#include <stddef.h>
#include <stdint.h>
#include <string.h>

#include <emscripten/emscripten.h>

#include "common/simd_text.h"
#include "scan/json.h"

#if defined(__wasm_simd128__)
#include <wasm_simd128.h>
#endif

/* Scalar references the table falls back to (common/simd_text_scalar.c
 * and scan/json.c). */
extern const yep_text_kernels yep_text_kernels_scalar;

/* The facts scan's result bits (yeptris_wasm_scan_json_facts; the shim
 * and the host mirror these values). */
#define YW_JSON_FACT_SELF 1
#define YW_JSON_FACT_DEEP 2 /* depth reaches the engine's 256-level cap */
#define YW_JSON_FACT_ESCAPE 4
#define YW_JSON_DEEP_AT 256 /* route to the gate at the cap boundary */

#if defined(__wasm_simd128__)

static inline uint32_t yw_ctz32(uint32_t m) { return (uint32_t)__builtin_ctz(m); }

#define YW_CHUNK 16

static inline v128_t yw_splat(char c) { return wasm_i8x16_splat(c); }

static inline uint32_t yw_eq_mask(const char *p, v128_t k) {
    return (uint32_t)wasm_i8x16_bitmask(wasm_i8x16_eq(wasm_v128_load((const void *)p), k));
}

static int yw_contains(const char *s, size_t len, char c) {
    v128_t k = yw_splat(c);
    size_t i = 0;
    for (; i + YW_CHUNK <= len; i += YW_CHUNK) {
        if (yw_eq_mask(s + i, k) != 0) {
            return 1;
        }
    }
    return yep_text_contains_scalar(s + i, len - i, c);
}

static ptrdiff_t yw_find(const char *s, size_t len, char c) {
    v128_t k = yw_splat(c);
    size_t i = 0;
    for (; i + YW_CHUNK <= len; i += YW_CHUNK) {
        uint32_t m = yw_eq_mask(s + i, k);
        if (m != 0) {
            return (ptrdiff_t)(i + (size_t)yw_ctz32(m));
        }
    }
    ptrdiff_t tail = yep_text_find_scalar(s + i, len - i, c);
    return tail < 0 ? -1 : (ptrdiff_t)i + tail;
}

static size_t yw_count_char(const char *s, size_t len, char c) {
    v128_t k = yw_splat(c);
    size_t n = 0, i = 0;
    for (; i + YW_CHUNK <= len; i += YW_CHUNK) {
        n += (size_t)__builtin_popcount(yw_eq_mask(s + i, k));
    }
    return n + yep_text_count_char_scalar(s + i, len - i, c);
}

static void yw_count3(const char *s, size_t len, char c0, char c1, char c2, size_t *n0,
                      size_t *n1, size_t *n2) {
    v128_t k0 = yw_splat(c0), k1 = yw_splat(c1), k2 = yw_splat(c2);
    size_t a = 0, b = 0, d = 0, i = 0;
    for (; i + YW_CHUNK <= len; i += YW_CHUNK) {
        v128_t v = wasm_v128_load((const void *)(s + i));
        a += (size_t)__builtin_popcount((uint32_t)wasm_i8x16_bitmask(wasm_i8x16_eq(v, k0)));
        b += (size_t)__builtin_popcount((uint32_t)wasm_i8x16_bitmask(wasm_i8x16_eq(v, k1)));
        d += (size_t)__builtin_popcount((uint32_t)wasm_i8x16_bitmask(wasm_i8x16_eq(v, k2)));
    }
    size_t ta = 0, tb = 0, td = 0;
    yep_text_count3_scalar(s + i, len - i, c0, c1, c2, &ta, &tb, &td);
    *n0 = a + ta;
    *n1 = b + tb;
    *n2 = d + td;
}

static void yw_copy_count3(char *dst, const char *src, size_t len, char c0, char c1, char c2,
                           size_t *n0, size_t *n1, size_t *n2) {
    if (len == 0) {
        *n0 = *n1 = *n2 = 0;
        return;
    }
    v128_t k0 = yw_splat(c0), k1 = yw_splat(c1), k2 = yw_splat(c2);
    size_t a = 0, b = 0, d = 0, i = 0;
    for (; i + YW_CHUNK <= len; i += YW_CHUNK) {
        v128_t v = wasm_v128_load((const void *)(src + i));
        wasm_v128_store((void *)(dst + i), v);
        a += (size_t)__builtin_popcount((uint32_t)wasm_i8x16_bitmask(wasm_i8x16_eq(v, k0)));
        b += (size_t)__builtin_popcount((uint32_t)wasm_i8x16_bitmask(wasm_i8x16_eq(v, k1)));
        d += (size_t)__builtin_popcount((uint32_t)wasm_i8x16_bitmask(wasm_i8x16_eq(v, k2)));
    }
    size_t ta = 0, tb = 0, td = 0;
    if (i < len) {
        memcpy(dst + i, src + i, len - i);
        yep_text_count3_scalar(dst + i, len - i, c0, c1, c2, &ta, &tb, &td);
    }
    *n0 = a + ta;
    *n1 = b + tb;
    *n2 = d + td;
}

static ptrdiff_t yw_find_not(const char *s, size_t len, char c) {
    v128_t k = yw_splat(c);
    size_t i = 0;
    for (; i + YW_CHUNK <= len; i += YW_CHUNK) {
        uint32_t m = (~yw_eq_mask(s + i, k)) & 0xFFFFu;
        if (m != 0) {
            return (ptrdiff_t)(i + (size_t)yw_ctz32(m));
        }
    }
    ptrdiff_t tail = yep_text_find_not_scalar(s + i, len - i, c);
    return tail < 0 ? -1 : (ptrdiff_t)i + tail;
}

/* The nibble-class stop set (the simd_text.h lo/hi tables, two groups
 * like the AVX2 kernel): lane matches iff lo[b&15] & hi[b>>4]. */
static ptrdiff_t yw_stopset_find(const yep_stopset *ss, const char *s, size_t len) {
    if (ss->groups == 0 || ss->groups > 2) {
        return yep_text_stopset_find_scalar(ss, s, len);
    }
    v128_t tlo0 = wasm_v128_load((const void *)ss->lo[0]);
    v128_t thi0 = wasm_v128_load((const void *)ss->hi[0]);
    v128_t tlo1 = wasm_v128_load((const void *)ss->lo[1]);
    v128_t thi1 = wasm_v128_load((const void *)ss->hi[1]);
    v128_t f = yw_splat(0x0F);
    int two = ss->groups > 1;
    size_t i = 0;
    for (; i + YW_CHUNK <= len; i += YW_CHUNK) {
        v128_t v = wasm_v128_load((const void *)(s + i));
        v128_t lo = wasm_v128_and(v, f);
        /* per-byte high nibble: shift 16-bit lanes by 4, mask the low
         * nibble of each byte (the shifted neighbour lands above it) */
        v128_t hi = wasm_v128_and(wasm_u16x8_shr(v, 4), f);
        v128_t m = wasm_v128_and(wasm_i8x16_swizzle(tlo0, lo), wasm_i8x16_swizzle(thi0, hi));
        if (two) {
            m = wasm_v128_or(
                m, wasm_v128_and(wasm_i8x16_swizzle(tlo1, lo), wasm_i8x16_swizzle(thi1, hi)));
        }
        uint32_t z = (uint32_t)wasm_i8x16_bitmask(wasm_i8x16_eq(m, yw_splat(0)));
        uint32_t nz = (~z) & 0xFFFFu;
        if (nz != 0) {
            return (ptrdiff_t)(i + (size_t)yw_ctz32(nz));
        }
    }
    ptrdiff_t tail = yep_text_stopset_find_scalar(ss, s + i, len - i);
    return tail < 0 ? -1 : (ptrdiff_t)i + tail;
}

static ptrdiff_t yw_quote_scan(const char *s, size_t len, char q, int *has_escape) {
    int esc = 0;
    size_t i = 0;
    v128_t vq = yw_splat(q);
    v128_t vbs = yw_splat('\\');
    while (i < len) {
        for (; i + YW_CHUNK <= len;) {
            v128_t v = wasm_v128_load((const void *)(s + i));
            uint32_t m = (uint32_t)wasm_i8x16_bitmask(wasm_i8x16_eq(v, vq));
            if (q == '"') {
                m |= (uint32_t)wasm_i8x16_bitmask(wasm_i8x16_eq(v, vbs));
            }
            if (m == 0) {
                i += YW_CHUNK;
                continue;
            }
            size_t k = (size_t)yw_ctz32(m);
            if (q == '"' && s[i + k] == '\\') {
                esc = 1;
                i += k + 2; /* skip the escaped byte */
                break;
            }
            if (q == '\'' && i + k + 1 < len && s[i + k + 1] == '\'') {
                esc = 1;
                i += k + 2; /* doubled quote inside a single-quoted scalar */
                break;
            }
            if (has_escape != NULL) {
                *has_escape = esc;
            }
            return (ptrdiff_t)(i + k);
        }
        if (i >= len) {
            break; /* escape at the boundary consumed the rest: unterminated */
        }
        if (i + YW_CHUNK > len) {
            int tail_esc = 0;
            ptrdiff_t r = yep_text_quote_scan_scalar(s + i, len - i, q, &tail_esc);
            esc |= tail_esc;
            if (r >= 0) {
                if (has_escape != NULL) {
                    *has_escape = esc;
                }
                return (ptrdiff_t)i + r;
            }
            break;
        }
    }
    if (has_escape != NULL) {
        *has_escape = esc;
    }
    return -1;
}

static ptrdiff_t yw_qbc_find(const char *s, size_t len) {
    size_t i = 0;
    v128_t dq = yw_splat('"'), bs = yw_splat('\\'), lim = yw_splat(0x20);
    for (; i + YW_CHUNK <= len; i += YW_CHUNK) {
        v128_t v = wasm_v128_load((const void *)(s + i));
        /* unsigned v < 0x20: wasm's u8x16_lt is the unsigned compare */
        v128_t m = wasm_v128_or(
            wasm_v128_or(wasm_i8x16_eq(v, dq), wasm_i8x16_eq(v, bs)), wasm_u8x16_lt(v, lim));
        uint32_t bits = (uint32_t)wasm_i8x16_bitmask(m);
        if (bits != 0) {
            return (ptrdiff_t)(i + (size_t)yw_ctz32(bits));
        }
    }
    ptrdiff_t r = yep_text_qbc_find_scalar(s + i, len - i);
    return r < 0 ? r : (ptrdiff_t)i + r;
}

/* The JSON string-arm stop scan (engine #2016; the struct's 17th
 * kernel): offset of the first '"', '\\', C0 control (< 0x20) or —
 * when reject_high — byte >= 0x80, or -1 when the buffer holds no
 * stop. The fused tape walk calls this slot on every JSON string
 * (tape.c LSTR_SCAN / the columns walk); the engine's own wasm table
 * carries the same kernel shape. Bit-identical to
 * yep_text_json_str_find_scalar. */
static ptrdiff_t yw_json_str_find(const char *s, size_t len, int reject_high) {
    size_t i = 0;
    v128_t dq = yw_splat('"'), bs = yw_splat('\\'), lim = yw_splat(0x20);
    v128_t hi0 = yw_splat((char)0x80);
    v128_t hsel = yw_splat(reject_high ? (char)-1 : (char)0);
    for (; i + YW_CHUNK <= len; i += YW_CHUNK) {
        v128_t v = wasm_v128_load((const void *)(s + i));
        v128_t m = wasm_v128_or(
            wasm_v128_or(wasm_i8x16_eq(v, dq), wasm_i8x16_eq(v, bs)), wasm_u8x16_lt(v, lim));
        m = wasm_v128_or(m, wasm_v128_and(wasm_u8x16_ge(v, hi0), hsel)); /* >= 0x80 class */
        uint32_t bits = (uint32_t)wasm_i8x16_bitmask(m);
        if (bits != 0) {
            return (ptrdiff_t)(i + (size_t)yw_ctz32(bits));
        }
    }
    ptrdiff_t r = yep_text_json_str_find_scalar(s + i, len - i, reject_high);
    return r < 0 ? r : (ptrdiff_t)i + r;
}

static int yw_gate_scan(const char *s, size_t len) {
    v128_t sp = yw_splat(0x20), del = yw_splat(0x7F);
    v128_t tab = yw_splat(0x09), lf = yw_splat(0x0A), cr = yw_splat(0x0D);
    v128_t hi0 = yw_splat((char)0x80);
    size_t i = 0;
    for (; i + YW_CHUNK <= len; i += YW_CHUNK) {
        v128_t x = wasm_v128_load((const void *)(s + i));
        v128_t ctrl = wasm_u8x16_lt(x, sp);                     /* 0x00-0x1F */
        v128_t high = wasm_u8x16_ge(x, hi0);                    /* >= 0x80 */
        v128_t allow = wasm_v128_or(
            wasm_i8x16_eq(x, tab), wasm_v128_or(wasm_i8x16_eq(x, lf), wasm_i8x16_eq(x, cr)));
        v128_t bad = wasm_v128_or(
            wasm_v128_or(wasm_v128_andnot(ctrl, allow), high), wasm_i8x16_eq(x, del));
        if ((uint32_t)wasm_i8x16_bitmask(bad) != 0) {
            return 1;
        }
    }
    return yep_text_gate_scan_scalar(s + i, len - i);
}

/* One 16-byte quarter's class masks (bit k = byte k). */
typedef struct yw_q16 {
    uint32_t q, bs, op, ws, c0;
} yw_q16;

static inline yw_q16 yw_quarter(const char *p) {
    v128_t v = wasm_v128_load((const void *)p);
    yw_q16 m;
    v128_t o = wasm_v128_or(
        wasm_v128_or(wasm_i8x16_eq(v, yw_splat('{')), wasm_i8x16_eq(v, yw_splat('}'))),
        wasm_v128_or(
            wasm_v128_or(wasm_i8x16_eq(v, yw_splat('[')), wasm_i8x16_eq(v, yw_splat(']'))),
            wasm_v128_or(wasm_i8x16_eq(v, yw_splat(',')), wasm_i8x16_eq(v, yw_splat(':')))));
    v128_t w = wasm_v128_or(
        wasm_v128_or(wasm_i8x16_eq(v, yw_splat(' ')), wasm_i8x16_eq(v, yw_splat('\t'))),
        wasm_v128_or(wasm_i8x16_eq(v, yw_splat('\n')), wasm_i8x16_eq(v, yw_splat('\r'))));
    m.q = (uint32_t)wasm_i8x16_bitmask(wasm_i8x16_eq(v, yw_splat('"')));
    m.bs = (uint32_t)wasm_i8x16_bitmask(wasm_i8x16_eq(v, yw_splat('\\')));
    m.op = (uint32_t)wasm_i8x16_bitmask(o);
    m.ws = (uint32_t)wasm_i8x16_bitmask(w);
    m.c0 = (uint32_t)wasm_i8x16_bitmask(wasm_u8x16_lt(v, yw_splat(0x20)));
    return m;
}

static inline void yw_quarter_merge(uint64_t *q, uint64_t *bs, uint64_t *op, uint64_t *ws,
                                    uint64_t *c0, const yw_q16 *m, unsigned quarter, int want_ws) {
    unsigned sh = 16u * quarter;
    *q |= (uint64_t)m->q << sh;
    *bs |= (uint64_t)m->bs << sh;
    *op |= (uint64_t)m->op << sh;
    if (want_ws) {
        *ws |= (uint64_t)m->ws << sh;
    }
    *c0 |= (uint64_t)m->c0 << sh;
}

static yep_chunk_masks yw_json_chunk(const char *p, size_t n) {
    /* n <= 32 per the contract; chunks under 16 take the scalar
     * reference, the rest is 16-byte lanes + a scalar tail. */
    if (n < YW_CHUNK) {
        return yep_text_json_chunk_scalar(p, n);
    }
    yep_chunk_masks m = {0, 0, 0, 0, 0, 0};
    unsigned sh = 0;
    size_t i = 0;
    for (; i + YW_CHUNK <= n; i += YW_CHUNK, sh += 16u) {
        v128_t v = wasm_v128_load((const void *)(p + i));
        v128_t o = wasm_v128_or(
            wasm_v128_or(wasm_i8x16_eq(v, yw_splat('{')), wasm_i8x16_eq(v, yw_splat('}'))),
            wasm_v128_or(
                wasm_v128_or(wasm_i8x16_eq(v, yw_splat('[')), wasm_i8x16_eq(v, yw_splat(']'))),
                wasm_v128_or(wasm_i8x16_eq(v, yw_splat(',')), wasm_i8x16_eq(v, yw_splat(':')))));
        v128_t d0 = yw_splat('0'), d9 = yw_splat('9');
        v128_t dig = wasm_v128_and(wasm_i8x16_eq(wasm_u8x16_max(v, d0), v),
                                   wasm_i8x16_eq(wasm_u8x16_min(v, d9), v));
        v128_t vs = wasm_v128_or(
            wasm_v128_or(dig, wasm_i8x16_eq(v, yw_splat('-'))),
            wasm_v128_or(
                wasm_v128_or(wasm_i8x16_eq(v, yw_splat('t')), wasm_i8x16_eq(v, yw_splat('f'))),
                wasm_i8x16_eq(v, yw_splat('n'))));
        m.quote |= (uint32_t)wasm_i8x16_bitmask(wasm_i8x16_eq(v, yw_splat('"'))) << sh;
        m.bs |= (uint32_t)wasm_i8x16_bitmask(wasm_i8x16_eq(v, yw_splat('\\'))) << sh;
        m.structurals |= (uint32_t)wasm_i8x16_bitmask(o) << sh;
        m.valstart |= (uint32_t)wasm_i8x16_bitmask(vs) << sh;
        m.c0 |= (uint32_t)wasm_i8x16_bitmask(wasm_u8x16_lt(v, yw_splat(0x20))) << sh;
    }
    for (; i < n; i++) {
        unsigned char c = (unsigned char)p[i];
        uint32_t bit = 1u << i;
        if (c == '"') {
            m.quote |= bit;
        } else if (c == '\\') {
            m.bs |= bit;
        } else if (c == '{' || c == '}' || c == '[' || c == ']' || c == ',' || c == ':') {
            m.structurals |= bit;
        } else if (c == '-' || (c >= '0' && c <= '9') || c == 't' || c == 'f' || c == 'n') {
            m.valstart |= bit;
        } else if (c < 0x20) {
            m.c0 |= bit;
        }
    }
    m.valid = n == 32 ? 0xFFFFFFFFu : ((1u << n) - 1u);
    return m;
}

static void yw_s1_tail_masks(const char *p, size_t cn, uint64_t *q, uint64_t *bs, uint64_t *op,
                             uint64_t *ws, uint64_t *c0) {
    for (size_t k = 0; k < cn; k++) {
        unsigned char c = (unsigned char)p[k];
        uint64_t bit = 1ull << k;
        if (c == '"') {
            *q |= bit;
        } else if (c == '\\') {
            *bs |= bit;
        } else if (c == '{' || c == '}' || c == '[' || c == ']' || c == ',' || c == ':') {
            *op |= bit;
        } else if (c == ' ' || c == '\t' || c == '\n' || c == '\r') {
            *ws |= bit;
        }
        if (c < 0x20) {
            *c0 |= bit;
        }
    }
}

static int yw_json_stage1(const char *p, size_t len, uint32_t *idx, size_t *nidx,
                          unsigned *flags) {
    size_t n = 0;
    uint64_t prev_in_string = 0, esc_carry = 0;
    size_t off = 0;
    for (; off + 64 <= len; off += 64) {
        uint64_t q = 0, bs = 0, op = 0, ws = 0, c0 = 0;
        for (unsigned quarter = 0; quarter < 4; quarter++) {
            yw_q16 m = yw_quarter(p + off + 16u * quarter);
            yw_quarter_merge(&q, &bs, &op, &ws, &c0, &m, quarter, 1);
        }
        n = yep_json_stage1_resolve(q, bs, op, ws, c0, ~0ull, &prev_in_string, &esc_carry, off, idx,
                                    n, flags);
    }
    if (off < len) {
        size_t cn = len - off;
        uint64_t q = 0, bs = 0, op = 0, ws = 0, c0 = 0;
        yw_s1_tail_masks(p + off, cn, &q, &bs, &op, &ws, &c0);
        n = yep_json_stage1_resolve(q, bs, op, ws, c0, (1ull << cn) - 1ull, &prev_in_string,
                                    &esc_carry, off, idx, n, flags);
    }
    *nidx = n;
    return prev_in_string ? 0 : 1;
}

static int yw_json_stage1_masks(const char *p, size_t len, struct yep_s1_block *blocks,
                                size_t *nblocks, unsigned *flags) {
    size_t nb = 0;
    uint64_t prev_in_string = 0, esc_carry = 0;
    size_t off = 0;
    for (; off + 64 <= len; off += 64) {
        uint64_t q = 0, bs = 0, op = 0, ws = 0, c0 = 0;
        for (unsigned quarter = 0; quarter < 4; quarter++) {
            yw_q16 m = yw_quarter(p + off + 16u * quarter);
            yw_quarter_merge(&q, &bs, &op, &ws, &c0, &m, quarter, 0);
        }
        blocks[nb].q = q;
        blocks[nb].bs = bs;
        blocks[nb].op = op;
        blocks[nb].c0 = c0;
        blocks[nb].tokens =
            yep_json_stage1_tokens(q, bs, op, c0, ~0ull, &prev_in_string, &esc_carry, flags);
        nb++;
    }
    if (off < len) {
        size_t cn = len - off;
        uint64_t q = 0, bs = 0, op = 0, ws = 0, c0 = 0;
        yw_s1_tail_masks(p + off, cn, &q, &bs, &op, &ws, &c0);
        blocks[nb].q = q;
        blocks[nb].bs = bs;
        blocks[nb].op = op;
        blocks[nb].c0 = c0;
        blocks[nb].tokens = yep_json_stage1_tokens(q, bs, op, c0, (1ull << cn) - 1ull,
                                                   &prev_in_string, &esc_carry, flags);
        nb++;
    }
    *nblocks = nb;
    return prev_in_string ? 0 : 1;
}

/* ---- the strict-JSON facts scan (yeptris-ts#115) ------------------------
 *
 * One pass over a strict-JSON text answers three facts the host's
 * parseJson / serializeJson pair consumes:
 *
 *   YW_JSON_FACT_SELF   the engine's compact JSON writer reproduces
 *                       this text byte-for-byte: no backslash, no
 *                       float outside strings. The text
 *                       is valid JSON (JSON.parse proved the grammar),
 *                       so the only non-string tokens are structure,
 *                       whitespace, digits, '-', the literals
 *                       true/false/null, and numbers. An integer
 *                       number token has no '.'/'e'/'E' (the engine's
 *                       INT records copy their span); an exponent is
 *                       an 'e'/'E' immediately after a digit (the
 *                       letters in true/false are not); a '.' outside
 *                       a string is always a float. Such a document
 *                       renders to itself: INT spans copy, clean STR
 *                       spans copy (raw bytes, UTF-8 included — the
 *                       clean fact is no C0 / quote / backslash), the
 *                       literals and the structure spell identically.
 *   YW_JSON_FACT_DEEP   a container reaches the engine's 256-level
 *                       depth cap (the engine's accept/reject rule at
 *                       that boundary depends on its clean-walk route,
 *                       so the caller hands it to the engine gate;
 *                       every document within 255 levels is accepted).
 *   YW_JSON_FACT_ESCAPE a backslash byte exists somewhere (the caller
 *                       takes the engine gate, which owns the escape
 *                       grammar and its refusals).
 *
 * The scan assumes a backslash-free prefix until an escape is found
 * (it returns ESCAPE the moment one appears, so an escaped quote can
 * never desynchronize the string parity). Container depth uses the
 * chunk's open/close masks: the exact per-bracket walk runs only when
 * the chunk could cross the cap (depth + opens > 256). One SIMD pass;
 * the scalar tail shares the string and digit state. */
int yeptris_wasm_scan_json_facts(const char *p, size_t len) {
    int self = 1;
    int depth = 0;
    v128_t vq = yw_splat('"'), vbs = yw_splat('\\'), vdot = yw_splat('.'),
           ve = yw_splat('e'), vE = yw_splat('E');
    v128_t vob = yw_splat('['), voc = yw_splat('{'), vcb = yw_splat(']'), vcc = yw_splat('}');
    v128_t vd0 = yw_splat('0'), vd9 = yw_splat('9');
    size_t i = 0;
    uint32_t prev_in = 0, prev_digit = 0;
    for (; i + YW_CHUNK <= len; i += YW_CHUNK) {
        v128_t v = wasm_v128_load((const void *)(p + i));
        if ((uint32_t)wasm_i8x16_bitmask(wasm_i8x16_eq(v, vbs)) != 0) {
            return YW_JSON_FACT_ESCAPE;
        }
        uint32_t qm = (uint32_t)wasm_i8x16_bitmask(wasm_i8x16_eq(v, vq));
        uint32_t in = 0;
        if (prev_in | qm) {
            uint32_t px = qm;
            px ^= px << 1;
            px ^= px << 2;
            px ^= px << 4;
            px ^= px << 8;
            px &= 0xFFFFu;
            in = px ^ (prev_in ? 0xFFFFu : 0u);
            prev_in = (in >> 15) & 1u;
        }
        if (self) {
            uint32_t dot = (uint32_t)wasm_i8x16_bitmask(wasm_i8x16_eq(v, vdot));
            uint32_t dig = (uint32_t)wasm_i8x16_bitmask(
                wasm_v128_and(wasm_u8x16_ge(v, vd0), wasm_u8x16_le(v, vd9)));
            uint32_t exp = (uint32_t)wasm_i8x16_bitmask(
                wasm_v128_or(wasm_i8x16_eq(v, ve), wasm_i8x16_eq(v, vE)));
            uint32_t pd = ((dig << 1) | prev_digit) & 0xFFFFu;
            prev_digit = (dig >> 15) & 1u;
            if (((dot | (exp & pd)) & ~in & 0xFFFFu) != 0) {
                self = 0; /* a float or an exponent outside a string */
            }
        }
        uint32_t o = (uint32_t)wasm_i8x16_bitmask(
            wasm_v128_or(wasm_i8x16_eq(v, vob), wasm_i8x16_eq(v, voc)));
        uint32_t c = (uint32_t)wasm_i8x16_bitmask(
            wasm_v128_or(wasm_i8x16_eq(v, vcb), wasm_i8x16_eq(v, vcc)));
        o &= ~in & 0xFFFFu;
        c &= ~in & 0xFFFFu;
        if (o | c) {
            int oc = __builtin_popcount(o);
            int cc = __builtin_popcount(c);
            if (depth + oc >= YW_JSON_DEEP_AT) {
                uint32_t m = o | c;
                while (m != 0) {
                    uint32_t bit = m & (~m + 1u);
                    if (o & bit) {
                        depth++;
                        if (depth >= YW_JSON_DEEP_AT) {
                            return YW_JSON_FACT_DEEP; /* self verdict unknown past the cap */
                        }
                    } else {
                        depth--;
                    }
                    m &= m - 1u;
                }
            } else {
                depth += oc - cc;
            }
        }
    }
    int in_str = (int)prev_in;
    int prev_was_digit = (int)prev_digit;
    for (; i < len; i++) {
        unsigned char c = (unsigned char)p[i];
        if (c == '\\') {
            return YW_JSON_FACT_ESCAPE;
        }
        if (in_str) {
            if (c == '"') {
                in_str = 0;
            }
        } else if (c == '"') {
            in_str = 1;
        } else if (c == '[' || c == '{') {
            if (++depth >= YW_JSON_DEEP_AT) {
                return YW_JSON_FACT_DEEP; /* self verdict unknown past the cap */
            }
        } else if (c == ']' || c == '}') {
            depth--;
        } else if (c == '.') {
            self = 0;
        } else if ((c == 'e' || c == 'E') && prev_was_digit) {
            self = 0;
        }
        prev_was_digit = (c >= '0' && c <= '9');
    }
    return self ? YW_JSON_FACT_SELF : 0;
}

/* Member for member the engine's yep_text_kernels (common/simd_text.h):
 * a positional initializer, so a slot the engine appends compiles as
 * NULL here and traps at the first call ("null function or function
 * signature mismatch" — the 0.6.128 json_str_find break). Append in
 * the header's order. */
static const yep_text_kernels yep_text_kernels_wasm = {
    yw_contains,
    yw_find,
    yep_text_find3_scalar,
    yw_count_char,
    yw_count3,
    yw_copy_count3,
    yw_find_not,
    yw_stopset_find,
    yw_quote_scan,
    yep_text_scan_stats_scalar,
    yw_qbc_find,
    yw_gate_scan,
    yep_text_line_facts_scalar,
    yw_json_chunk,
    yw_json_stage1,
    yw_json_stage1_masks,
    yw_json_str_find,
};

const yep_text_kernels *yep_text_active(void) { return &yep_text_kernels_wasm; }

/* Capability probe for the host/tests: this dist carries the wasm
 * SIMD128 kernel table. */
EMSCRIPTEN_KEEPALIVE
int yeptris_wasm_simd_enabled(void) { return 1; }

#else /* !__wasm_simd128__ */

int yeptris_wasm_scan_json_facts(const char *p, size_t len) {
    int self = 1, depth = 0, in_str = 0, prev_digit = 0;
    for (size_t i = 0; i < len; i++) {
        unsigned char c = (unsigned char)p[i];
        if (c == '\\') {
            return YW_JSON_FACT_ESCAPE;
        }
        if (in_str) {
            if (c == '"') {
                in_str = 0;
            }
        } else if (c == '"') {
            in_str = 1;
        } else if (c == '[' || c == '{') {
            if (++depth >= YW_JSON_DEEP_AT) {
                return YW_JSON_FACT_DEEP; /* self verdict unknown past the cap */
            }
        } else if (c == ']' || c == '}') {
            depth--;
        } else if (c == '.') {
            self = 0;
        } else if ((c == 'e' || c == 'E') && prev_digit) {
            self = 0;
        }
        prev_digit = (c >= '0' && c <= '9');
    }
    return self ? YW_JSON_FACT_SELF : 0;
}

const yep_text_kernels *yep_text_active(void) { return &yep_text_kernels_scalar; }

EMSCRIPTEN_KEEPALIVE
int yeptris_wasm_simd_enabled(void) { return 0; }

#endif
