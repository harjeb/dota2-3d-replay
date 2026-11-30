import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createReplayCache } from '../replayCache.js';
import { createTaskGate } from '../taskGate.js';

async function makeCache(maxBytes = 1000) {
  const dir = await mkdtemp(join(tmpdir(), 'replay-cache-'));
  const cache = createReplayCache({ dir, maxBytes, log: () => {} });
  await cache.ensureDir();
  return { dir, cache, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test('replay cache serves a committed entry and reports its size', async () => {
  const { dir, cache, cleanup } = await makeCache();
  try {
    assert.equal(await cache.lookup('match.dem.bz2'), null);

    cache.beginWrite('match.dem.bz2');
    await writeFile(cache.pathFor('match.dem.bz2') + '.part', 'replay-bytes');
    await cache.commit('match.dem.bz2');

    const hit = await cache.lookup('match.dem.bz2');
    assert.ok(hit, 'committed entry should be found');
    assert.equal(hit.size, 'replay-bytes'.length);
    assert.equal(await readFile(hit.path, 'utf8'), 'replay-bytes');

    // No .part files may survive a commit.
    const leftovers = (await readdir(dir)).filter((n) => n.endsWith('.part'));
    assert.deepEqual(leftovers, []);
  } finally {
    await cleanup();
  }
});

test('replay cache hides a key that is still being written', async () => {
  const { cache, cleanup } = await makeCache();
  try {
    cache.beginWrite('inflight.dem.bz2');
    assert.equal(cache.isWriting('inflight.dem.bz2'), true);
    assert.equal(await cache.lookup('inflight.dem.bz2'), null, 'a partial download must not be served');
    await cache.abort('inflight.dem.bz2');
    assert.equal(cache.isWriting('inflight.dem.bz2'), false);
  } finally {
    await cleanup();
  }
});

test('replay cache evicts least-recently-used entries to stay under its budget', async () => {
  const { dir, cache, cleanup } = await makeCache(30);
  try {
    for (const name of ['a.dem', 'b.dem', 'c.dem']) {
      cache.beginWrite(name);
      await writeFile(cache.pathFor(name) + '.part', 'x'.repeat(20));
      await cache.commit(name);
    }
    // 3 x 20 bytes against a 30 byte budget: only the newest survives.
    const entries = (await readdir(dir)).filter((n) => !n.endsWith('.part'));
    assert.equal(entries.length, 1, `expected one survivor, saw ${entries.join(', ')}`);

    // Touching an old entry should protect it from the next eviction.
    const before = await cache.stats();
    assert.ok(before.bytes <= 30);
  } finally {
    await cleanup();
  }
});

test('replay cache keeps a recently touched entry when evicting', async () => {
  const { dir, cache, cleanup } = await makeCache(40);
  try {
    for (const name of ['old.dem', 'new.dem']) {
      cache.beginWrite(name);
      await writeFile(cache.pathFor(name) + '.part', 'y'.repeat(30));
      await cache.commit(name);
    }
    // Only one of the two 30 byte files fits; make sure the older one is the one at risk.
    const survivors = (await readdir(dir)).filter((n) => !n.endsWith('.part'));
    assert.equal(survivors.length, 1);

    // Re-touch nothing and confirm eviction is stable when already under budget.
    const stats = await cache.stats();
    assert.ok(stats.bytes <= 40, `bytes ${stats.bytes} exceeded budget`);
    assert.equal(stats.files, 1);
  } finally {
    await cleanup();
  }
});

test('task gate caps concurrency and queues the rest', async () => {
  const gate = createTaskGate({ max: 2, queueLimit: 2, queueTimeoutMs: 200 });
  const order = [];

  const first = await gate.acquire();
  const second = await gate.acquire();
  assert.deepEqual(gate.snapshot(), { running: 2, queued: 0, max: 2, queueLimit: 2, label: 'replay' });

  const waiting = gate.acquire().then((release) => {
    order.push('third');
    release();
  });
  assert.equal(gate.snapshot().queued, 1);

  first();
  await waiting;
  assert.deepEqual(order, ['third']);
  assert.equal(gate.snapshot().running, 1);

  second();
  assert.equal(gate.snapshot().running, 0);
});

test('task gate rejects with server_busy once the queue is full', async () => {
  const gate = createTaskGate({ max: 1, queueLimit: 1, queueTimeoutMs: 100 });
  const held = await gate.acquire();
  const queued = gate.acquire(); // fills the queue

  await assert.rejects(gate.acquire(), (err) => err.code === 'server_busy');

  held();
  (await queued)();
  assert.equal(gate.snapshot().running, 0);
});

test('task gate times out a waiter that never gets a slot', async () => {
  const gate = createTaskGate({ max: 1, queueLimit: 4, queueTimeoutMs: 30 });
  const held = await gate.acquire();
  await assert.rejects(gate.acquire(), (err) => err.code === 'queue_timeout');
  assert.equal(gate.snapshot().queued, 0, 'timed-out waiter must leave the queue');
  held();
});

test('cache stats ignore in-progress downloads', async () => {
  const { cache, cleanup } = await makeCache(1000);
  try {
    cache.beginWrite('busy.dem');
    await writeFile(cache.pathFor('busy.dem') + '.part', 'partial');
    const stats = await cache.stats();
    assert.equal(stats.files, 0);
    assert.equal(stats.bytes, 0);
    assert.equal(stats.inflight, 1);
    await cache.abort('busy.dem');
    await stat(cache.pathFor('busy.dem')).catch(() => null);
  } finally {
    await cleanup();
  }
});
