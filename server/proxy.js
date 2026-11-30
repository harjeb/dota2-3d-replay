/**
 * Thin replay proxy for the client-side extractor.
 *
 * A browser cannot download a Valve replay on its own, for two independent reasons:
 *   1. the replay edges are HTTP-only, so an HTTPS page hits mixed-content blocking;
 *   2. they send no `Access-Control-Allow-Origin` header, so fetch is rejected outright.
 * Verified against `replay121.valve.net`: plain HTTP answers 403 with no CORS header, and
 * HTTPS fails the TLS handshake.
 *
 * So the server keeps exactly three jobs — resolve a match to an official URL, stream those
 * bytes onward, and keep a bounded copy so the same match is not pulled from Valve twice.
 * Parsing, 3D extraction, rendering and storage all happen in the browser.
 */
import { createReadStream } from 'node:fs';
import { lookup } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { basename } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { isReplayUrl, replayUrlIsFor, discoverReplay } from './downloader/discovery.js';

const MAX_MATCH_ID = /^[1-9]\d{4,14}$/;
const SAFE_CACHE_KEY = /^[A-Za-z0-9._-]{1,128}$/;

/** Rejects every address range that could reach something other than Valve's public edges. */
function isPublicIPv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a >= 224) return false;
  if (a === 192 && (b === 0 || b === 2)) return false;
  if (a === 198 && (b === 18 || b === 19 || b === 51)) return false;
  if (a === 203 && b === 0) return false;
  return true;
}

function resolvePublicIPv4(hostname) {
  return new Promise((resolve, reject) => {
    lookup(hostname, { family: 4 }, (err, address) => {
      if (err || !address) {
        reject(Object.assign(new Error('dns_lookup_failed'), { code: 'dns_lookup_failed' }));
        return;
      }
      if (!isPublicIPv4(address)) {
        reject(Object.assign(new Error('non_public_replay_host'), { code: 'non_public_replay_host' }));
        return;
      }
      resolve(address);
    });
  });
}

/**
 * Cache key for a replay URL: the file name, which is already `<matchId>_<salt>.dem.bz2`, so
 * the same match is shared between clusters and the entry is readable on disk.
 */
function cacheKeyFor(target) {
  try {
    const name = basename(new URL(target).pathname);
    return SAFE_CACHE_KEY.test(name) ? name : null;
  } catch {
    return null;
  }
}

/** Streams a local file honouring a single `Range` header, so the browser can seek. */
async function sendFileWithRange(filePath, size, req, res) {
  const headers = {
    'Content-Type': 'application/octet-stream',
    'Accept-Ranges': 'bytes',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges',
  };

  const range = req.headers.range;
  if (!range) {
    res.writeHead(200, { ...headers, 'Content-Length': String(size) });
    try {
      await pipeline(createReadStream(filePath), res);
    } catch {
      res.destroy();
    }
    return;
  }

  const match = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
  let start = match?.[1] ? Number(match[1]) : null;
  let end = match?.[2] ? Number(match[2]) : null;
  if (start === null && end !== null) {
    start = Math.max(0, size - end); // suffix range: the last N bytes
    end = size - 1;
  }
  if (start === null) start = 0;
  if (end === null || end >= size) end = size - 1;

  if (!match || start > end || start >= size) {
    res.writeHead(416, { ...headers, 'Content-Range': `bytes */${size}` });
    res.end();
    return;
  }

  res.writeHead(206, {
    ...headers,
    'Content-Range': `bytes ${start}-${end}/${size}`,
    'Content-Length': String(end - start + 1),
  });
  try {
    await pipeline(createReadStream(filePath, { start, end }), res);
  } catch {
    res.destroy();
  }
}

/**
 * Fetches an official replay and forwards it. When the whole file is being downloaded and a
 * cache is configured, the same stream is teed to `<key>.part`, promoted on success and
 * discarded if the transfer fails or the client goes away.
 */
