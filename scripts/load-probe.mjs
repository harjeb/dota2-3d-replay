/**
 * Load probe for the replay server's data paths.
 *
 * Simulates what N concurrent viewers do to the process:
 *   - big  : one large stream per user (the /api/replay/proxy shape, and .dem downloads)
 *   - small: many small gzip chunks per user (what the 3D player pulls while scrubbing)
 *
 * usage: node scripts/load-probe.mjs <baseUrl> [bigConcurrency] [smallConcurrency] [perUserChunks]
 */
const base = process.argv[2] ?? 'http://127.0.0.1:3456';
const bigConcurrency = Number(process.argv[3] ?? 10);
const smallConcurrency = Number(process.argv[4] ?? 10);
const perUserChunks = Number(process.argv[5] ?? 20);

const BIG = '/assets/map/map.glb';

function fmt(bytes) {
  const mb = bytes / 1048576;
  return `${mb >= 1000 ? (mb / 1024).toFixed(2) + ' GB' : mb.toFixed(1) + ' MB'}`;
}

/**
 * Reads a response twice over: bytes on the wire (`content-length`, after transfer encoding)
 * and bytes after decompression. Chunks are served with `Content-Encoding: gzip`, so fetch
 * inflates them transparently — counting only the inflated size overstates real traffic by
 * roughly 8x.
 */
async function fetchOnce(url, statusCounts) {
  const res = await fetch(url);
  statusCounts.set(res.status, (statusCounts.get(res.status) ?? 0) + 1);
  if (!res.ok) throw new Error(`${res.status} for ${url}`);
  let inflated = 0;
  for await (const chunk of res.body) inflated += chunk.length;
  const declared = Number(res.headers.get('content-length'));
  const wire = Number.isFinite(declared) && declared > 0 ? declared : inflated;
  return { wire, inflated, encoded: res.headers.get('content-encoding') };
}

async function probe(label, concurrency, makeUrl, reps = 1) {
  const started = Date.now();
  const samples = [];
  let errors = 0;
  let firstError = null;
  const statusCounts = new Map();
  await Promise.all(
    Array.from({ length: concurrency }, async (_, user) => {
      for (let i = 0; i < reps; i++) {
        const url = makeUrl(user, i);
        try {
          samples.push(await fetchOnce(url.startsWith('http') ? url : `${base}${url}`, statusCounts));
        } catch (err) {
          errors++;
          firstError ??= `${url}: ${err?.message ?? err}`;
        }
      }
    }),
  );
  const wire = samples.reduce((sum, s) => sum + s.wire, 0);
  const inflated = samples.reduce((sum, s) => sum + s.inflated, 0);
  const seconds = (Date.now() - started) / 1000;
  const mbps = wire / 1048576 / seconds;
  const statuses = [...statusCounts.entries()].map(([code, n]) => `${code}x${n}`).join(' ');
  console.log(
    `${label}: ${samples.length} responses in ${seconds.toFixed(1)}s -> ${fmt(wire)} counted ` +
      `= ${mbps.toFixed(0)} MB/s (${(mbps * 8).toFixed(0)} Mbit/s)  [${statuses}]` +
      `${errors ? `, ${errors} errors` : ''}`,
  );
  if (inflated !== wire) {
    console.log(`  inflated to ${fmt(inflated)} (${(inflated / wire).toFixed(1)}x)`);
  } else {
    // Chunks are stored as .json.gz and served with Content-Encoding: gzip and no
    // Content-Length, so fetch inflates them and there is nothing to compare against.
    // On-the-wire bytes for one chunk are the size of its file on disk.
    console.log(`  streamed without Content-Length; chunks travel as their on-disk .gz size`);
  }
  if (firstError) console.log(`  first error: ${firstError}`);
  return { wire, inflated, seconds, mbps, errors, statusCounts, samples };
}

async function sampleServer() {
  // The server is a separate process; read it from the OS if possible.
  const { execSync } = await import('node:child_process');
  try {
    const out = execSync(
      `powershell -NoProfile -Command "(Get-Process node -ErrorAction SilentlyContinue | Measure-Object WorkingSet64 -Sum).Sum"`,
      { encoding: 'utf8' },
    ).trim();
    const total = Number(out);
    return Number.isFinite(total) && total > 0 ? total : null;
  } catch {
    return null;
  }
}

const before = await sampleServer();
console.log(`target: ${base}`);
console.log(`server RSS before: ${before ? fmt(before) : 'unknown'}`);

const big = await probe('large streams', bigConcurrency, () => BIG);
const rssAfterBig = await sampleServer();
console.log(`server RSS after large: ${rssAfterBig ? fmt(rssAfterBig) : 'unknown'}`);

// Chunk-shaped load: every viewer scrubbing pulls a stream of ~1 MB gzip payloads.
// Chunk-shaped load: every viewer scrubbing pulls a stream of gzip payloads. The replay is
// discovered rather than hardcoded, because a fresh install ships with an empty library.
const listRes = await fetch(`${base}/api/replays`);
const library = listRes.ok ? ((await listRes.json()).replays ?? []) : [];
const probeReplay = library[0]?.id;
if (!probeReplay) {
  console.log('\nno replays in the library; skipping the chunk-stream probe');
  console.log(`download one first, e.g. curl -X POST ${base}/api/replays/download -H 'Content-Type: application/json' -d '{"matchId":"<id>","hz":15}'`);
} else {
  const small = await probe(
    'chunk streams',
    smallConcurrency,
    (user, i) => `/api/replays/${probeReplay}/chunks/${(user + i * smallConcurrency) % 70}`,
    perUserChunks,
  );

  const rssAfterSmall = await sampleServer();
  console.log(`server RSS after chunks: ${rssAfterSmall ? fmt(rssAfterSmall) : 'unknown'}`);

  console.log('\n--- per-viewer budget ---');
  const bigPerClient = big.wire / bigConcurrency;
  const chunkPerClient = small.wire / smallConcurrency;
  console.log(`large stream : ${fmt(bigPerClient)} per client`);
  console.log(`chunk pulls  : ${fmt(chunkPerClient)} per client (${perUserChunks} chunks)`);
  console.log(`combined     : ${fmt(bigPerClient + chunkPerClient)} per client`);
  console.log(`server RSS peak: ${rssAfterSmall ? fmt(rssAfterSmall) : 'unknown'}`);
}

console.log('\n--- large-stream budget ---');
console.log(`large stream : ${fmt(big.wire / bigConcurrency)} per client (${BIG})`);
