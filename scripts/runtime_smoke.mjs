// scripts/runtime_smoke.mjs — the shared npm post-publish smoke
// (leptris/.github docs/runtime-native-release.md §3.3).
//
// Imports the INSTALLED package by name: npm-wasm-smoke copies this
// file into a clean directory outside the checkout, next to the
// node_modules the registry install produced, and runs it. A relative
// import would smoke the checkout instead of the published artifact.
// Round-trips a wasm parse (load -> dump -> load) and checks version()
// answers the engine version string; any failure exits non-zero.
import assert from "node:assert/strict";
import { load, dump, version } from "yeptris";

const engine = await version();
assert.match(
  String(engine),
  /^\d+\.\d+\.\d+/,
  `yeptris: version() answered ${JSON.stringify(engine)}`);

const source = "name: yeptris\nlangs:\n- c\n- rust\n";
const doc = await load(source);
assert.deepEqual(doc, { name: "yeptris", langs: ["c", "rust"] });

const text = await dump(doc);
const again = await load(text);
assert.deepEqual(again, doc);

console.log(
  `runtime smoke OK: yeptris engine ${engine}, round-trip ${text.length} bytes`);
