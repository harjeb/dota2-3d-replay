/**
 * Replay download & 3D extraction pipeline.
 * Unlike dota2.ai's ephemeral worker, this pipeline NEVER deletes the downloaded replay
 * or its full 3D spatial data: every replay is preserved under `data/replays/<id>/`.
 */
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createWriteStream, existsSync } from 'node:fs';
import { mkdir, readdir, readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { discoverReplay } from './downloader/discovery.js';
import { inspectReplayFile } from './downloader/decompress.js';
import { downloadReplay } from './downloader/edgeDownload.js';

// One FIFO extraction slot per server process, shared by upload and download.
// Leave headroom under the 1.5 GiB target for Node, native memory and Go runtime
// overhead outside its soft heap budget.
const EXTRACTOR_MEMORY_LIMIT = '1GiB';
let extractionTail = null;

async function withExtractionSlot(run, onQueued) {
  const previous = extractionTail;
  let release;
  const turn = new Promise((resolve) => { release = resolve; });
  extractionTail = turn;
  try {
    if (previous) {
      try {
        onQueued?.();
      } finally {
        await previous;
      }
    }
    return await run();
  } finally {
    if (extractionTail === turn) extractionTail = null;
    release();
  }
}

export function createReplayPipeline({ dataDir, extractorBin, log = console.log }) {
  const replaysDir = resolve(dataDir, 'replays');
  const jobs = new Map();
  const bus = new EventEmitter();

  const updateJob = (jobId, patch) => {
    const prev = jobs.get(jobId);
    if (!prev) return null;
    const next = { ...prev, ...patch, updatedAt: Date.now() };
    jobs.set(jobId, next);
    bus.emit(`job:${jobId}`, next);
    return next;
  };

  /** Runs the compiled Go `dota3d-extract` binary to produce manifest.json + chunked 3D frames. */
  async function runExtractor3D({ inputPath, outDir, matchId, hz = 15, chunkSec = 30, demName, onQueued, onStart }) {
    if (!existsSync(extractorBin)) {
      throw Object.assign(new Error(`Extractor binary not found at ${extractorBin}. Run npm run build:extractor.`), {
        code: 'extractor_missing',
      });
    }
    const args = ['--hz', String(hz), '--chunk-sec', String(chunkSec)];
    if (matchId && Number.isSafeInteger(Number(matchId)) && Number(matchId) > 0) {
      args.push('--match-id', String(matchId));
    }
    if (demName) {
      args.push('--dem-name', demName);
    }
    args.push(inputPath, outDir);

    return withExtractionSlot(() => {
      onStart?.();
      return new Promise((resolvePromise, rejectPromise) => {
        const child = spawn(extractorBin, args, {
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, GOMEMLIMIT: EXTRACTOR_MEMORY_LIMIT },
        });
        let stdout = '';
        let stderr = '';
        let spawnError;
        child.stdout.setEncoding('utf8').on('data', (d) => { stdout = (stdout + d).slice(-65536); });
        child.stderr.setEncoding('utf8').on('data', (d) => { stderr = (stderr + d).slice(-65536); });
        child.on('error', (err) => { spawnError = err; });
        // Release the slot only after the child is gone, including spawn failures.
        child.on('close', (code, signal) => {
          if (spawnError || code !== 0) {
            const message = stderr.trim() || `dota3d-extract exited with ${signal || `code ${code}`}`;
            rejectPromise(Object.assign(spawnError || new Error(message), { code: 'extract_failed' }));
            return;
          }
          const lines = stdout.trim().split('\n');
          try {
            resolvePromise(JSON.parse(lines[lines.length - 1]));
          } catch {
            resolvePromise({ ok: true, raw: stdout.trim() });
          }
        });
      });
    }, onQueued).catch((err) => {
      // On Windows spawn can throw synchronously before emitting events.
      if (err?.code === 'extract_failed') throw err;
      throw Object.assign(new Error(err?.message || 'Could not run replay extractor', { cause: err }), {
        code: 'extract_failed',
      });
    });
  }

  /**
   * Downloads an official Valve/Perfect World replay by Match ID, keeps the original file permanently,
   * and extracts complete 3D spatial chunks (x, y, z, yaw, creeps, buildings, wards, projectiles, pings, vision).
   */
  function startDownloadJob({ matchId, replayUrl, hz = 15, chunkSec = 30 }) {
    const id = String(matchId).trim();
    const jobId = `dl-${id}-${Date.now().toString(36)}`;
    const job = {
      jobId,
      replayId: id,
      matchId: Number(id) || 0,
      kind: 'download',
      status: 'running',
      stage: 'locating',
      message: 'Looking up replay URL (OpenDota / Steam GC)...',
      bytes: 0,
      totalBytes: null,
      edgeIp: null,
      speedBps: 0,
      startedAt: Date.now(),
      updatedAt: Date.now(),
      error: null,
      summary: null,
    };
    jobs.set(jobId, job);

    (async () => {
      try {
        const disc = await discoverReplay(id, {
          directReplayUrl: replayUrl || undefined,
          log,
        });
        if (!disc.ok) {
          updateJob(jobId, {
            status: 'failed',
            stage: 'locating',
            error: disc.reason,
            message: disc.detail || disc.reason,
          });
          return;
        }

        const outDir = join(replaysDir, id);
        await mkdir(outDir, { recursive: true });

        // Preserve original filename extension (.dem.bz2 / .dem) without ever deleting it
        const urlPath = new URL(disc.replayUrl).pathname;
        const rawFileName = urlPath.split('/').pop() || `${id}.dem.bz2`;
        const rawFilePath = join(outDir, rawFileName);

        updateJob(jobId, {
          stage: 'downloading',
          replayUrl: disc.replayUrl,
          source: disc.source,
          message: `Downloading from ${new URL(disc.replayUrl).hostname} (multi-edge race)...`,
        });

        const dl = await downloadReplay(disc.replayUrl, rawFilePath, {
          log,
          onProgress: (p) => {
            updateJob(jobId, {
              bytes: p.bytes,
              totalBytes: p.totalBytes ?? null,
              edgeIp: p.edgeIp ?? null,
              speedBps: p.speedBps ?? 0,
              message: p.totalBytes
                ? `Downloading ${(p.bytes / 1048576).toFixed(1)} / ${(p.totalBytes / 1048576).toFixed(1)} MB (${p.edgeIp})`
                : `Downloading ${(p.bytes / 1048576).toFixed(1)} MB (${p.edgeIp})`,
            });
          },
        });

        const inspected = await inspectReplayFile(rawFilePath);
        if (!inspected.format) {
          throw Object.assign(new Error('Downloaded file is not a valid Dota 2 replay (.dem / zstd / bz2)'), {
            code: 'invalid_format',
          });
        }

        updateJob(jobId, { bytes: dl.bytes, totalBytes: dl.bytes, sourceFormat: inspected.format });

        const summary = await runExtractor3D({
          inputPath: rawFilePath,
          outDir,
          matchId: Number(id),
          hz,
          chunkSec,
          demName: rawFileName,
          onQueued: () => updateJob(jobId, { stage: 'queued', message: 'Waiting for the extraction slot...' }),
          onStart: () => updateJob(jobId, {
            stage: 'extracting',
            message: `Extracting full 3D spatial data at ${hz} Hz (preserving ${rawFileName})...`,
          }),
        });

        updateJob(jobId, {
          status: 'done',
          stage: 'ready',
          summary,
          message: `Ready! Extracted ${summary.frames ?? 0} frames across ${summary.chunks ?? 0} chunks.`,
        });
      } catch (err) {
        updateJob(jobId, {
          status: 'failed',
          error: err?.code || 'pipeline_error',
          message: err?.message || 'Replay download/extraction failed',
        });
      }
    })();

    return job;
  }

  /**
   * Saves an uploaded local `.dem` / `.dem.bz2` / `.dem.zst` stream permanently and extracts full 3D spatial chunks.
   */
  async function startUploadJob({ reqStream, filename, matchIdHint, hz = 15, chunkSec = 30 }) {
    const cleanName = (filename || 'uploaded.dem').replace(/[^A-Za-z0-9._-]/g, '_');
    const inferredMatch = matchIdHint || cleanName.match(/(\d{7,12})/)?.[1] || `local-${Date.now().toString(36)}`;
    const replayId = String(inferredMatch);
    const jobId = `up-${replayId}-${Date.now().toString(36)}`;
    const outDir = join(replaysDir, replayId);
    await mkdir(outDir, { recursive: true });
    const rawFilePath = join(outDir, cleanName);

    const job = {
      jobId,
      replayId,
      matchId: /^\d+$/.test(replayId) ? Number(replayId) : 0,
      kind: 'upload',
      status: 'running',
      stage: 'uploading',
      message: `Saving ${cleanName} permanently...`,
      bytes: 0,
      totalBytes: Number(reqStream.headers?.['content-length']) || null,
      startedAt: Date.now(),
      updatedAt: Date.now(),
      error: null,
      summary: null,
    };
    jobs.set(jobId, job);

    // Stream upload directly to disk
    await new Promise((resolvePromise, rejectPromise) => {
      const ws = createWriteStream(rawFilePath);
      let written = 0;
      reqStream.on('data', (chunk) => {
        written += chunk.length;
        updateJob(jobId, { bytes: written });
      });
      reqStream.on('error', rejectPromise);
      ws.on('error', rejectPromise);
      ws.on('finish', resolvePromise);
      reqStream.pipe(ws);
    });

    // Run extraction asynchronously so client receives jobId immediately
    (async () => {
      try {
        const inspected = await inspectReplayFile(rawFilePath);
        if (!inspected.format) {
          throw Object.assign(
            new Error('Uploaded file is not a valid Dota 2 replay (expected PBDEMS2 .dem, zstd, or bzip2 header)'),
            { code: 'invalid_format' },
          );
        }
        updateJob(jobId, { sourceFormat: inspected.format });
        const summary = await runExtractor3D({
          inputPath: rawFilePath,
          outDir,
          matchId: /^\d+$/.test(replayId) ? Number(replayId) : 0,
          hz,
          chunkSec,
          demName: cleanName,
          onQueued: () => updateJob(jobId, { stage: 'queued', message: 'Waiting for the extraction slot...' }),
          onStart: () => updateJob(jobId, {
            stage: 'extracting',
            message: `Extracting full 3D spatial data (${inspected.format}, ${(inspected.bytes / 1048576).toFixed(1)} MB) at ${hz} Hz...`,
          }),
        });
        updateJob(jobId, {
          status: 'done',
          stage: 'ready',
          summary,
          message: `Ready! Extracted ${summary.frames ?? 0} frames across ${summary.chunks ?? 0} chunks.`,
        });
      } catch (err) {
        updateJob(jobId, {
          status: 'failed',
          error: err?.code || 'extract_failed',
          message: err?.message || 'Failed to parse uploaded replay',
        });
      }
    })();

    return job;
  }

  /** Lists all available parsed 3D replays on disk. */
  async function listReplays() {
    await mkdir(replaysDir, { recursive: true });
    const entries = await readdir(replaysDir, { withFileTypes: true });
    const list = [];
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const manifestPath = join(replaysDir, ent.name, 'manifest.json');
      try {
        const raw = await readFile(manifestPath, 'utf8');
        const m = JSON.parse(raw);
        const demFile = m.stats?.demFile || null;
        let demExists = false;
        if (demFile) {
          try {
            await stat(join(replaysDir, ent.name, demFile));
            demExists = true;
          } catch {
            demExists = false;
          }
        }
        list.push({
          id: ent.name,
          matchId: m.matchId,
          mapName: m.mapName,
          duration: m.duration,
          sampleHz: m.sampleHz,
          hasFull3D: Boolean(m.hasFull3D),
          hasVisionMask: Boolean(m.hasVisionMask),
          gameWinner: m.gameWinner,
          heroes: m.heroes ?? [],
          chunks: m.chunks?.length ?? 0,
          stats: m.stats ?? {},
          hasOriginalDem: demExists,
        });
      } catch {
        // Ignore directories without valid manifest.json
      }
    }
    return list.sort((a, b) => String(b.stats?.extractedAt ?? '').localeCompare(String(a.stats?.extractedAt ?? '')));
  }

  function getJob(jobId) {
    return jobs.get(jobId) ?? null;
  }

  function subscribeJob(jobId, listener) {
    const evt = `job:${jobId}`;
    bus.on(evt, listener);
    return () => bus.off(evt, listener);
  }

  return {
    replaysDir,
    startDownloadJob,
    startUploadJob,
    runExtractor3D,
    listReplays,
    getJob,
    subscribeJob,
  };
}
