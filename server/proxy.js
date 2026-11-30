/**
 * Thin replay proxy for the client-side extractor.
 *
 * A browser cannot download a Valve replay on its own, for two independent reasons:
 *   1. the replay edges are HTTP-only, so an HTTPS page hits mixed-content blocking;
 *   2. they send no `Access-Control-Allow-Origin` header, so fetch is rejected outright.
 * Verified against `replay121.valve.net`: plain HTTP answers 403 with no CORS header, and
 * HTTPS fails the TLS handshake.
 *
 * So the server keeps exactly two jobs — resolve a match to an official URL, and stream those
 * bytes onward. Parsing, 3D extraction, rendering and storage all happen in the browser, which
 * means this process needs no Go toolchain, no replay storage and almost no memory.
 */
import { lookup } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { isReplayUrl, replayUrlIsFor, discoverReplay } from './downloader/discovery.js';

const MAX_MATCH_ID = /^[1-9]\d{4,14}$/;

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
 * Streams an official replay to the client, honouring `Range` so the browser can resume.
 * The socket is pinned to the resolved address, so a second lookup cannot redirect it.
 */
export async function streamReplay(targetUrl, req, res) {
  const url = new URL(targetUrl);
  let address;
  try {
    address = await resolvePublicIPv4(url.hostname);
  } catch (err) {
    return res.status(400).json({ error: err.code || 'unresolvable_replay_host' });
  }

  const transport = url.protocol === 'https:' ? https : http;
  const headers = {};
  if (req.headers.range) headers.Range = req.headers.range;
  if (req.headers['if-none-match']) headers['If-None-Match'] = req.headers['if-none-match'];

  return await new Promise((resolve) => {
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
        const passthrough = ['content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified'];
        for (const key of passthrough) {
          if (up.headers[key]) res.setHeader(key, up.headers[key]);
        }
        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');
        res.statusCode = up.statusCode ?? 502;
        up.pipe(res);
        up.on('end', () => resolve(undefined));
        up.on('error', () => {
          res.destroy();
          resolve(undefined);
        });
      },
    );

    upstream.on('error', (err) => {
      if (!res.headersSent) res.status(502).json({ error: 'upstream_failed', message: err.message });
      else res.destroy();
      resolve(undefined);
    });
    // Client aborted (tab closed, seek): stop pulling bytes.
    req.on('close', () => upstream.destroy());
    upstream.end();
  });
}

/** Registers the two endpoints the client-side extractor needs. */
export function registerReplayProxy(app, { log = console.log } = {}) {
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
      return res.json({ ok: true, matchId, url: found.replayUrl, source: found.source });
    } catch (err) {
      return res.status(500).json({ error: 'resolve_failed', message: err?.message || 'lookup failed' });
    }
  });

  // 2) Stream the replay bytes, adding the CORS headers the browser needs.
  app.get('/api/replay/proxy', async (req, res) => {
    const target = typeof req.query.url === 'string' ? req.query.url.trim() : '';
    if (!isReplayUrl(target)) {
      return res.status(400).json({ error: 'invalid_replay_url', message: 'Only official Valve / Perfect World hosts' });
    }
    await streamReplay(target, req, res);
  });
}
