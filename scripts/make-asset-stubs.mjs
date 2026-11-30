/**
 * Builds a metadata-only mirror of the assets tree.
 *
 * `assetsScanner` decides which models the client should load by *listing files on disk*, so a
 * host that serves the bytes from a CDN still needs those names to exist — removing `assets/`
 * entirely makes `/api/assets/manifest` come back empty and every model falls back to the
 * procedural placeholder.
 *
 * The scanner only looks at names and extensions, never at contents, so a 0-byte file per asset
 * is enough. That turns a 2.4 GB directory into a few hundred KB of directory entries:
 *
 *   node scripts/make-asset-stubs.mjs --root assets --out assets-stubs
 *   ASSETS_DIR=/opt/dota2-3d-replay/assets-stubs ./deploy/start.sh
 *
 * `assets/manifest.json` is copied for real, because it carries the map calibration (scale,
 * offset, rotation) that users tune in the UI. Everything else is stubbed; pass --keep with a
 * regex to keep more, e.g. --keep 'vfx_manifest\.json$' if the CDN is not fronting /assets.
 */
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';

const args = process.argv.slice(2);
function flag(name, fallback = null) {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const next = args[i + 1];
  return next && !next.startsWith('--') ? next : true;
}

const root = resolve(String(flag('root', 'assets')));
const out = resolve(String(flag('out', 'assets-stubs')));
const dryRun = flag('dry-run', false) === true;
const keepPattern = String(flag('keep') ?? '^manifest\\.json$');
const keep = new RegExp(keepPattern);

async function walk(dir, base = dir, acc = []) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) await walk(full, base, acc);
    else if (entry.isFile()) acc.push(full);
  }
  return acc;
}

const files = await walk(root);
console.log(`source: ${root}`);
console.log(`target: ${out}${dryRun ? '  (dry run)' : ''}`);
console.log(`keeping files matching /${keepPattern}/ verbatim\n`);

let stubbed = 0;
let kept = 0;
let savedBytes = 0;

for (const file of files) {
  const rel = relative(root, file).split('\\').join('/');
  const target = join(out, rel);
  const info = await stat(file);
  const verbatim = keep.test(rel);

  if (!dryRun) {
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, verbatim ? await readFile(file) : Buffer.alloc(0));
  }

  if (verbatim) kept++;
  else {
    stubbed++;
    savedBytes += info.size;
  }
}

console.log(`${stubbed} files stubbed, ${kept} kept verbatim`);
console.log(
  `${(savedBytes / 1048576).toFixed(1)} MB of asset bytes replaced by empty placeholders` +
    (dryRun ? ' (dry run: nothing written)' : `; the mirror is ${out}`),
);
if (!dryRun) {
  console.log(`\npoint the server at it:  ASSETS_DIR=${out} npm start`);
}
