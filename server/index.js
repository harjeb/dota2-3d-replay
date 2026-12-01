/**
 * Dota 2 3D Replay Server — Express API + SSE Job Progress + Chunk Streaming + Custom 3D Asset Host.
 */
import express from 'express';
import compression from 'compression';
import { createReadStream, existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadResolvedAssetManifest, saveMapTransform } from './assetsScanner.js';
import { createReplayPipeline } from './pipeline.js';
import { registerReplayProxy } from './proxy.js';
import { createReplayCache, DEFAULT_CACHE_BYTES } from './replayCache.js';
import { createTaskGate, DEFAULT_MAX_CONCURRENT } from './taskGate.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const DATA_DIR = resolve(process.env.REPLAY_DATA_DIR || join(ROOT, 'data'));
const ASSETS_DIR = resolve(process.env.ASSETS_DIR || join(ROOT, 'assets'));
const EXTRACTOR_NAME = process.platform === 'win32' ? 'dota3d-extract.exe' : 'dota3d-extract';
const EXTRACTOR_BIN = resolve(process.env.DOTA3D_EXTRACT_BIN || join(ROOT, 'bin', EXTRACTOR_NAME));
const WEB_DIST = resolve(ROOT, 'web', 'dist');
const PORT = Number(process.env.PORT || 3456);
// Binds every interface by default; set HOST=127.0.0.1 to keep it loopback-only (behind nginx).
const HOST = process.env.HOST || '0.0.0.0';
// When set, /assets/* is redirected here instead of being served from disk. That is how a host
// runs on `assets-stubs` (0-byte placeholders that keep the manifest correct) while the real
// bytes come from a CDN. A redirect, not a proxy: proxying would pull every download back
// through this process and defeat the point.
const ASSET_CDN_BASE = String(process.env.ASSET_CDN_BASE || '').replace(/\/+$/, '');
const ONLINE_REPLAY_DOWNLOADS = process.env.ENABLE_ONLINE_REPLAY_DOWNLOADS === '1';

// Repeat viewers of the same match should not make the server pull it from Valve again.
const REPLAY_CACHE_DIR = resolve(process.env.REPLAY_CACHE_DIR || join(DATA_DIR, 'cache', 'replay'));
const REPLAY_CACHE_MAX_BYTES = Math.max(0, Number(process.env.REPLAY_CACHE_MAX_BYTES || DEFAULT_CACHE_BYTES));
// How many replays may be in flight at once (proxied downloads). Further callers queue.
const MAX_CONCURRENT_REPLAYS = Math.max(1, Number(process.env.MAX_CONCURRENT_REPLAYS || DEFAULT_MAX_CONCURRENT));
const REPLAY_QUEUE_LIMIT = Math.max(0, Number(process.env.REPLAY_QUEUE_LIMIT || 40));

const SAFE_ID = /^[A-Za-z0-9._-]{1,64}$/;

