/**
 * IndexedDB storage for replays extracted in the browser.
 *
 * Chunks are stored exactly as the extractor emits them — the same gzip bytes the HTTP
 * endpoint would have served — so the decoding path is shared and a locally parsed replay
 * is byte-for-byte equivalent to a server parsed one. Once stored, re-watching costs no
 * network traffic at all.
 */
import type { ReplayListItem, ReplayManifest } from '../engine/types';

const DB_NAME = 'dota2-3d-replay';
const DB_VERSION = 1;
const META_STORE = 'replays';
const CHUNK_STORE = 'chunks';

/** Prefix that marks an id as living in the browser rather than on the server. */
export const LOCAL_ID_PREFIX = 'local-';

export interface LocalReplayMeta {
  id: string;
  matchId: number;
  mapName: string;
  duration: number;
  sampleHz: number;
  startTime: number;
  chunkCount: number;
  byteSize: number;
  createdAt: string;
  sourceFormat: string;
  demName: string;
  manifest: ReplayManifest;
}

export function isLocalReplayId(id: string): boolean {
  return id.startsWith(LOCAL_ID_PREFIX);
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('indexeddb request failed'));
  });
}

function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('indexeddb transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('indexeddb transaction aborted'));
  });
}

let dbPromise: Promise<IDBDatabase> | null = null;

export function openLocalDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is unavailable in this browser'));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(META_STORE)) {
        db.createObjectStore(META_STORE, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(CHUNK_STORE)) {
        // Compound key [replayId, index] keeps every replay's chunks in one contiguous range.
        db.createObjectStore(CHUNK_STORE, { keyPath: ['replayId', 'index'] });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('failed to open IndexedDB'));
  });
  return dbPromise;
}

export async function putLocalReplay(meta: LocalReplayMeta): Promise<void> {
  const db = await openLocalDb();
  const tx = db.transaction(META_STORE, 'readwrite');
  tx.objectStore(META_STORE).put(meta);
  await transactionDone(tx);
}

export async function getLocalReplay(id: string): Promise<LocalReplayMeta | null> {
  const db = await openLocalDb();
  const tx = db.transaction(META_STORE, 'readonly');
  const hit = await requestToPromise<LocalReplayMeta | undefined>(tx.objectStore(META_STORE).get(id));
  return hit ?? null;
}

export async function listLocalReplays(): Promise<LocalReplayMeta[]> {
  const db = await openLocalDb();
  const tx = db.transaction(META_STORE, 'readonly');
  const all = await requestToPromise<LocalReplayMeta[]>(tx.objectStore(META_STORE).getAll());
  return all.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function putLocalChunk(replayId: string, index: number, bytes: Uint8Array): Promise<void> {
  const db = await openLocalDb();
  const tx = db.transaction(CHUNK_STORE, 'readwrite');
  tx.objectStore(CHUNK_STORE).put({ replayId, index, bytes });
  await transactionDone(tx);
}

/** Writes several chunks in one transaction; the wasm worker hands them over in a batch. */
export async function putLocalChunks(
  replayId: string,
  chunks: Array<{ index: number; bytes: Uint8Array }>,
): Promise<void> {
  if (!chunks.length) return;
  const db = await openLocalDb();
  const tx = db.transaction(CHUNK_STORE, 'readwrite');
  const store = tx.objectStore(CHUNK_STORE);
  for (const chunk of chunks) {
    store.put({ replayId, index: chunk.index, bytes: chunk.bytes });
  }
  await transactionDone(tx);
}

export async function getLocalChunk(replayId: string, index: number): Promise<Uint8Array | null> {
  const db = await openLocalDb();
  const tx = db.transaction(CHUNK_STORE, 'readonly');
  const hit = await requestToPromise<{ bytes: Uint8Array } | undefined>(
    tx.objectStore(CHUNK_STORE).get([replayId, index]),
  );
  return hit?.bytes ?? null;
}

export async function deleteLocalReplay(id: string): Promise<void> {
  const db = await openLocalDb();
  const tx = db.transaction([META_STORE, CHUNK_STORE], 'readwrite');
  tx.objectStore(META_STORE).delete(id);
  // Chunks are keyed [replayId, index]; an unbounded range on the first key selects them all.
  const range = IDBKeyRange.bound([id, -Infinity], [id, Infinity]);
  tx.objectStore(CHUNK_STORE).delete(range);
  await transactionDone(tx);
}

export async function clearLocalReplays(): Promise<void> {
  const db = await openLocalDb();
  const tx = db.transaction([META_STORE, CHUNK_STORE], 'readwrite');
  tx.objectStore(META_STORE).clear();
  tx.objectStore(CHUNK_STORE).clear();
  await transactionDone(tx);
}

/** Maps stored metadata onto the list item shape the replay library renders. */
export function toReplayListItem(meta: LocalReplayMeta): ReplayListItem {
  return {
    id: meta.id,
    matchId: meta.matchId,
    mapName: meta.mapName,
    duration: meta.duration,
    sampleHz: meta.sampleHz,
    hasFull3D: true,
    hasVisionMask: Boolean(meta.manifest.hasVisionMask),
    gameWinner: meta.manifest.gameWinner,
    heroes: meta.manifest.heroes ?? [],
    chunks: meta.chunkCount,
    stats: meta.manifest.stats,
    hasOriginalDem: false,
  } as ReplayListItem;
}
