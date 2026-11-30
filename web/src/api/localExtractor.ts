/**
 * Drives the WebAssembly extractor from the main thread and persists the result locally.
 *
 * Flow: read the user's `.dem` → hand it to the worker → receive manifest + gzip chunks →
 * write everything to IndexedDB → hand back metadata the replay library can list. After this
 * the replay behaves exactly like a server-parsed one, except no bytes ever leave the machine.
 */
import type { ReplayManifest } from '../engine/types';
// `?worker` is Vite's explicit worker entry syntax. A bare `new Worker(new URL(...))` is not
// recognised as a worker entry by the rolldown-based build and silently drops the module.
import ExtractWorker from '../workers/extract.worker?worker';
import {
  LOCAL_ID_PREFIX,
  putLocalChunks,
  putLocalReplay,
  type LocalReplayMeta,
} from './localStore';

export type LocalExtractStage = 'reading' | 'extracting' | 'storing' | 'done';

export interface LocalExtractProgress {
  stage: LocalExtractStage;
  /** Match clock reached so far, seconds. Only meaningful while `stage === 'extracting'`. */
  gameSeconds: number;
  /** 0..1, or null while the total duration is still unknown. */
  ratio: number | null;
  message: string;
}

export interface LocalExtractOptions {
  hz?: number;
  chunkSec?: number;
  matchId?: number;
  demName?: string;
  /** Expected match length in seconds, used to turn progress into a ratio. */
  expectedDuration?: number;
  onProgress?: (progress: LocalExtractProgress) => void;
}

interface WireFile {
  name: string;
  bytes: Uint8Array;
}

interface PendingJob {
  resolve: (value: LocalReplayMeta) => void;
  reject: (reason: Error) => void;
  options: LocalExtractOptions;
  demName: string;
}

const CHUNK_NAME = /^chunks\/chunk_(\d+)\.json\.gz$/;

export function isLocalExtractionSupported(): boolean {
  return (
    typeof Worker !== 'undefined' &&
    typeof WebAssembly === 'object' &&
    typeof indexedDB !== 'undefined' &&
    typeof DecompressionStream === 'function'
  );
}

export class LocalExtractor {
  private worker: Worker | null = null;
  private nextId = 1;
  private jobs = new Map<number, PendingJob>();

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const worker = new ExtractWorker();
    worker.onmessage = (event: MessageEvent) => this.handleMessage(event);
    worker.onerror = (event) => {
      const message = event.message || 'extractor worker crashed';
      for (const job of this.jobs.values()) job.reject(new Error(message));
      this.jobs.clear();
    };
    this.worker = worker;
    return worker;
  }

  /**
   * Starts downloading and compiling the wasm module before the user asks for an extraction,
   * so the progress bar does not lie about where the time is going.
   */
  prewarm(): void {
    if (!isLocalExtractionSupported()) return;
    this.ensureWorker();
  }

  async extract(source: File | Blob | Uint8Array, options: LocalExtractOptions = {}): Promise<LocalReplayMeta> {
    if (!isLocalExtractionSupported()) {
      throw new Error('this browser cannot run the local extractor (needs Worker, WebAssembly, IndexedDB and DecompressionStream)');
    }
    const worker = this.ensureWorker();

    options.onProgress?.({ stage: 'reading', gameSeconds: 0, ratio: 0, message: 'Reading replay file...' });
    const bytes = source instanceof Uint8Array ? source : new Uint8Array(await source.arrayBuffer());
    if (bytes.byteLength === 0) throw new Error('replay file is empty');

    const demName = options.demName ?? (source instanceof File ? source.name : 'replay.dem');
    const id = this.nextId++;

    return await new Promise<LocalReplayMeta>((resolve, reject) => {
      this.jobs.set(id, { resolve, reject, options, demName });
      // Move the bytes rather than copy them; a replay can be 100 MB.
      worker.postMessage(
        {
          type: 'extract',
          id,
          bytes: bytes.buffer as ArrayBuffer,
          hz: options.hz ?? 15,
          chunkSec: options.chunkSec ?? 30,
          matchId: options.matchId ?? matchIdFromName(demName),
          demName,
        },
        [bytes.buffer as ArrayBuffer],
      );
    });
  }

  private handleMessage(event: MessageEvent): void {
    const data = event.data;
    if (!data || typeof data !== 'object') return;

    if (data.type === 'progress') {
      const job = this.jobs.get(data.id as number);
      if (!job) return;
      const expected = job.options.expectedDuration ?? 0;
      job.options.onProgress?.({
        stage: 'extracting',
        gameSeconds: data.gameSeconds as number,
        ratio: expected > 0 ? Math.min(0.99, (data.gameSeconds as number) / expected) : null,
        message: `Extracting 3D data... ${formatClock(data.gameSeconds as number)}`,
      });
      return;
    }

    if (data.type !== 'done' && data.type !== 'error') return;

    const id = data.id as number;
    const job = this.jobs.get(id);
    if (!job) return;
    this.jobs.delete(id);

    if (data.type === 'error') {
      job.reject(new Error(data.message || 'extraction failed'));
      return;
    }

    void this.persist(job, data).then(job.resolve, job.reject);
  }

  private async persist(job: PendingJob, data: { manifestJson: string; files: WireFile[] }): Promise<LocalReplayMeta> {
    job.options.onProgress?.({ stage: 'storing', gameSeconds: 0, ratio: 0.99, message: 'Saving to browser storage...' });

    const manifest = JSON.parse(data.manifestJson) as ReplayManifest;
    const chunks: Array<{ index: number; bytes: Uint8Array }> = [];
    let byteSize = 0;

    for (const file of data.files) {
      if (file.name === 'manifest.json') continue;
      const match = CHUNK_NAME.exec(file.name);
      if (!match) continue;
      chunks.push({ index: Number(match[1]), bytes: file.bytes });
      byteSize += file.bytes.byteLength;
    }
    chunks.sort((a, b) => a.index - b.index);

    const matchId = Number(manifest.matchId) || job.options.matchId || 0;
    const id = `${LOCAL_ID_PREFIX}${matchId || Date.now().toString(36)}`;
    const meta: LocalReplayMeta = {
      id,
      matchId,
      mapName: manifest.mapName ?? 'unknown',
      duration: manifest.duration ?? 0,
      sampleHz: manifest.sampleHz ?? (job.options.hz ?? 15),
      startTime: manifest.startTime ?? 0,
      chunkCount: chunks.length,
      byteSize,
      createdAt: new Date().toISOString(),
      sourceFormat: manifest.stats?.sourceFormat ?? 'unknown',
      demName: job.demName,
      manifest,
    };

    // Metadata first, then chunks: a partially stored replay is still listable and the
    // chunk reader tolerates gaps.
    await putLocalReplay(meta);
    await putLocalChunks(id, chunks);

    job.options.onProgress?.({
      stage: 'done',
      gameSeconds: meta.duration,
      ratio: 1,
      message: `Ready: ${chunks.length} chunks (${(byteSize / 1048576).toFixed(1)} MB)`,
    });
    return meta;
  }

  dispose(): void {
    this.worker?.terminate();
    this.worker = null;
    this.jobs.clear();
  }
}

/** Picks a match id out of `9103756331_53267123.dem.bz2` style filenames. */
function matchIdFromName(name: string): number {
  const match = name.match(/(\d{7,12})/);
  return match ? Number(match[1]) : 0;
}

function formatClock(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}