export async function streamReplay(targetUrl, req, res, { cache = null } = {}) {
  const url = new URL(targetUrl);
  let address;
  try {
    address = await resolvePublicIPv4(url.hostname);
  } catch (err) {
    res.status(400).json({ error: err.code || 'unresolvable_replay_host' });
    return;
  }

  const key = cache ? cacheKeyFor(targetUrl) : null;
  // Partial requests, and a key that is already being written, pass through uncached.
  const canCache = Boolean(cache && key && !req.headers.range && !cache.isWriting(key));
  let cacheStream = null;
  if (canCache) {
    cache.beginWrite(key);
    cacheStream = cache.openWriteStream(key);
  }
  let caching = false;

  const transport = url.protocol === 'https:' ? https : http;
  const headers = {};
  if (req.headers.range) headers.Range = req.headers.range;

  await new Promise((resolve) => {
    let settled = false;
    const finish = async (committed) => {
      if (settled) return;
      settled = true;
      if (!canCache) return resolve();
      if (committed) await cache.commit(key);
      else await cache.abort(key);
      resolve();
    };

    const upstream = transport.request(
      {
        protocol: url.protocol,
        hostname: address,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: 'GET',
        headers: { ...headers, Host: url.hostname, 'User-Agent': 'dota2-3d-replay/proxy' },
        servername: url.protocol === 'https:' ? url.hostname : undefined,
        agent: false,
      },
      (up) => {
        caching = canCache && up.statusCode === 200;
        if (cacheStream && !caching) cacheStream.destroy();

        for (const name of ['content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
          if (up.headers[name]) res.setHeader(name, up.headers[name]);
        }
        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');
        res.setHeader('X-Replay-Cache', canCache ? (caching ? 'MISS' : 'BYPASS') : 'OFF');
        res.statusCode = up.statusCode ?? 502;

        if (caching) up.pipe(cacheStream);
        up.pipe(res);

        up.on('end', () => void finish(caching));
        up.on('error', () => {
          res.destroy();
          void finish(false);
        });
      },
    );

    upstream.on('error', (err) => {
      if (!res.headersSent) res.status(502).json({ error: 'upstream_failed', message: err.message });
      else res.destroy();
      void finish(false);
    });
    // Client aborted (tab closed, seek): stop pulling bytes and drop the partial entry.
    req.on('close', () => {
      upstream.destroy();
      void finish(false);
    });
    upstream.end();
  });
}

/**
 * Registers the endpoints the client-side extractor needs.
 *
 * `gate` bounds how many replays are in flight at once; `cache` keeps finished downloads so
 * repeat viewers of the same match skip Valve entirely.
 */
export function registerReplayProxy(app, { log = console.log, cache = null, gate = null } = {}) {
  // 1) Resolve a match id to an official replay URL (OpenDota / optional Steam GC).
  app.get('/api/replay/resolve', async (req, res) => {
    const matchId = String(req.query.matchId ?? '').trim();
    if (!MAX_MATCH_ID.test(matchId)) {
      return res.status(400).json({ error: 'invalid_match_id' });
    }
    const direct = typeof req.query.url === 'string' ? req.query.url.trim() : '';
    if (direct && !replayUrlIsFor(direct, matchId)) {
      return res.status(400).json({ error: 'replay_url_mismatch', message: 'URL must be an official host for this match' });
    }
    try {
      const found = await discoverReplay(matchId, { directReplayUrl: direct || undefined, log });
      if (!found.ok) {
        return res.status(404).json({ error: found.reason, message: found.detail || found.reason });
      }
      const key = cache ? cacheKeyFor(found.replayUrl) : null;
      const hit = key ? await cache.lookup(key) : null;
      return res.json({
        ok: true,
        matchId,
        url: found.replayUrl,
        source: found.source,
        cached: Boolean(hit),
      });
    } catch (err) {
      return res.status(500).json({ error: 'resolve_failed', message: err?.message || 'lookup failed' });
    }
  });

  // 2) Stream the replay bytes, adding the CORS headers a browser needs.
  app.get('/api/replay/proxy', async (req, res) => {
    const target = typeof req.query.url === 'string' ? req.query.url.trim() : '';
    if (!isReplayUrl(target)) {
      return res.status(400).json({ error: 'invalid_replay_url', message: 'Only official Valve / Perfect World hosts' });
    }

    // A cached replay costs no upstream connection, so it is served without taking a slot.
    const key = cache ? cacheKeyFor(target) : null;
    const hit = key ? await cache.lookup(key) : null;
    if (hit) {
      await cache.touch(key);
      res.setHeader('X-Replay-Cache', 'HIT');
      await sendFileWithRange(hit.path, hit.size, req, res);
      return;
    }

    let release = null;
    if (gate) {
      try {
        release = await gate.acquire();
      } catch (err) {
        res.setHeader('Retry-After', '30');
        res.status(503).json({
          error: err.code || 'server_busy',
          message: 'Too many replays are being fetched right now; retry shortly.',
          ...gate.snapshot(),
        });
        return;
      }
    }
    try {
      await streamReplay(target, req, res, { cache });
    } finally {
      release?.();
    }
  });
}
