/**
 * Multi-edge racing replay downloader with SSRF protection & Range resume.
 * Modeled after dota2.ai's edgeDownload.js + download.js:
 *  - Resolves candidate public IPv4 edges across system DNS + China public resolvers (223.5.5.5, 119.29.29.29).
 *  - Strictly rejects private, loopback, link-local, CGNAT, multicast, or documentation IP ranges.
 *  - Pins the selected public IP directly into http(s).get lookup (no DNS rebinding, agent: false, no redirects).
 *  - Races 3 edges in parallel; first byte within 10s wins; 15s stall seamlessly resumes on spare edges via Range.
 *  - Requires two edges returning 404/410 before declaring replay_gone.
 */
import { lookup as systemLookup, promises as dnsPromises } from 'node:dns';
import { createWriteStream } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { isReplayUrl } from './discovery.js';

export const RACE = 3;
export const FIRST_BYTE_MS = 10_000;
export const STALL_MS = 15_000;
export const BAD_FOR_MS = 30 * 60_000;
export const MAX_DOWNLOAD_BYTES = 256 * 1024 * 1024;
export const ALT_RESOLVERS = ['223.5.5.5', '119.29.29.29'];

export const badEdges = new Map();

const fail = (code, extra = {}) => Object.assign(new Error(code), { code, ...extra });

/**
 * Classifies an IPv4 or IPv6 address to block non-public / SSRF-dangerous addresses.
 */
export function classifyReplayAddress(address) {
  const family = isIP(address);
  if (family === 4) {
    const [a, b, c] = address.split('.').map(Number);
    if (a === 0) return 'unspecified';
    if (a === 127) return 'loopback';
    if (a === 169 && b === 254) return 'link_local';
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return 'private';
    if (a === 100 && b >= 64 && b <= 127) return 'shared';
    if (a === 198 && (b === 18 || b === 19)) return 'benchmark';
    if ((a === 192 && b === 0 && c === 2) || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113)) {
      return 'documentation';
    }
    if ((a === 192 && b === 0) || (a === 192 && b === 88 && c === 99)) return 'other';
    if (a >= 224) return 'multicast';
    return 'public_v4';
  }
  if (family !== 6) return 'other';
  return 'v6_not_allowed_for_edge';
}

export function isPublicReplayV4(address) {
  return isIP(address) === 4 && classifyReplayAddress(address) === 'public_v4';
}

/**
 * Discovers deduplicated public IPv4 candidate edges for a replay host,
 * ordering system DNS first and recently-failed edges last.
 */
export async function candidateEdges(host, opts = {}) {
  const now = opts.now ?? Date.now;
  const resolveSystem =
    opts.resolveSystem ??
    ((h) =>
      new Promise((res) =>
        systemLookup(h, { all: true, family: 4 }, (err, addrs = []) => res(err ? [] : addrs.map((x) => x.address))),
      ));
  const resolveWith =
    opts.resolveWith ??
    (async (server, h) => {
      const r = new dnsPromises.Resolver({ timeout: 3000, tries: 1 });
      r.setServers([server]);
      try {
        return await r.resolve4(h);
      } catch {
        return [];
      }
    });

  const lists = await Promise.all([
    resolveSystem(host).then((ips) => ips.map((ip) => ({ ip, from: 'system' }))),
    ...(opts.alternates ?? ALT_RESOLVERS).map((s) =>
      resolveWith(s, host)
        .then((ips) => ips.map((ip) => ({ ip, from: s })))
        .catch(() => []),
    ),
  ]);

  const seen = new Set();
  const out = [];
  for (const edge of lists.flat()) {
    if (isPublicReplayV4(edge.ip) && !seen.has(edge.ip)) {
      seen.add(edge.ip);
      out.push(edge);
    }
  }

  const t = now();
  for (const [ip, until] of badEdges) {
    if (until <= t) badEdges.delete(ip);
  }
  return [...out.filter((e) => !badEdges.has(e.ip)), ...out.filter((e) => badEdges.has(e.ip))];
}

/**
 * Performs a single no-redirect, IP-pinned HTTP(S) GET request to one CDN edge.
 */
