/**
 * Magic-byte replay format sniffing and decompression.
 * Valve serves zstd-compressed replays even under `.dem.bz2` filenames,
 * so format is always detected from the file header bytes, never the filename.
 */
import { spawn } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import { copyFile, open, stat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';

const DEM_MAGIC = Buffer.from('PBDEMS2\0', 'latin1');
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

/**
 * Sniffs replay compression format from the first 8 bytes: 'dem' | 'zstd' | 'bz2' | null.
 */
export function sniffReplayFormat(head) {
  if (!Buffer.isBuffer(head)) return null;
  if (head.length >= 8 && head.subarray(0, 8).equals(DEM_MAGIC)) return 'dem';
  if (head.length >= 4 && head.subarray(0, 4).equals(ZSTD_MAGIC)) return 'zstd';
  if (head.length >= 4 && head[0] === 0x42 && head[1] === 0x5a && head[2] === 0x68 && head[3] >= 0x31 && head[3] <= 0x39) {
    return 'bz2';
  }
  return null;
}

export async function inspectReplayFile(filePath) {
  const info = await stat(filePath);
  const fh = await open(filePath, 'r');
  const head = Buffer.alloc(8);
  let bytesRead = 0;
  try {
    ({ bytesRead } = await fh.read(head, 0, 8, 0));
  } finally {
    await fh.close();
  }
  return {
    format: sniffReplayFormat(head.subarray(0, bytesRead)),
    bytes: info.size,
  };
}

/**
 * Ensures an uncompressed `.dem` copy exists at `destDemPath` without deleting `srcPath`.
 * Note: our Go extractor (`dota3d-extract`) can also stream zstd/bz2 directly,
 * so keeping both or decompressing to `.dem` guarantees the raw replay is always preserved.
 */
export async function ensureRawDem(srcPath, destDemPath) {
  const { format, bytes } = await inspectReplayFile(srcPath);
  if (!format) {
    throw Object.assign(new Error('Unrecognized replay file (expected PBDEMS2 .dem, zstd, or bzip2)'), {
      code: 'invalid_format',
    });
  }
  if (format === 'dem') {
    if (srcPath !== destDemPath) {
      await copyFile(srcPath, destDemPath);
    }
    return { format, compressedBytes: bytes, demBytes: bytes };
  }
  if (format === 'zstd' && typeof zlib.createZstdDecompress === 'function') {
    await pipeline(createReadStream(srcPath), zlib.createZstdDecompress(), createWriteStream(destDemPath));
    const outStat = await stat(destDemPath);
    return { format, compressedBytes: bytes, demBytes: outStat.size };
  }

  // Fallback to system zstd / bunzip2 if available
  const cmd = format === 'zstd' ? 'zstd' : 'bunzip2';
  const args = format === 'zstd' ? ['-dc', srcPath] : ['-c', srcPath];
  await new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const out = createWriteStream(destDemPath);
    let stderr = '';
    child.stderr.on('data', (d) => {
      stderr += d.toString();
    });
    child.stdout.pipe(out);
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${cmd} failed (exit ${code}): ${stderr.slice(0, 200)}`));
    });
  });
  const outStat = await stat(destDemPath);
  return { format, compressedBytes: bytes, demBytes: outStat.size };
}
