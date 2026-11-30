/**
 * Node harness for the WebAssembly extractor.
 *
 * Runs `dota3dExtract()` exactly the way the browser worker will, so the wasm path can be
 * verified without a browser:
 *
 *   node scripts/wasm-harness.mjs bin/dota3d-extract.wasm replay.dem.bz2 [--hz 5]
 *
 * WASM_EXEC points at the Go toolchain's wasm_exec.js when it is not next to this file.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const wasmPath = process.argv[2];
const replayPath = process.argv[3];
if (!wasmPath || !replayPath) {
  console.error('usage: node scripts/wasm-harness.mjs <extractor.wasm> <replay.dem[.bz2]> [--hz N]');
  process.exit(2);
}

const hzIndex = process.argv.indexOf('--hz');
const hz = hzIndex > 0 ? Number(process.argv[hzIndex + 1]) : 5;

// The Go runtime expects these globals in a Node host.
globalThis.require = require;
globalThis.fs = fs;
globalThis.path = path;
globalThis.TextEncoder = require('node:util').TextEncoder;
globalThis.TextDecoder = require('node:util').TextDecoder;
globalThis.performance ??= require('node:perf_hooks').performance;
globalThis.crypto ??= require('node:crypto').webcrypto;

require(process.env.WASM_EXEC || path.join(import.meta.dirname, 'wasm_exec.js'));

const go = new Go();
go.env = { TMPDIR: require('node:os').tmpdir() };
const wasmBytes = fs.readFileSync(wasmPath);
const { instance } = await WebAssembly.instantiate(wasmBytes, go.importObject);

// Deliberately not awaited: the Go side blocks in main() and stays callable.
void go.run(instance);

const deadline = Date.now() + 10_000;
while (typeof globalThis.dota3dExtract !== 'function') {
  if (Date.now() > deadline) {
    console.error('dota3dExtract was never exported');
    process.exit(1);
  }
  await new Promise((resolve) => setTimeout(resolve, 25));
}

const raw = fs.readFileSync(replayPath);
const started = Date.now();
let lastReport = -1;

const result = globalThis.dota3dExtract(new Uint8Array(raw), {
  hz,
  chunkSec: 30,
  matchId: Number((path.basename(replayPath).match(/\d{7,12}/) || [0])[0]) || 0,
  demName: path.basename(replayPath),
  onProgress: (gameSeconds) => {
    const bucket = Math.floor(gameSeconds / 300);
    if (bucket !== lastReport) {
      lastReport = bucket;
      console.error(`  progress ${Math.floor(gameSeconds / 60)}m`);
    }
  },
});

if (!result.ok) {
  console.error('FAILED:', result.error);
  process.exit(1);
}

const names = Object.keys(result.files);
let total = 0;
for (const name of names) total += result.files[name].length;
const chunks = names.filter((n) => n.startsWith('chunks/'));

console.log('summary:', result.summaryJson);
console.log(`files: ${names.length} (${chunks.length} chunks), ${(total / 1048576).toFixed(1)} MB`);
console.log(`wall: ${((Date.now() - started) / 1000).toFixed(1)} s`);
for (const name of ['manifest.json', chunks.sort()[0], chunks.sort().at(-1)].filter(Boolean)) {
  const data = result.files[name];
  if (data) console.log(`  ${name}: ${data.length} bytes`);
}

process.exit(0);
