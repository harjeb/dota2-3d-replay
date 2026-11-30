/**
 * Bounded on-disk cache for official replay downloads.
 *
 * Without it, ten people opening the same match makes the server pull the same 30-100 MB from
 * Valve ten times. Entries are keyed by the replay URL, served straight from disk on a hit,
 * and evicted least-recently-used once the total exceeds `maxBytes`.
 *
 * Reads touch the file's mtime so recency reflects use, not just the initial download.
 * In-progress downloads live in `<key>.part` and are never eviction candidates.
 */
import { createWriteStream } from 'node:fs';
import { mkdir, readdir, rename, rm, stat, utimes } from 'node:fs/promises';
import { join } from 'node:path';

export const DEFAULT_CACHE_BYTES = 2 * 1024 ** 3; // 2 GiB

export function createReplayCache({ dir, maxBytes = DEFAULT_CACHE_BYTES, log = console.log }) {
  /** Keys currently being downloaded; a second request for one passes through uncached. */
  const inflight = new Set();

  async function ensureDir() {
    await mkdir(dir, { recursive: true });
  }

  function pathFor(key) {
    return join(dir, key);
  }

  function partFor(key) {
    return join(dir, `${key}.part`);
  }

  /** Returns `{ path, size }` when the whole replay is already on disk. */
  async function lookup(key) {
    if (inflight.has(key)) return null;
    try {
      const info = await stat(pathFor(key));
      if (!info.isFile() || info.size === 0) return null;
      return { path: pathFor(key), size: info.size };
    } catch {
      return null;
    }
  }

  /** Marks an entry as recently used. */
  async function touch(key) {
    const now = new Date();
    try {
      await utimes(pathFor(key), now, now);
    } catch {
      // the entry may have been evicted between lookup and touch
    }
  }

  function isWriting(key) {
    return inflight.has(key);
  }

  function beginWrite(key) {
    inflight.add(key);
  }

  function openWriteStream(key) {
    return createWriteStream(partFor(key));
  }

  /** Promotes a finished download into the cache, then trims the cache to its budget. */
  async function commit(key) {
    try {
      await rename(partFor(key), pathFor(key));
    } finally {
      inflight.delete(key);
    }
    return await evict();
  }

  async function abort(key) {
    inflight.delete(key);
    await rm(partFor(key), { force: true });
  }

  /** Drops least-recently-used entries until the cache fits in `maxBytes`. */
  async function evict() {
    await ensureDir();
    const names = await readdir(dir);
    const entries = [];
    let total = 0;
    for (const name of names) {
      if (name.endsWith('.part')) continue; // never evict a download in progress
      const info = await stat(join(dir, name)).catch(() => null);
      if (!info?.isFile()) continue;
      entries.push({ name, size: info.size, mtime: info.mtimeMs });
      total += info.size;
    }
    if (total <= maxBytes) return { evicted: 0, bytes: total };

    entries.sort((a, b) => a.mtime - b.mtime); // oldest touch first
    let evicted = 0;
    for (const entry of entries) {
      if (total <= maxBytes) break;
      await rm(join(dir, entry.name), { force: true });
      total -= entry.size;
      evicted++;
    }
    if (evicted > 0) {
      log(`replay cache: evicted ${evicted} file(s), now holding ${(total / 1048576).toFixed(1)} MB`);
    }
    return { evicted, bytes: total };
  }

  async function stats() {
    await ensureDir();
    const names = await readdir(dir);
    let bytes = 0;
    let files = 0;
    for (const name of names) {
      if (name.endsWith('.part')) continue;
      const info = await stat(join(dir, name)).catch(() => null);
      if (!info?.isFile()) continue;
      files++;
      bytes += info.size;
    }
    return { files, bytes, maxBytes, inflight: inflight.size };
  }

  return {
    dir,
    maxBytes,
    ensureDir,
    lookup,
    touch,
    isWriting,
    beginWrite,
    openWriteStream,
    commit,
    abort,
    evict,
    stats,
    pathFor,
  };
}
