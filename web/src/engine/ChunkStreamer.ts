import type { ReplaySource } from '../api/replaySource';
import type { ReplayChunk, ReplayManifest } from './types';

/**
 * Streaming chunk cache with LRU eviction and adjacent chunk lookahead prefetching.
 * Enables scrubbing smoothly across a 60-minute full 3D replay without loading everything up front.
 *
 * Chunks arrive through a `ReplaySource`, so a replay parsed in this browser (IndexedDB) and
 * one parsed on the server (HTTP) behave identically here.
 */
export class ChunkStreamer {
  private replayId: string;
  private manifest: ReplayManifest;
  private source: ReplaySource;
  private cache = new Map<number, ReplayChunk>();
  private inflight = new Map<number, Promise<ReplayChunk | null>>();
  private maxCached: number;
  private onChunkLoaded?: () => void;

  constructor(
    replayId: string,
    manifest: ReplayManifest,
    source: ReplaySource,
    maxCached = 14,
    onChunkLoaded?: () => void,
  ) {
    this.replayId = replayId;
    this.manifest = manifest;
    this.source = source;
    this.maxCached = maxCached;
    this.onChunkLoaded = onChunkLoaded;
  }

  /** Finds the manifest chunk index covering match time `t`. */
  chunkIndexForTime(t: number): number {
    const chunks = this.manifest.chunks;
    if (!chunks.length) return -1;
    let lo = 0;
    let hi = chunks.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const c = chunks[mid];
      if (t < c.from) {
        hi = mid - 1;
      } else if (t > c.to) {
        lo = mid + 1;
      } else {
        return c.index;
      }
    }
    const clamped = Math.max(0, Math.min(chunks.length - 1, hi));
    return chunks[clamped].index;
  }

  getCached(index: number): ReplayChunk | null {
    const hit = this.cache.get(index);
    if (!hit) return null;
    // Refresh LRU order
    this.cache.delete(index);
    this.cache.set(index, hit);
    return hit;
  }

  async ensureChunk(index: number): Promise<ReplayChunk | null> {
    if (index < 0) return null;
    const hit = this.getCached(index);
    if (hit) return hit;

    const existing = this.inflight.get(index);
    if (existing) return existing;

    const cacheBuster = this.manifest.stats?.extractedAt
      ? String(this.manifest.stats.extractedAt)
      : undefined;
    const p = this.source
      .fetchChunk(this.replayId, index, this.manifest.schema, cacheBuster)
      .then((data) => {
        if (!data) return null;
        this.putCache(index, data);
        this.onChunkLoaded?.();
        return data;
      })
      .catch(() => null)
      .finally(() => {
        this.inflight.delete(index);
      });

    this.inflight.set(index, p);
    return p;
  }

  private putCache(index: number, chunk: ReplayChunk) {
    if (this.cache.has(index)) {
      this.cache.delete(index);
    }
    this.cache.set(index, chunk);
    while (this.cache.size > this.maxCached) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
      else break;
    }
  }

  /**
   * Returns synchronously available chunks around time `t` and triggers background
   * fetches for current + lookahead + previous chunks.
   */
  sampleWindow(t: number): {
    current: ReplayChunk | null;
    prev: ReplayChunk | null;
    next: ReplayChunk | null;
    loading: boolean;
  } {
    const idx = this.chunkIndexForTime(t);
    if (idx < 0) return { current: null, prev: null, next: null, loading: false };

    const chunks = this.manifest.chunks;
    const pos = chunks.findIndex((c) => c.index === idx);
    const prevIdx = pos > 0 ? chunks[pos - 1].index : -1;
    const nextIdx = pos >= 0 && pos + 1 < chunks.length ? chunks[pos + 1].index : -1;
    const next2Idx = pos >= 0 && pos + 2 < chunks.length ? chunks[pos + 2].index : -1;

    const current = this.getCached(idx);
    const prev = prevIdx >= 0 ? this.getCached(prevIdx) : null;
    const next = nextIdx >= 0 ? this.getCached(nextIdx) : null;

    if (!current) void this.ensureChunk(idx);
    if (nextIdx >= 0 && !next) void this.ensureChunk(nextIdx);
    if (next2Idx >= 0 && !this.cache.has(next2Idx)) void this.ensureChunk(next2Idx);
    if (prevIdx >= 0 && !prev) void this.ensureChunk(prevIdx);

    return { current, prev, next, loading: !current };
  }

  /** Collects all loaded tree-cut events up to time `t` from cached chunks. */
  getLoadedChunks(): ReplayChunk[] {
    return [...this.cache.values()];
  }

  clear() {
    this.cache.clear();
    this.inflight.clear();
  }
}
