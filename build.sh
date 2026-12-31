#!/usr/bin/env bash
# Builds the ES module + wasm from the engine sources at $ENGINESRC.
#   The shared workflows check out leptris/yeptris at the SSOT
#   engine_version tag (leptris-runtime.toml) and point ENGINESRC at
#   its src/; locally it defaults to ../yeptris/src (a sibling checkout).
set -euo pipefail
cd "$(dirname "$0")"
ENGINESRC="${ENGINESRC:-../yeptris/src}"
ENGINEROOT="$(dirname "$ENGINESRC")"
mkdir -p dist gen/yeptris
# version.h is CMake-generated; generate the same file here (the
# CMakeLists project VERSION is the single source of truth)
V="$(sed -nE 's/^ *VERSION ([0-9]+)\.([0-9]+)\.([0-9]+)$/\1 \2 \3/p' "$ENGINEROOT/CMakeLists.txt" | head -1)"
set -- $V
sed -e "s/@PROJECT_VERSION_MAJOR@/$1/" \
    -e "s/@PROJECT_VERSION_MINOR@/$2/" \
    -e "s/@PROJECT_VERSION_PATCH@/$3/" \
    -e "s/@PROJECT_VERSION@/$1.$2.$3/" \
    "$ENGINESRC/include/yeptris/version.h.in" > gen/yeptris/version.h
# the heap views (HEAPU8/HEAPU32) ride the Module always in current
# emcc — listing them in EXPORTED_RUNTIME_METHODS is invalid now
# (the floating emsdk's emcc warns "invalid item", tripping the
# zero-warning gate; src/index.js reads m.HEAPU8/m.HEAPU32 directly)
# STACK_SIZE: the C-recursion faces ride the wasm stack (the CBOR
# encoder's sizing/writing walk, the loadAll rebuild flattener); the
# 64KB default overflowed at ~128 nesting levels — far below the
# engine's own DOM depth cap (1000) — turning a legal document into a
# memory trap that also corrupts the module for every later call.
# 2MB carries the cap with 4x headroom.
# src/yeptris_wasm_simd.c is the wasm SIMD128 backend for the
# engine's text-kernel table (common/simd_text.h): the engine ships
# AVX2/AVX-512/NEON dispatch TUs only, so its common/simd_text.c would
# pick the scalar table on wasm. That dispatch TU is left out of this
# build and src/yeptris_wasm_simd.c provides yep_text_active(); every
# other engine TU compiles unchanged. -msimd128 enables the intrinsics
# (all SSOT nodes >= 20 and current browsers support wasm SIMD).
ENGINE_C=()
for f in "$ENGINESRC"/yeptris/*.c "$ENGINESRC"/yeptris/*/*.c "$ENGINESRC"/yeptris/*/*/*.c; do
  case "$f" in
    */common/simd_text.c | *\\common\\simd_text.c) continue ;;
  esac
  ENGINE_C+=("$f")
done
emcc -O3 -std=c11 -msimd128 \
  -I"$ENGINESRC/include" -I"$ENGINESRC" -I"$ENGINESRC/yeptris" -Igen \
  src/yeptris_wasm.c \
  src/yeptris_wasm_simd.c \
  "${ENGINE_C[@]}" \
  -s MODULARIZE=1 -s EXPORT_ES6=1 -s ENVIRONMENT=web,node -s EXPORTED_RUNTIME_METHODS="['UTF8ToString','stringToUTF8','lengthBytesUTF8']" \
  -s EXPORTED_FUNCTIONS='["_yeptris_wasm_load","_yeptris_wasm_load_all","_yeptris_wasm_json_compact","_yeptris_wasm_json_load","_yeptris_wasm_json_check","_yeptris_wasm_json_gate","_yeptris_wasm_json_gate_info","_yeptris_wasm_json_scan_facts","_yeptris_wasm_simd_enabled","_yeptris_wasm_json_dump","_yeptris_wasm_dump","_yeptris_wasm_dump_ex","_yeptris_wasm_dump_block","_yeptris_wasm_out","_yeptris_wasm_out_len","_yeptris_wasm_out_free","_yeptris_wasm_out_info","_yeptris_wasm_last_error","_yeptris_wasm_last_error_line","_yeptris_wasm_last_error_column","_yeptris_wasm_events","_yeptris_wasm_event_records","_yeptris_wasm_event_count","_yeptris_wasm_event_arena","_yeptris_wasm_event_arena_len","_yeptris_wasm_events_free","_yeptris_wasm_each_open","_yeptris_wasm_each_open_ex","_yeptris_wasm_each_next","_yeptris_wasm_each_frame","_yeptris_wasm_each_index","_yeptris_wasm_each_close","_yeptris_wasm_stream_open","_yeptris_wasm_stream_feed","_yeptris_wasm_stream_sealed","_yeptris_wasm_stream_count","_yeptris_wasm_stream_records","_yeptris_wasm_stream_arena","_yeptris_wasm_stream_arena_len","_yeptris_wasm_stream_close","_yeptris_wasm_frame_open","_yeptris_wasm_frame_next","_yeptris_wasm_frame_live","_yeptris_wasm_frame_index","_yeptris_wasm_frame_cursor","_yeptris_wasm_frame_buffer","_yeptris_wasm_frame_buffer_len","_yeptris_wasm_frame_close","_yeptris_wasm_validate","_yeptris_wasm_json_schema_validate","_yeptris_wasm_schema_compile","_yeptris_wasm_schema_validate","_yeptris_wasm_schema_free","_yeptris_wasm_plan_compile","_yeptris_wasm_plan_column_count","_yeptris_wasm_plan_free","_yeptris_wasm_plan_walk","_yeptris_wasm_plan_seq","_yeptris_wasm_plan_rows","_yeptris_wasm_plan_kind","_yeptris_wasm_plan_ints","_yeptris_wasm_plan_floats","_yeptris_wasm_plan_strs","_yeptris_wasm_plan_nulls","_yeptris_wasm_plan_walk_free","_yeptris_wasm_tape_parse","_yeptris_wasm_tape_parse_owned","_yeptris_wasm_tape_parse_in","_yeptris_wasm_tape_input_reserve","_yeptris_wasm_text_input_reserve","_yeptris_wasm_tape_seq","_yeptris_wasm_tape_source","_yeptris_wasm_tape_count","_yeptris_wasm_tape_columns","_yeptris_wasm_tape_info","_yeptris_wasm_tape_kinds","_yeptris_wasm_tape_offs","_yeptris_wasm_tape_lens","_yeptris_wasm_tape_convert","_yeptris_wasm_tape_free","_yeptris_wasm_cbor_load","_yeptris_wasm_cbor_load_all","_yeptris_wasm_cbor_dump","_yeptris_wasm_toml_parse","_yeptris_wasm_toml_emit","_yeptris_wasm_jmespath_search","_yeptris_wasm_free","_malloc","_yeptris_wasm_version"]' \
  -s WASM_BIGINT=1 \
  -s STACK_SIZE=2097152 \
  -s ALLOW_MEMORY_GROWTH=1 \
  -o dist/yeptris.mjs
ls -la dist/
