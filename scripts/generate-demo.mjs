/**
 * Generates a synthetic 3D replay into the replay library, on demand.
 *
 * The server deliberately does not do this at startup any more: a fresh install should start
 * with an empty library. Use this when you want something to look at offline, or to exercise
 * the player without downloading a real match.
 *
 *   npm run demo:generate
 *   REPLAY_DATA_DIR=/data/dota2-3d-replay npm run demo:generate
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureDemoReplay } from '../server/demoReplay.js';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const dataDir = resolve(process.env.REPLAY_DATA_DIR || resolve(ROOT, 'data'));
const replaysDir = resolve(dataDir, 'replays');

const id = await ensureDemoReplay(replaysDir);
console.log(`generated demo replay "${id}" in ${replaysDir}`);
