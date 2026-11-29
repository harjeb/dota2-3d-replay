import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createReplayPipeline } from '../pipeline.js';

// A non-executable file triggers a spawn error. node is executable but rejects
// the extractor CLI flags, so the remaining jobs exercise the non-zero exit path.
test('extractor jobs share a FIFO slot and release it after spawn and exit errors', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'replay-gate-'));
  try {
    const broken = join(dir, 'not-an-executable.exe');
    await writeFile(broken, 'not an executable');
    const a = createReplayPipeline({ dataDir: dir, extractorBin: broken });
    const b = createReplayPipeline({ dataDir: dir, extractorBin: process.execPath });
    const events = [];
    const run = (pipeline, i) => pipeline.runExtractor3D({
      inputPath: join(dir, 'in.dem'), outDir: dir,
      onQueued: () => events.push(`queued ${i}`),
      onStart: () => events.push(`start ${i}`),
    });
    const results = await Promise.allSettled([run(a, 1), run(b, 2), run(b, 3)]);
    assert.deepEqual(events, ['start 1', 'queued 2', 'queued 3', 'start 2', 'start 3']);
    for (const result of results) {
      assert.equal(result.status, 'rejected');
      assert.equal(result.reason.code, 'extract_failed');
    }
    await assert.rejects(run(b, 4), { code: 'extract_failed' });
    assert.equal(events.at(-1), 'start 4');
    assert.ok(!events.includes('queued 4'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
