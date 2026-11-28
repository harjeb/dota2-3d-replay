import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { loadResolvedAssetManifest } from '../assetsScanner.js';
import { ensureDemoReplay } from '../demoReplay.js';
import { sniffReplayFormat } from '../downloader/decompress.js';
import { buildReplayUrl, isReplayUrl, replayPastKeeping, replayUrlIsFor } from '../downloader/discovery.js';
import { badEdges, classifyReplayAddress, downloadReplay, isPublicReplayV4 } from '../downloader/edgeDownload.js';

test('isReplayUrl & replayUrlIsFor allow only official Valve/Perfect World replay hosts', () => {
  assert.equal(isReplayUrl('http://replay154.valve.net/570/9100904020_123456789.dem.bz2'), true);
  assert.equal(isReplayUrl('https://replay224.dota2.com.cn/570/9100904020_123456789.dem.bz2'), true);
  assert.equal(isReplayUrl('https://replay413.steamcontent.com/570/9100904020_123456789.dem.bz2'), true);
  assert.equal(isReplayUrl('http://replay154.valve.net:8080/570/1_2.dem.bz2'), false);
  assert.equal(isReplayUrl('http://evil.com/replay154.valve.net/570/1_2.dem.bz2'), false);
  assert.equal(isReplayUrl('http://user@replay154.valve.net/570/1_2.dem.bz2'), false);
  assert.equal(replayUrlIsFor('http://replay154.valve.net/570/9100904020_998877.dem.bz2', 9100904020), true);
  assert.equal(replayUrlIsFor('http://replay154.valve.net/570/9100904020_998877.dem.bz2', 12345), false);
});

test('buildReplayUrl and replayPastKeeping', () => {
  assert.equal(
    buildReplayUrl({ match_id: 9100904020, cluster: 154, replay_salt: 888777 }),
    'http://replay154.valve.net/570/9100904020_888777.dem.bz2',
  );
  const now = Date.UTC(2026, 10, 27);
  const oldStart = Math.floor((now - 16 * 86400 * 1000) / 1000);
  const freshStart = Math.floor((now - 2 * 86400 * 1000) / 1000);
  assert.equal(replayPastKeeping({ start_time: oldStart, duration: 2400 }, now), true);
  assert.equal(replayPastKeeping({ start_time: freshStart, duration: 2400 }, now), false);
});

test('SSRF protection rejects private/loopback/CGNAT/link-local IPs', () => {
  assert.equal(classifyReplayAddress('127.0.0.1'), 'loopback');
  assert.equal(classifyReplayAddress('10.0.0.1'), 'private');
  assert.equal(classifyReplayAddress('172.16.0.5'), 'private');
  assert.equal(classifyReplayAddress('192.168.1.10'), 'private');
  assert.equal(classifyReplayAddress('169.254.169.254'), 'link_local');
  assert.equal(classifyReplayAddress('100.64.0.1'), 'shared');
  assert.equal(isPublicReplayV4('162.254.192.10'), true);
  assert.equal(isPublicReplayV4('127.0.0.1'), false);
});

test('sniffReplayFormat detects raw PBDEMS2, zstd, and bzip2 from magic bytes', () => {
  assert.equal(sniffReplayFormat(Buffer.from('PBDEMS2\0extra')), 'dem');
  assert.equal(sniffReplayFormat(Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0, 0, 0, 0])), 'zstd');
  assert.equal(sniffReplayFormat(Buffer.from('BZh91AY&SY')), 'bz2');
  assert.equal(sniffReplayFormat(Buffer.from('not-a-replay')), null);
});

test('downloadReplay races edges and resumes via Range when first edge stalls', async () => {
  badEdges.clear();
  const dir = await mkdtemp(join(tmpdir(), 'dota3d-dl-'));
  const dest = join(dir, 'test.dem.bz2');
  const fullPayload = Buffer.concat([Buffer.from('PBDEMS2\0'), Buffer.alloc(4096, 0x41)]);

  const fakeRequest = async (_url, ip, { from = 0 }) => {
    const stream = new PassThrough();
    if (ip === '162.254.192.1') {
      stream.statusCode = 200;
      stream.headers = { 'content-length': String(fullPayload.length) };
      // Send first 1000 bytes, then stall!
      queueMicrotask(() => {
        stream.write(fullPayload.subarray(0, 1000));
      });
      return stream;
    }
    // Second edge resumes cleanly from `from`
    stream.statusCode = from > 0 ? 206 : 200;
    stream.headers =
      from > 0
        ? { 'content-range': `bytes ${from}-${fullPayload.length - 1}/${fullPayload.length}` }
        : { 'content-length': String(fullPayload.length) };
    setTimeout(() => {
      stream.end(fullPayload.subarray(from));
    }, 30);
    return stream;
  };

  try {
    const res = await downloadReplay('http://replay154.valve.net/570/123456_789.dem.bz2', dest, {
      edges: async () => [
        { ip: '162.254.192.1', from: 'system' },
        { ip: '162.254.192.2', from: '223.5.5.5' },
      ],
      request: fakeRequest,
      firstByteMs: 300,
      stallMs: 100,
      race: 2,
    });
    assert.equal(res.bytes, fullPayload.length);
    const saved = await readFile(dest);
    assert.equal(Buffer.compare(saved, fullPayload), 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('ensureDemoReplay generates valid chunked 3D spatial replay & asset scanner initializes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dota3d-demo-'));
  try {
    const id = await ensureDemoReplay(join(dir, 'replays'));
    const manifest = JSON.parse(await readFile(join(dir, 'replays', id, 'manifest.json'), 'utf8'));
    assert.equal(manifest.schema, 'dota2-3d-replay/v1');
    assert.equal(manifest.hasFull3D, true);
    assert.equal(manifest.heroes.length, 10);
    assert.equal(manifest.chunks.length, 6);
    assert.ok(manifest.stats.projectileCount >= 8);

    const chunk0 = JSON.parse(gunzipSync(await readFile(join(dir, 'replays', id, manifest.chunks[0].file))).toString('utf8'));
    assert.ok(chunk0.frames.length > 0);
    for (const ent of chunk0.frames[0].entities) {
      assert.equal(Number.isFinite(ent.x), true);
      assert.equal(Number.isFinite(ent.y), true);
      assert.equal(Number.isFinite(ent.z), true);
      assert.equal(Number.isFinite(ent.yaw), true);
    }

    const assets = await loadResolvedAssetManifest(join(dir, 'assets'));
    assert.equal(assets.schema, 'dota2-3d-assets/v1');
    assert.equal(assets.map.transform.scale, 0.01);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