export function createServerApp() {
  const app = express();
  const log = (msg) => console.log(`[3d-replay] ${msg}`);
  const pipeline = createReplayPipeline({
    dataDir: DATA_DIR,
    extractorBin: EXTRACTOR_BIN,
    log,
  });
  const replayCache =
    REPLAY_CACHE_MAX_BYTES > 0
      ? createReplayCache({ dir: REPLAY_CACHE_DIR, maxBytes: REPLAY_CACHE_MAX_BYTES, log })
      : null;
  const replayGate = createTaskGate({ max: MAX_CONCURRENT_REPLAYS, queueLimit: REPLAY_QUEUE_LIMIT, label: 'replay' });

  // Compression, so this process can serve browsers directly without nginx in front. The wasm
  // extractor is the reason it matters: 32.7 MB raw versus ~4.8 MB gzipped, which is the
  // difference between a 14 second and a 2 second first visit on a 20 Mbps link.
  app.use(
    compression({
      filter: (req, res) => {
        // Already-compressed payloads: the chunk reader sets Content-Encoding: gzip itself.
        if (res.getHeader('Content-Encoding')) return false;
        // Server-sent events must not be buffered by a compressor, or progress stops arriving.
        const type = String(res.getHeader('Content-Type') ?? '');
        if (type.includes('text/event-stream')) return false;
        return compression.filter(req, res);
      },
    }),
  );

  // Allow CORS in local dev (Vite proxy or direct cross-port requests)
  app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Filename, X-Match-Id, X-Sample-Hz');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    return next();
  });

  // JSON parsing for non-upload routes
  app.use((req, res, next) => {
    if (req.path === '/api/replays/upload') return next();
    return express.json({ limit: '2mb' })(req, res, next);
  });

  // Serve local 3D assets when a CDN is not configured.
  if (!ASSET_CDN_BASE) {
    // Models, textures and particle shards are large and effectively immutable, so let clients
    // keep them for a week instead of revalidating on every visit. `assets/manifest.json` is the
    // calibration file users edit, so that one always revalidates.
    app.use(
      '/assets',
      express.static(ASSETS_DIR, {
        etag: true,
        lastModified: true,
        maxAge: '7d',
        setHeaders: (res, filePath) => {
          if (filePath.endsWith(`${sep}manifest.json`)) {
            res.setHeader('Cache-Control', 'no-cache');
          }
        },
      }),
    );
  }

  app.get('/api/health', async (_req, res) => {
    res.json({
      ok: true,
      extractorReady: existsSync(EXTRACTOR_BIN),
      dataDir: DATA_DIR,
      assetsDir: ASSETS_DIR,
      steamGcConfigured: Boolean(process.env.STEAM_RETRIEVER_URL && process.env.STEAM_RETRIEVER_SECRET),
      clientExtraction: {
        wasm: existsSync(join(WEB_DIST, 'wasm', 'dota3d-extract.wasm')),
        resolve: '/api/replay/resolve',
        ...(ONLINE_REPLAY_DOWNLOADS ? { proxy: '/api/replay/proxy' } : {}),
      },
      replayCache: replayCache ? await replayCache.stats() : { disabled: true },
      replayConcurrency: replayGate.snapshot(),
    });
  });

  // The public workflow resolves official links and imports files selected by the user.
  if (!ONLINE_REPLAY_DOWNLOADS) {
    app.all(['/api/replay/proxy', '/api/replays/download'], (_req, res) => {
      res.status(403).json({
        error: 'online_replay_download_disabled',
        message: 'Download the replay to your computer, then import the local file.',
      });
    });
  }

  app.get('/api/replay/cache', async (_req, res) => {
    res.json(replayCache ? await replayCache.stats() : { disabled: true });
  });
  registerReplayProxy(app, { log, cache: replayCache, gate: replayGate });

  // List all available parsed 3D replays
  app.get('/api/replays', async (_req, res) => {
    try {
      const replays = await pipeline.listReplays();
      res.json({ replays });
    } catch (err) {
      res.status(500).json({ error: err?.message || 'failed to list replays' });
    }
  });

  // Start downloading a replay by Match ID (or direct official Valve/Perfect World URL)
  app.post('/api/replays/download', (req, res) => {
    const matchId = String(req.body?.matchId ?? '').trim();
    const replayUrl = typeof req.body?.replayUrl === 'string' ? req.body.replayUrl.trim() : '';
    // 60 is accepted; the extractor reports the rate it could actually reach (the replay's
    // tick rate caps it at 30 for Dota 2), so the manifest never overstates the density.
    const hz = Math.min(60, Math.max(1, Number(req.body?.hz) || 15));
    if (!/^[1-9]\d{4,14}$/.test(matchId)) {
      return res.status(400).json({ error: 'invalid_match_id', message: 'Please provide a valid Dota 2 Match ID' });
    }
    const job = pipeline.startDownloadJob({ matchId, replayUrl, hz });
    return res.status(202).json(job);
  });

  // Upload a local .dem / .dem.bz2 / .dem.zst binary stream directly
  app.post('/api/replays/upload', async (req, res) => {
    try {
      const filename = String(req.headers['x-filename'] || 'uploaded.dem');
      const matchIdHint = String(req.headers['x-match-id'] || '').trim() || undefined;
      const hz = Math.min(60, Math.max(1, Number(req.headers['x-sample-hz']) || 15));
      const job = await pipeline.startUploadJob({ reqStream: req, filename, matchIdHint, hz });
      res.status(202).json(job);
    } catch (err) {
      res.status(400).json({ error: err?.code || 'upload_failed', message: err?.message || 'Upload failed' });
    }
  });

  // Job polling endpoint
  app.get('/api/replays/jobs/:jobId', (req, res) => {
    const job = pipeline.getJob(req.params.jobId);
    if (!job) return res.status(404).json({ error: 'job_not_found' });
    return res.json(job);
  });

  // Live SSE progress stream for a download/upload job
  app.get('/api/replays/jobs/:jobId/events', (req, res) => {
    const job = pipeline.getJob(req.params.jobId);
    if (!job) return res.status(404).json({ error: 'job_not_found' });
    res.setHeader('Content-Type', 'text/event-stream');
    // no-transform: nothing in the chain may buffer or re-encode this stream, or the progress
    // bar stops updating.
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const send = (state) => {
      res.write(`data: ${JSON.stringify(state)}\n\n`);
      if (state.status === 'done' || state.status === 'failed') {
        unsub();
        res.end();
      }
    };
    const unsub = pipeline.subscribeJob(req.params.jobId, send);
    send(job);
    req.on('close', unsub);
  });

  // Read replay manifest
  app.get('/api/replays/:id/manifest', async (req, res) => {
    const { id } = req.params;
    if (!SAFE_ID.test(id)) return res.status(400).json({ error: 'invalid_id' });
    const manifestPath = join(pipeline.replaysDir, id, 'manifest.json');
    try {
      const text = await readFile(manifestPath, 'utf8');
      res.setHeader('Content-Type', 'application/json');
      return res.send(text);
    } catch {
      return res.status(404).json({ error: 'replay_not_found' });
    }
  });

  // Stream a compressed 30-second 3D spatial chunk (browser automatically gunzips Content-Encoding: gzip!)
  app.get('/api/replays/:id/chunks/:idx', async (req, res) => {
    const { id, idx } = req.params;
    if (!SAFE_ID.test(id) || !/^\d{1,4}$/.test(idx)) {
      return res.status(400).json({ error: 'invalid_chunk_request' });
    }
    const chunkFile = join(pipeline.replaysDir, id, 'chunks', `chunk_${String(Number(idx)).padStart(3, '0')}.json.gz`);
    try {
      await stat(chunkFile);
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Cache-Control', 'public, max-age=3600');
      createReadStream(chunkFile).pipe(res);
    } catch {
      res.status(404).json({ error: 'chunk_not_found' });
    }
  });

  // Download the preserved original .dem/.dem.bz2 file (proving we never delete raw replay data!)
  app.get('/api/replays/:id/dem', async (req, res) => {
    const { id } = req.params;
    if (!SAFE_ID.test(id)) return res.status(400).json({ error: 'invalid_id' });
    try {
      const manifest = JSON.parse(await readFile(join(pipeline.replaysDir, id, 'manifest.json'), 'utf8'));
      const demFile = manifest?.stats?.demFile;
      if (!demFile || !SAFE_ID.test(demFile)) {
        return res.status(404).json({ error: 'no_original_dem' });
      }
      const fullPath = join(pipeline.replaysDir, id, demFile);
      await stat(fullPath);
      res.setHeader('Content-Disposition', `attachment; filename="${demFile}"`);
      res.setHeader('Content-Type', 'application/octet-stream');
      createReadStream(fullPath).pipe(res);
    } catch {
      res.status(404).json({ error: 'dem_not_found' });
    }
  });

  // Dynamic 3D Asset Manifest (auto-discovers user's dropped .glb/.gltf maps & models)
  app.get('/api/assets/manifest', async (_req, res) => {
    try {
      const manifest = await loadResolvedAssetManifest(ASSETS_DIR);
      res.json(manifest);
    } catch (err) {
      res.status(500).json({ error: err?.message || 'asset_scan_failed' });
    }
  });

  // Save calibrated map coordinate transform directly to assets/manifest.json
  app.put('/api/assets/transform', async (req, res) => {
    try {
      const allowedKeys = ['scale', 'heightScale', 'modelScale', 'offsetX', 'offsetY', 'offsetZ', 'rotYDeg', 'flipZ', 'useReplayZ'];
      const patch = {};
      for (const k of allowedKeys) {
        if (k in (req.body ?? {})) patch[k] = req.body[k];
      }
      const updated = await saveMapTransform(ASSETS_DIR, patch);
      res.json(updated);
    } catch (err) {
      res.status(500).json({ error: err?.message || 'transform_save_failed' });
    }
  });

  // Vite's frontend bundles share the /assets/ prefix with the 3D assets.
  const hasWebDist = existsSync(WEB_DIST);

  // The 34 MB Go WASM extractor is by far the largest payload this process could ever serve, and
  // the only large one the compression middleware would have to gzip on the fly on every first
  // visit. With a CDN configured, hand it over exactly like the 3D assets: a 301 keeps the fetch
  // URL same-origin for the browser (the CDN target answers CORS like every other asset), and
  // `web/dist/wasm/` is copied to the CDN under the same /wasm/ path. Registered BEFORE the
  // static mount, because the local copy in web/dist would otherwise be served and the redirect
  // would never fire (the /assets/* redirect below has the opposite order, on purpose).
  if (ASSET_CDN_BASE) {
    app.get('/wasm/*', (req, res) => {
      const rest = req.path.slice('/wasm'.length);
      res.redirect(301, `${ASSET_CDN_BASE}/wasm${rest}`);
    });
  }

  if (hasWebDist) app.use(express.static(WEB_DIST));

  // Hashed Vite bundles live in web/dist/assets and keep being served from here; only the 3D
  // asset files that are absent from web/dist fall through to this redirect.
  if (ASSET_CDN_BASE) {
    app.get('/assets/*', (req, res) => {
      const rest = req.path.slice('/assets'.length);
      res.redirect(301, `${ASSET_CDN_BASE}${rest}`);
    });
  }

  if (hasWebDist) {
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/') || req.path.startsWith('/assets/')) return next();
      return res.sendFile(join(WEB_DIST, 'index.html'));
    });
  }

  return { app, pipeline, replayCache, replayGate };
}

