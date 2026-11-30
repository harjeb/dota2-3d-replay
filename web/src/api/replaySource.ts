/**
 * Replay data sources.
 *
 * A replay can come from the server (already parsed and stored) or from IndexedDB (parsed
 * in this browser by the wasm extractor). Everything upstream — timeline, streaming cache,
 * interpolation — only needs `listReplays` / `fetchManifest` / `fetchChunk`, so the two live
 * behind one interface and the app picks per replay id.
 */
import { decodeReplayChunk, type WireReplayChunk } from '../engine/decodeReplayChunk';
import type { ReplayChunk, ReplayListItem, ReplayManifest } from '../engine/types';
import { fetchReplayManifest, fetchReplays } from './client';
import {
  getLocalChunk,
  getLocalReplay,
  isLocalReplayId,
  listLocalReplays,
  toReplayListItem,
} from './localStore';

export interface ReplaySource {
  listReplays(): Promise<ReplayListItem[]>;
  fetchManifest(replayId: string): Promise<ReplayManifest>;
  fetchChunk(replayId: string, index: number, schema: string, cacheBuster?: string): Promise<ReplayChunk | null>;
}

/** Chunks produced by the server, gzipped by the browser on the wire. */
export class HttpReplaySource implements ReplaySource {
  async listReplays(): Promise<ReplayListItem[]> {
    return await fetchReplays();
  }

  async fetchManifest(replayId: string): Promise<ReplayManifest> {
    return await fetchReplayManifest(replayId);
  }

  async fetchChunk(
    replayId: string,
    index: number,
    schema: string,
    cacheBuster?: string,
  ): Promise<ReplayChunk | null> {
    const suffix = cacheBuster ? `?v=${encodeURIComponent(cacheBuster)}` : '';
    const res = await fetch(`/api/replays/${encodeURIComponent(replayId)}/chunks/${index}${suffix}`);
    if (!res.ok) return null;
    return decodeReplayChunk((await res.json()) as WireReplayChunk, schema);
  }
}

/**
 * Chunks the wasm extractor wrote into IndexedDB: the same gzip payload the HTTP endpoint
 * would have returned, so only the transport differs.
 */
export class LocalReplaySource implements ReplaySource {
  async listReplays(): Promise<ReplayListItem[]> {
    const metas = await listLocalReplays();
    return metas.map(toReplayListItem);
  }

  async fetchManifest(replayId: string): Promise<ReplayManifest> {
    const meta = await getLocalReplay(replayId);
    if (!meta) throw new Error(`local replay ${replayId} is not in browser storage`);
    return meta.manifest;
  }

  async fetchChunk(replayId: string, index: number, schema: string): Promise<ReplayChunk | null> {
    const bytes = await getLocalChunk(replayId, index);
    if (!bytes) return null;
    const wire = JSON.parse(await gunzipToText(bytes)) as WireReplayChunk;
    return decodeReplayChunk(wire, schema);
  }
}

/** Routes by replay id: `local-*` reads from this browser, everything else from the server. */
export class CompositeReplaySource implements ReplaySource {
  private http = new HttpReplaySource();
  private local = new LocalReplaySource();

  private pick(replayId: string): ReplaySource {
    return isLocalReplayId(replayId) ? this.local : this.http;
  }

  /**
   * Both libraries merged, de-duplicated by id, with local replays first.
   *
   * The server list is best-effort: a purely static deployment has no `/api/replays`, and
   * locally parsed replays must still be reachable in that case.
   */
  async listReplays(): Promise<ReplayListItem[]> {
    const [local, remote] = await Promise.all([
      this.local.listReplays().catch(() => [] as ReplayListItem[]),
      this.http.listReplays().catch(() => [] as ReplayListItem[]),
    ]);
    const seen = new Set(local.map((item) => item.id));
    return [...local, ...remote.filter((item) => !seen.has(item.id))];
  }

  async fetchManifest(replayId: string): Promise<ReplayManifest> {
    return await this.pick(replayId).fetchManifest(replayId);
  }

  async fetchChunk(
    replayId: string,
    index: number,
    schema: string,
    cacheBuster?: string,
  ): Promise<ReplayChunk | null> {
    return await this.pick(replayId).fetchChunk(replayId, index, schema, cacheBuster);
  }
}

export function createReplaySource(): ReplaySource {
  return new CompositeReplaySource();
}

/** Inflates one gzip blob in the browser, matching the server's `Content-Encoding: gzip`. */
export async function gunzipToText(bytes: Uint8Array): Promise<string> {
  if (typeof DecompressionStream !== 'function') {
    throw new Error('DecompressionStream is unavailable; cannot read local chunks');
  }
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream('gzip'));
  return await new Response(stream).text();
}