export function requestEdge(url, ip, { signal, from = 0 } = {}) {
  if (!isPublicReplayV4(ip)) return Promise.reject(fail('not_public'));
  const lib = url.toLowerCase().startsWith('https:') ? https : http;
  return new Promise((resolve, reject) => {
    const req = lib.get(
      url,
      {
        signal,
        lookup: (_host, options, cb) =>
          options?.all ? cb(null, [{ address: ip, family: 4 }]) : cb(null, ip, 4),
        agent: false,
        headers: from > 0 ? { Range: `bytes=${from}-` } : {},
      },
      (res) => resolve(res),
    );
    req.on('error', reject);
  });
}

/**
 * Downloads `url` into `dest` using concurrent edge racing and automatic Range resume.
 * Preserves the downloaded file on disk; reports live progress via `opts.onProgress`.
 */
export async function downloadReplay(url, dest, opts = {}) {
  if (!isReplayUrl(url)) throw fail('invalid_replay_url');
  const now = opts.now ?? Date.now;
  const request = opts.request ?? requestEdge;
  const log = opts.log ?? (() => {});
  const onProgress = opts.onProgress ?? (() => {});
  const maxBytes = opts.maxBytes ?? MAX_DOWNLOAD_BYTES;
  const firstByteMs = opts.firstByteMs ?? FIRST_BYTE_MS;
  const stallMs = opts.stallMs ?? STALL_MS;
  const race = opts.race ?? RACE;

  const host = new URL(url).hostname;
  const queue = await (opts.edges ?? candidateEdges)(host);
  if (!queue.length) throw fail('download_failed', { why: 'no_public_edge' });

  let bytes = 0;
  let totalBytes = null;
  let gone = 0;
  const tried = [];
  let fileError = null;

  const open = () => {
    const f = createWriteStream(dest);
    f.on('error', (err) => {
      fileError = fileError ?? err;
    });
    return f;
  };
  let file = open();
  const close = () =>
    new Promise((resolve) => {
      if (file.destroyed || file.closed) {
        resolve();
        return;
      }
      file.end(() => resolve());
      file.once('error', () => resolve());
    });

  const note = (edge, outcome, started, got) => {
    tried.push({ ip: edge.ip, from: edge.from, outcome, bytes: got });
    if (outcome !== 'ok' && outcome !== 'http_404' && outcome !== 'http_410') {
      badEdges.set(edge.ip, now() + BAD_FOR_MS);
    }
    log(
      JSON.stringify({
        event: 'replay_edge',
        host,
        ip: edge.ip,
        from: edge.from,
        outcome,
        seconds: Math.round((now() - started) / 100) / 10,
        bytes: got,
      }),
    );
  };

  const write = (chunk) =>
    new Promise((resolve, reject) => {
      if (fileError) {
        reject(fileError);
        return;
      }
      file.write(chunk, (err) => (err || fileError ? reject(err ?? fileError) : resolve()));
    });

  try {
    while (queue.length) {
      if (opts.signal?.aborted) throw fail('timeout');
      const batch = queue.splice(0, race);
      const controllers = batch.map(() => new AbortController());
      const started = now();
      const offset = bytes;
      const settled = batch.map(() => false);
      const failedHere = batch.map(() => false);

      const winner = await new Promise((resolve) => {
        let left = batch.length;
        let done = false;

        const lose = (i, outcome, got = 0) => {
          if (settled[i]) return;
          settled[i] = true;
          if (outcome) {
            failedHere[i] = true;
            note(batch[i], outcome, started, got);
          }
          left -= 1;
          if (left === 0 && !done) {
            done = true;
            resolve(null);
          }
        };

        batch.forEach((edge, i) => {
          const sig = opts.signal ? AbortSignal.any([opts.signal, controllers[i].signal]) : controllers[i].signal;
          const timer = setTimeout(() => {
            if (!done) {
              controllers[i].abort();
              lose(i, 'first_byte_timeout');
            }
          }, firstByteMs);

          request(url, edge.ip, { signal: sig, from: offset }).then(
            (res) => {
              const code = res.statusCode;
              if (code === 404 || code === 410) {
                clearTimeout(timer);
                res.resume();
                if (!settled[i]) gone += 1;
                lose(i, `http_${code}`);
                return;
              }
              if (code !== 200 && code !== 206) {
                clearTimeout(timer);
                res.resume();
                lose(i, `http_${code}`);
                return;
              }
              let ended = false;
              res.once('end', () => {
                ended = true;
              });
              res.once('data', (first) => {
                res.pause();
                clearTimeout(timer);
                if (done || settled[i]) {
                  res.destroy();
                  return;
                }
                done = true;
                settled[i] = true;
                batch.forEach((_, j) => {
                  if (j !== i) controllers[j].abort();
                });

                const contentLen = Number(res.headers?.['content-length']);
                if (code === 200 && Number.isFinite(contentLen) && contentLen > 0) {
                  totalBytes = contentLen;
                } else if (code === 206) {
                  const cr = String(res.headers?.['content-range'] ?? '');
                  const m = cr.match(/\/(\d+)$/);
                  if (m) totalBytes = Number(m[1]);
                }

                resolve({
                  i,
                  edge,
                  res,
                  first,
                  ctl: controllers[i],
                  restart: offset > 0 && code === 200,
                  ended: () => ended || res.readableEnded === true,
                });
              });
              res.once('close', () => {
                if (!settled[i] && !done) {
                  clearTimeout(timer);
                  lose(i, 'empty');
                }
              });
              res.once('error', () => {
                clearTimeout(timer);
                if (!done) lose(i, 'connect_error');
              });
            },
            () => {
              clearTimeout(timer);
              if (!done) {
                lose(i, controllers[i].signal.aborted && !opts.signal?.aborted ? 'first_byte_timeout' : 'connect_error');
              } else {
                lose(i);
              }
            },
          );
        });
      });

      if (opts.signal?.aborted) throw fail('timeout');
      if (!winner) {
        if (gone >= 2) throw fail('replay_gone');
        continue;
      }

      const spare = batch.filter((_, j) => j !== winner.i && !failedHere[j]);
      if (winner.restart) {
        await close();
        fileError = null;
        file = open();
        bytes = 0;
        note(winner.edge, 'range_ignored', started, 0);
      }

      const got0 = bytes;
      let lastReport = 0;
      const outcome = await new Promise((resolve) => {
        let stallTimer = null;
        let over = false;
        const finish = (how) => {
          if (over) return;
          over = true;
          clearTimeout(stallTimer);
          resolve(how);
        };
        const arm = () => {
          clearTimeout(stallTimer);
          stallTimer = setTimeout(() => {
            winner.ctl.abort();
            finish('stall');
          }, stallMs);
        };
        const take = async (chunk) => {
          winner.res.pause();
          arm();
          bytes += chunk.length;
          if (maxBytes && bytes > maxBytes) {
            winner.ctl.abort();
            finish('too_large');
            return;
          }
          try {
            await write(chunk);
          } catch {
            winner.ctl.abort();
            finish('write_error');
            return;
          }
          const tNow = now();
          if (tNow - lastReport >= 200) {
            lastReport = tNow;
            const elapsedSec = Math.max(0.1, (tNow - started) / 1000);
            onProgress({
              bytes,
              totalBytes,
              edgeIp: winner.edge.ip,
              resolver: winner.edge.from,
              speedBps: Math.round((bytes - got0) / elapsedSec),
            });
          }
          if (winner.ended()) {
            finish('ok');
            return;
          }
          winner.res.resume();
        };
        arm();
        winner.res.on('data', take);
        winner.res.once('end', () => finish('ok'));
        winner.res.once('error', () => finish(opts.signal?.aborted ? 'aborted' : 'stall'));
        take(winner.first);
      });

      note(winner.edge, outcome === 'aborted' ? 'stall' : outcome, started, bytes - got0);
      if (outcome === 'ok') {
        await close();
        if (fileError) throw fail('download_failed', { why: 'write_error' });
        onProgress({ bytes, totalBytes: totalBytes ?? bytes, edgeIp: winner.edge.ip, resolver: winner.edge.from, done: true });
        return { bytes, totalBytes: totalBytes ?? bytes, edges: tried, host };
      }
      if (outcome === 'too_large') throw fail('too_large');
      if (outcome === 'write_error') throw fail('download_failed', { why: 'write_error' });
      if (opts.signal?.aborted) throw fail('timeout');

      queue.unshift(...spare);
    }
    throw fail(gone >= 2 ? 'replay_gone' : 'download_failed', { why: 'every_edge_failed' });
  } finally {
    await close();
  }
}