async function boot() {
  const { app, pipeline, replayCache, replayGate } = createServerApp();
  await loadResolvedAssetManifest(ASSETS_DIR);
  if (replayCache) {
    await replayCache.ensureDir();
    const stats = await replayCache.evict();
    console.log(`[3d-replay] replay cache: ${(stats.bytes / 1048576).toFixed(1)} MB held, limit ${(replayCache.maxBytes / 1048576).toFixed(0)} MB`);
  }

  // No sample replay is generated or imported: the library starts empty and fills up as
  // replays are downloaded or uploaded. `npm run demo:generate` can seed one on demand.
  app.listen(PORT, HOST, () => {
    const scope = HOST === '0.0.0.0' ? 'all interfaces' : HOST === '::' ? 'all interfaces (IPv6)' : 'loopback only';
    console.log(`[dota2-3d-replay] listening on ${HOST}:${PORT} (${scope})`);
    console.log(`[dota2-3d-replay] replays dir: ${pipeline.replaysDir}`);
    console.log(`[dota2-3d-replay] 3D assets dir: ${ASSETS_DIR}`);
    console.log(`[dota2-3d-replay] asset CDN base: ${ASSET_CDN_BASE || '(served from disk)'}`);
    if (ONLINE_REPLAY_DOWNLOADS) {
      console.log(`[dota2-3d-replay] max concurrent replay downloads: ${replayGate.snapshot().max}`);
    }
    console.log(`[dota2-3d-replay] Go extractor: ${existsSync(EXTRACTOR_BIN) ? EXTRACTOR_BIN : 'NOT BUILT (run npm run build:extractor)'}`);
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  boot();
}
