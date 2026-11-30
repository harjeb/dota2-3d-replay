/**
 * Builds the WebAssembly extractor that lets a browser parse replays locally.
 *
 * Emits into `web/public/wasm/` so the frontend build copies both files verbatim:
 *   dota3d-extract.wasm  the extractor
 *   wasm_exec.js         the Go runtime shim, which must match the toolchain that built it
 *
 *   npm run build:wasm
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const outDir = join(root, 'web', 'public', 'wasm');
const wasmName = 'dota3d-extract.wasm';

mkdirSync(outDir, { recursive: true });

const build = spawnSync(
  'go',
  ['build', '-trimpath', '-ldflags', '-s -w', '-o', join(outDir, wasmName), '.'],
  {
    cwd: join(root, 'extractor'),
    stdio: 'inherit',
    env: { ...process.env, GOOS: 'js', GOARCH: 'wasm', CGO_ENABLED: '0' },
  },
);
if (build.error) console.error(build.error.message);
if (build.status !== 0) {
  console.error('wasm build failed; is Go 1.25+ on PATH?');
  process.exit(build.status ?? 1);
}

// wasm_exec.js ships with the toolchain and is version-locked to it.
const goroot = spawnSync('go', ['env', 'GOROOT'], { encoding: 'utf8' });
const gorootPath = (goroot.stdout ?? '').trim();
const shimCandidates = [
  gorootPath && join(gorootPath, 'lib', 'wasm', 'wasm_exec.js'),
  gorootPath && join(gorootPath, 'misc', 'wasm', 'wasm_exec.js'),
].filter(Boolean);

const shim = shimCandidates.find((candidate) => existsSync(candidate));
if (!shim) {
  console.error(`wasm_exec.js not found under GOROOT (${gorootPath || 'unknown'})`);
  process.exit(1);
}
copyFileSync(shim, join(outDir, 'wasm_exec.js'));

const size = statSync(join(outDir, wasmName)).size / (1024 * 1024);
console.log(`wasm: web/public/wasm/${wasmName} (${size.toFixed(1)} MB) + wasm_exec.js`);
