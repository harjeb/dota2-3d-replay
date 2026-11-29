// node --experimental-strip-types --test web/tests/decode-replay-chunk.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { COMPACT_REPLAY_SCHEMA, decodeReplayChunk } from '../src/engine/decodeReplayChunk.ts';

const chunk = (...entities) => ({ frames: entities.map((entities) => ({ entities })) });

test('v2 restores kinds, shares unchanged inventories and applies a clear', () => {
  const inventory = [5, ...Array(10).fill(-1)];
  const empty = Array(11).fill(-1);
  const wire = chunk(
    [{ id: 7, k: 1, it: inventory }, ...Array.from({ length: 8 }, (_, i) => ({ id: 8 + i, k: i + 2 }))],
    [{ id: 7, k: 1 }],
    [{ id: 7, k: 1, it: empty }],
    [{ id: 7, k: 1 }],
  );
  const decoded = decodeReplayChunk(wire, COMPACT_REPLAY_SCHEMA);
  assert.equal(decoded, wire);
  assert.deepEqual(decoded.frames[0].entities.map((entity) => entity.k), [...'HIBCNWKSR']);
  assert.equal(decoded.frames[1].entities[0].it, inventory);
  assert.equal(decoded.frames[3].entities[0].it, empty);
  assert.equal(decoded.frames[0].entities[0].it, inventory);

  const later = decodeReplayChunk(chunk([{ id: 7, k: 1, it: [2] }], [{ id: 7, k: 1 }]), COMPACT_REPLAY_SCHEMA);
  assert.deepEqual(later.frames[1].entities[0].it, [2]);
});

test('v1 retains string kinds and does not carry inventories across frames', () => {
  const legacy = chunk([{ id: 1, k: 'H', it: [3] }], [{ id: 1, k: 'H' }]);
  const decoded = decodeReplayChunk(legacy, 'dota2-3d-replay/v1');
  assert.deepEqual(decoded.frames[0].entities[0], { id: 1, k: 'H', it: [3] });
  assert.equal(decoded.frames[1].entities[0].it, undefined);
});
