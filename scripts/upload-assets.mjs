/**
 * Uploads a directory tree to an S3-compatible bucket (Cloudflare R2, OSS, B2, S3...).
 *
 * Uses Node's own crypto and fetch, so there is no rclone or aws-cli dependency, and it sets
 * the two headers that matter for a public asset CDN:
 *
 *   Content-Type   — `.glb` must not be served as octet-stream for some proxies to cache it
 *   Cache-Control  — without it the CDN re-fetches the 69 MB map on every visit. Objects named
 *                    `manifest.json` get `no-cache`, since that one is user-edited config.
 *
 * Re-running is safe: the remote keys are listed first and anything already present with a
 * matching size is skipped, so an interrupted 2.4 GB upload resumes instead of restarting.
 *
 *   R2_ACCOUNT_ID=... R2_ACCESS_KEY_ID=... R2_SECRET_ACCESS_KEY=... \
 *     node scripts/upload-assets.mjs --root assets --bucket dota2-assets
 *
 * Flags: --prefix <p>  --concurrency <n>  --force  --dry-run
 */
import { createHash, createHmac } from 'node:crypto';
import { readFile, readdir, stat } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';

const args = process.argv.slice(2);
function flag(name, fallback = null) {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const next = args[i + 1];
  return next && !next.startsWith('--') ? next : true;
}

const root = resolve(String(flag('root', 'assets')));
const bucket = String(flag('bucket', process.env.R2_BUCKET ?? 'dota2-assets'));
const prefix = String(flag('prefix', '')).replace(/^\/+|\/+$/g, '');
const accountId = process.env.R2_ACCOUNT_ID ?? String(flag('account', ''));
const accessKey = process.env.R2_ACCESS_KEY_ID ?? process.env.S3_ACCESS_KEY_ID ?? '';
const secretKey = process.env.R2_SECRET_ACCESS_KEY ?? process.env.S3_SECRET_ACCESS_KEY ?? '';
const concurrency = Math.max(1, Number(flag('concurrency', 8)));
const force = flag('force', false) === true;
const dryRun = flag('dry-run', false) === true;
const region = process.env.S3_REGION ?? 'auto';
const service = 's3';

if (!accountId || !accessKey || !secretKey) {
  console.error('missing credentials: set R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY');
  process.exit(2);
}

const host = process.env.S3_ENDPOINT_HOST ?? `${accountId}.r2.cloudflarestorage.com`;

// ---------------------------------------------------------------- SigV4

const sha256Hex = (data) => createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => createHmac('sha256', key).update(data).digest();

function signingKey(dateStamp) {
  return hmac(hmac(hmac(hmac(`AWS4${secretKey}`, dateStamp), region), service), 'aws4_request');
}

/** Encodes one path segment the way S3 expects (spaces as %20, not +). */
const encodeKey = (key) =>
  key
    .split('/')
    .map((seg) => encodeURIComponent(seg).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`))
    .join('/');

function sign({ method, key, query = '', body, headers }) {
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = body ? sha256Hex(body) : sha256Hex('');

  const signed = {
    host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
    ...headers,
  };
  const names = Object.keys(signed)
    .map((n) => n.toLowerCase())
    .sort();
  const canonicalHeaders = names.map((n) => `${n}:${String(signed[n]).trim()}\n`).join('');
  const signedHeaders = names.join(';');
  const canonicalPath = key ? `/${encodeKey(key)}` : '/';

  const canonicalRequest = [method, canonicalPath, query, canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const scope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
  const signature = createHmac('sha256', signingKey(dateStamp)).update(stringToSign).digest('hex');

  return {
    url: `https://${host}${canonicalPath}${query ? `?${query}` : ''}`,
    headers: {
      ...signed,
      Authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    },
  };
}

// ---------------------------------------------------------------- helpers

const CONTENT_TYPES = {
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.bin': 'application/octet-stream',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.json': 'application/json',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.gz': 'application/gzip',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.vmat': 'application/json',
  '.vpcf': 'application/json',
};

function contentTypeFor(name) {
  const dot = name.lastIndexOf('.');
  return CONTENT_TYPES[name.slice(dot).toLowerCase()] ?? 'application/octet-stream';
}

/**
 * Models, textures and particle shards never change once published.
 *
 * Only `manifest.json` at the asset root always revalidates: it is the calibration file a user
 * edits. `particles/vfx_manifest.json` also ends in "manifest.json" but is a 3.2 MB index of
 * particle systems, so matching on the suffix would force a revalidation of it on every visit.
 */
function cacheControlFor(relPath) {
  return relPath === 'manifest.json' ? 'no-cache' : 'public, max-age=604800';
}

