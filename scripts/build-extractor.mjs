import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';

const name = process.platform === 'win32' ? 'dota3d-extract.exe' : 'dota3d-extract';
mkdirSync(new URL('../bin/', import.meta.url), { recursive: true });
const result = spawnSync('go', ['build', '-o', `../bin/${name}`, '.'], {
  cwd: new URL('../extractor/', import.meta.url),
  stdio: 'inherit',
});
if (result.error) console.error(result.error.message);
process.exitCode = result.status ?? 1;
