import { build } from 'esbuild';
import { mkdir, copyFile } from 'node:fs/promises';
await build({ entryPoints: ['src/main.ts'], bundle: true, external: ['obsidian'],
  format: 'cjs', platform: 'browser', target: 'es2020', outfile: 'main.js' });
await mkdir('../dist/bridge-sync', { recursive: true });
await copyFile('main.js', '../dist/bridge-sync/main.js');
for (const file of ['manifest.json', 'styles.css']) await copyFile(file, `../dist/bridge-sync/${file}`);
