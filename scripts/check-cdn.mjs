/**
 * Pre-flight check for an asset CDN (Cloudflare R2, OSS, or anything else).
 *
 * Run this against the CDN base URL before pointing the site at it. The two failure modes
 * that are expensive to discover later:
 *
 *   1. Missing `Access-Control-Allow-Origin` — `.glb` files are fetched cross-origin by
 *      THREE.GLTFLoader, so models and the map silently fail to load. The console shows a
 *      CORS error, not a 404, which reads like a path problem but is not.
 *   2. No `Cache-Control` — every visit re-downloads ~100 MB of map and hero models.
 *
 *   node scripts/check-cdn.mjs https://cdn.example.com/dota2-assets
 *   node scripts/check-cdn.mjs http://127.0.0.1:3456/assets        # for a local sanity check
 */
const base = (process.argv[2] ?? '').replace(/\/$/, '');
if (!base) {
  console.error('usage: node scripts/check-cdn.mjs <asset base url>');
  process.exit(2);
}

const PROBES = [
  { path: '/map/map.glb', label: '3D map', expectCors: true, big: true },
  { path: '/heroes/primal_beast.glb', label: 'hero model', expectCors: true, big: true },
  { path: '/particles/vfx_manifest.json', label: 'particle index', expectCors: true, big: false },
  { path: '/particles/vfx/particles__units__heroes__hero_lina.json', label: 'particle shard', expectCors: true, big: false },
  { path: '/ui/icons/heroes/lina.png', label: 'HUD icon', expectCors: false, big: false },
];

const ORIGIN = 'https://replay.example.com';
let failures = 0;

function fmt(bytes) {
  if (bytes == null) return '?';
  const mb = bytes / 1048576;
  return mb >= 1 ? `${mb.toFixed(1)} MB` : `${(bytes / 1024).toFixed(0)} KB`;
}

async function probe({ path, label, expectCors, big }) {
  const url = `${base}${path}`;
  const headers = { Origin: ORIGIN };
  // Only set Range when it is actually wanted: passing `Range: undefined` lets fetch
  // serialise the header as the literal string "undefined", which S3 answers with 400.
  if (big) headers.Range = 'bytes=0-4194303';

  let res;
  try {
    res = await fetch(url, { headers });
  } catch (err) {
    console.log(`FAIL ${label.padEnd(16)} unreachable: ${err.message}`);
    failures++;
    return;
  }

  const acao = res.headers.get('access-control-allow-origin');
  const cc = res.headers.get('cache-control') ?? res.headers.get('expires');
  const len = Number(res.headers.get('content-length')) || null;
  const range = res.headers.get('content-range');

  // `max-age=0` still sends a Cache-Control header but forces a revalidation every visit,
  // which is the same as having no cache for a 69 MB map.
  const maxAge = /max-age=(\d+)/.exec(cc ?? '')?.[1];
  const cacheOk = Boolean(cc) && (maxAge === undefined || Number(maxAge) > 0);

  // Drain so the timing below reflects a real transfer.
  const started = Date.now();
  let received = 0;
  for await (const chunk of res.body) received += chunk.length;
  const seconds = (Date.now() - started) / 1000;

  const problems = [];
  if (res.status !== 200 && res.status !== 206) problems.push(`HTTP ${res.status}`);
  if (expectCors && !acao) problems.push('no Access-Control-Allow-Origin');
  if (!cacheOk) {
    problems.push(
      cc ? `Cache-Control "${cc}" never lets the client cache` : 'no Cache-Control/Expires (visitors will re-download)',
    );
  }

  const ok = problems.length === 0;
  if (!ok) failures++;

  const speed = seconds > 0 && received > 0 ? `${(received / 1048576 / seconds).toFixed(1)} MB/s` : '-';
  console.log(
    `${ok ? 'OK  ' : 'FAIL'} ${label.padEnd(16)} ${String(res.status).padEnd(4)} ` +
      `${fmt(len).padEnd(9)} acao=${acao ? 'yes' : 'NO '} cache=${cc ? cc.slice(0, 28) : 'NO'} ` +
      `${big ? `speed=${speed}` : ''}${range ? ` ${range}` : ''}`,
  );
  if (!ok) console.log(`       -> ${problems.join('; ')}`);
}

console.log(`probing ${base}\n`);
for (const p of PROBES) await probe(p);

console.log('');
if (failures === 0) {
  console.log('all checks passed — safe to point /assets/ at this base URL');
} else {
  console.log(`${failures} check(s) failed; fix these before switching over`);
  console.log('R2 CORS (bucket settings) needs at minimum:');
  console.log('  [{ "AllowedOrigins": ["*"], "AllowedMethods": ["GET","HEAD"], "AllowedHeaders": ["*"] }]');
}
process.exit(failures === 0 ? 0 : 1);
