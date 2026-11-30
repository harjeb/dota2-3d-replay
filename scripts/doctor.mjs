/**
 * One-shot deployment check.
 *
 * Run it on the host that is supposed to be serving the site:
 *
 *   node scripts/doctor.mjs                       # checks whatever is running locally
 *   node scripts/doctor.mjs --host d2replay.fzhj.pro
 *
 * It answers the questions that are otherwise a round trip each: is the app up, on which
 * interface and port, does it answer over HTTP, is the extractor runnable, is /assets redirecting
 * to the CDN, and what does DNS say about the public hostname.
 */
import { createConnection } from 'node:net';
import { existsSync, statSync } from 'node:fs';
import { access, constants } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lookup } from 'node:dns/promises';

const args = process.argv.slice(2);
function flag(name, fallback = null) {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const next = args[i + 1];
  return next && !next.startsWith('--') ? next : true;
}

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT || flag('port', 3456));
const HOSTNAME = flag('host', null);
const BASE = `http://127.0.0.1:${PORT}`;

const results = [];
const ok = (label, detail) => results.push({ ok: true, label, detail });
const bad = (label, detail) => results.push({ ok: false, label, detail });
const info = (label, detail) => results.push({ ok: null, label, detail });

// ---------------------------------------------------------------- 1. environment

info('node', process.version);
info('cwd', ROOT);
info('PORT', String(PORT));
info('HOST', process.env.HOST || '0.0.0.0 (default)');
info('ASSETS_DIR', process.env.ASSETS_DIR || join(ROOT, 'assets'));

const cdnBase = process.env.ASSET_CDN_BASE || '';
if (cdnBase) {
  if (cdnBase.endsWith('/')) bad('ASSET_CDN_BASE', `${cdnBase} — has a trailing slash; drop it`);
  else ok('ASSET_CDN_BASE', cdnBase);
} else {
  info('ASSET_CDN_BASE', 'not set — /assets will be served from local disk');
}

const assetsDir = resolve(process.env.ASSETS_DIR || join(ROOT, 'assets'));
if (!existsSync(assetsDir)) {
  bad('assets dir', `${assetsDir} does not exist`);
} else {
  const manifest = join(assetsDir, 'manifest.json');
  if (!existsSync(manifest)) bad('assets manifest', `${manifest} missing — the model list will be empty`);
  else ok('assets manifest', `${manifest} (${statSync(manifest).size} bytes)`);
}

const extractor = resolve(process.env.DOTA3D_EXTRACT_BIN || join(ROOT, 'bin', 'dota3d-extract'));
if (!existsSync(extractor)) {
  bad('extractor', `${extractor} missing — run npm run build:extractor`);
} else {
  try {
    await access(extractor, constants.X_OK);
    ok('extractor', `${extractor} (executable)`);
  } catch {
    bad('extractor', `${extractor} is not executable — chmod +x it`);
  }
}

// ---------------------------------------------------------------- 2. is the port bound

function probePort(host, port) {
  return new Promise((done) => {
    const socket = createConnection({ host, port, timeout: 2000 });
    socket.on('connect', () => {
      socket.destroy();
      done(true);
    });
    socket.on('timeout', () => {
      socket.destroy();
      done(false);
    });
    socket.on('error', () => done(false));
  });
}

const listening =
  (await probePort('127.0.0.1', PORT)) ||
  (await probePort('::1', PORT)) ||
  (await probePort('0.0.0.0', PORT));
if (listening) ok(`port ${PORT}`, 'something is listening');
else bad(`port ${PORT}`, 'nothing is listening — is the app running?');

// ---------------------------------------------------------------- 3. does it answer

async function get(path) {
  try {
    const res = await fetch(`${BASE}${path}`, { redirect: 'manual' });
    return res;
  } catch {
    return null;
  }
}

const health = await get('/api/health');
if (!health) {
  bad('GET /api/health', 'no response — the process is not serving HTTP');
} else if (!health.ok) {
  bad('GET /api/health', `HTTP ${health.status}`);
} else {
  const body = await health.json().catch(() => null);
  ok(
    'GET /api/health',
    `ok=${body?.ok} extractorReady=${body?.extractorReady} wasm=${body?.clientExtraction?.wasm}`,
  );
}

const manifest = await get('/api/assets/manifest');
if (!manifest?.ok) {
  bad('GET /api/assets/manifest', manifest ? `HTTP ${manifest.status}` : 'no response');
} else {
  const m = await manifest.json().catch(() => null);
  const heroes = Object.keys(m?.heroes ?? {}).length;
  if (heroes > 0) ok('model manifest', `${heroes} heroes, map=${m?.map?.model ? 'yes' : 'no'}`);
  else bad('model manifest', '0 heroes — ASSETS_DIR is pointing at an empty tree');
}

const asset = await get('/assets/heroes/lina.glb');
if (!asset) {
  bad('GET /assets/heroes/lina.glb', 'no response');
} else if (asset.status === 301 || asset.status === 302) {
  ok('asset redirect', `${asset.status} -> ${asset.headers.get('location')}`);
} else if (asset.status === 200) {
  const len = Number(asset.headers.get('content-length') ?? 0);
  if (len === 0) {
    bad(
      'asset served locally',
      '200 but 0 bytes — this is a stub file. Set ASSET_CDN_BASE, or the models will not render.',
    );
  } else {
    ok('asset served locally', `${(len / 1048576).toFixed(2)} MB — full assets present`);
  }
} else {
  bad('GET /assets/heroes/lina.glb', `HTTP ${asset.status}`);
}

// ---------------------------------------------------------------- 4. public name

if (HOSTNAME) {
  try {
    const { address } = await lookup(String(HOSTNAME));
    info(`DNS ${HOSTNAME}`, address);
    if (address.startsWith('104.') || address.startsWith('172.') || address.startsWith('28.')) {
      info('', 'a Cloudflare proxy address: requests reach Cloudflare, which then dials your origin on 80/443');
      if (PORT !== 80 && PORT !== 443) {
        bad(
          'origin reachability',
          `your app is on ${PORT}, but Cloudflare only dials 80/443 by default. Either set PORT=80, ` +
            'or add an Origin Rule that rewrites the destination port to ' + PORT + ', or turn the proxy off ' +
            '(grey cloud) and browse with :' + PORT,
        );
      }
    }
  } catch (err) {
    bad(`DNS ${HOSTNAME}`, err.message);
  }
}

// ---------------------------------------------------------------- report

console.log('');
for (const r of results) {
  const tag = r.ok === true ? '  ok  ' : r.ok === false ? ' FAIL ' : ' info ';
  console.log(`${tag} ${r.label.padEnd(22)} ${r.detail}`);
}
const failures = results.filter((r) => r.ok === false).length;
console.log('');
console.log(failures === 0 ? 'no problems found' : `${failures} problem(s) above, in the order listed`);
process.exit(failures === 0 ? 0 : 1);