async function walk(dir, base = dir, out = []) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) await walk(full, base, out);
    else if (entry.isFile()) out.push({ full, rel: relative(base, full).split('\\').join('/') });
  }
  return out;
}

/** Lists every key already in the bucket, with sizes, following continuation tokens. */
async function listRemote() {
  const found = new Map();
  let token = null;
  do {
    const query = `list-type=2&max-keys=1000${token ? `&continuation-token=${encodeURIComponent(token)}` : ''}`;
    // The bucket belongs in the signed path: without it this is a ListBuckets call, which
    // needs account-level permission and answers NotImplemented for list-type.
    const { url, headers } = sign({ method: 'GET', key: bucket, query, headers: {} });
    const res = await fetch(url, { headers });
    if (!res.ok) throw new Error(`list failed: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    const xml = await res.text();
    for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
      const key = /<Key>(.*?)<\/Key>/.exec(m[1])?.[1];
      const size = Number(/<Size>(\d+)<\/Size>/.exec(m[1])?.[1]);
      if (key) found.set(decodeURIComponent(key.replace(/&amp;/g, '&')), size);
    }
    const truncated = /<IsTruncated>true<\/IsTruncated>/.test(xml);
    token = truncated ? /<NextContinuationToken>(.*?)<\/NextContinuationToken>/.exec(xml)?.[1] ?? null : null;
  } while (token);
  return found;
}

async function putObject(key, body, name) {
  const { url, headers } = sign({
    method: 'PUT',
    key: `${bucket}/${key}`,
    body,
    headers: { 'content-type': contentTypeFor(name), 'cache-control': cacheControlFor(name) },
  });
  const res = await fetch(url, { method: 'PUT', headers, body });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
}

// ---------------------------------------------------------------- main

console.log(`local : ${root}`);
console.log(`remote: s3://${bucket}${prefix ? `/${prefix}` : ''} (${host})`);
console.log('');

const localFiles = await walk(root);
const localBytes = (await Promise.all(localFiles.map((f) => stat(f.full)))).reduce((s, i) => s + i.size, 0);
console.log(`${localFiles.length} files, ${(localBytes / 1048576).toFixed(1)} MB locally`);

let remote = new Map();
try {
  remote = await listRemote();
  console.log(`${remote.size} objects already in the bucket`);
} catch (err) {
  console.log(`could not list the bucket (${err.message}); uploading everything`);
}

const todo = [];
let skipped = 0;
for (const file of localFiles) {
  const key = prefix ? `${prefix}/${file.rel}` : file.rel;
  const info = await stat(file.full);
  if (!force && remote.get(key) === info.size) {
    skipped++;
    continue;
  }
  todo.push({ ...file, key, size: info.size });
}
const todoBytes = todo.reduce((s, f) => s + f.size, 0);

console.log(`${skipped} already up to date, ${todo.length} to upload (${(todoBytes / 1048576).toFixed(1)} MB)`);
if (dryRun) {
  console.log('\n--dry-run: nothing was uploaded');
  process.exit(0);
}
if (todo.length === 0) {
  console.log('\nnothing to do');
  process.exit(0);
}

const started = Date.now();
const total = todo.length;
let done = 0;
let uploadedBytes = 0;
const failures = [];

async function worker() {
  for (;;) {
    const file = todo.shift();
    if (!file) return;
    let lastError = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await putObject(file.key, await readFile(file.full), file.rel);
        lastError = null;
        break;
      } catch (err) {
        lastError = err;
        if (attempt < 3) await new Promise((r) => setTimeout(r, 500 * attempt));
      }
    }
    if (lastError) failures.push({ key: file.key, error: lastError.message });
    else uploadedBytes += file.size;
    done++;
    if (done % 25 === 0 || done === total) {
      const elapsed = (Date.now() - started) / 1000;
      const mbps = uploadedBytes / 1048576 / Math.max(elapsed, 0.001);
      process.stdout.write(
        `\r  ${done}/${total} uploaded  ${(uploadedBytes / 1048576).toFixed(0)} MB  ` +
          `${mbps.toFixed(1)} MB/s  ${failures.length} failed   `,
      );
    }
  }
}

await Promise.all(Array.from({ length: concurrency }, worker));
const seconds = (Date.now() - started) / 1000;
process.stdout.write('\n');

console.log('');
console.log(
  `uploaded ${total - failures.length}/${total} objects, ${(uploadedBytes / 1048576).toFixed(1)} MB in ${seconds.toFixed(0)}s`,
);
if (failures.length) {
  console.log(`${failures.length} failed:`);
  for (const f of failures.slice(0, 10)) console.log(`  ${f.key}: ${f.error}`);
  if (failures.length > 10) console.log(`  ... and ${failures.length - 10} more (re-run to retry)`);
  process.exit(1);
}
