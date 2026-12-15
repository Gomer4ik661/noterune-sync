import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { hash } from '../src/protocol';

test('Obsidian adapter guards text edits, copies binary updates, excludes settings and uses trash', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-adapter-'));
  try {
    const output = join(dir, 'adapter.mjs');
    await build({ stdin: { contents: "export { VaultStore } from './src/local'; export { TFile } from './tests/obsidian-shim';", resolveDir: process.cwd() },
      bundle: true, format: 'esm', platform: 'browser', alias: { obsidian: resolve('tests/obsidian-shim.ts') }, outfile: output });
    const { VaultStore, TFile } = await import(pathToFileURL(output).href);
    const encode = (text: string) => new TextEncoder().encode(text);
    const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
    const files = new Map<string, any>();
    const folders = new Set<string>();
    const trashed = new Map<string, any>();
    let beforeProcess: (() => void) | undefined;
    let readFailure = false;
    const app = { vault: {
      configDir: '.obsidian',
      adapter: { exists: async (path: string) => files.has(path) || folders.has(path) },
      getFiles: () => [...files.values()],
      getAbstractFileByPath: (path: string) => files.get(path) ?? (folders.has(path) ? {} : null),
      readBinary: async (file: any) => { if (readFailure) throw new Error('read failed'); return file.data.slice().buffer; },
      createFolder: async (path: string) => { folders.add(path); },
      createBinary: async (path: string, data: ArrayBuffer) => {
        if (files.has(path)) throw new Error('exists');
        files.set(path, new TFile(path, new Uint8Array(data)));
      },
      process: async (file: any, fn: (text: string) => string) => {
        beforeProcess?.(); beforeProcess = undefined;
        file.data = encode(fn(decode(file.data))); file.stat.size = file.data.length;
      },
      trash: async (file: any, system: boolean) => { assert.equal(system, false); trashed.set(file.path, file); files.delete(file.path); }
    } };
    const store = new VaultStore(app);
    files.set('a.md', new TFile('a.md', encode('original')));
    await store.writeChecked('a.md', encode('remote'), hash(encode('original')));
    assert.equal(decode(files.get('a.md').data), 'remote');
    beforeProcess = () => { files.get('a.md').data = encode('typing during download'); };
    await assert.rejects(store.writeChecked('a.md', encode('overwritten'), hash(encode('remote'))), /изменена/);
    assert.equal(decode(files.get('a.md').data), 'typing during download');
    await store.writeChecked('assets/a.bin', new Uint8Array([0, 255]), null);
    await assert.rejects(store.writeChecked('assets/a.bin', new Uint8Array([1, 254]), hash(new Uint8Array([0, 255]))), /вложение/);
    assert.deepEqual(files.get('assets/a.bin').data, new Uint8Array([0, 255]));
    assert.ok([...files.keys()].some(path => path.includes('conflict-')));
    files.set('.obsidian/secret.json', new TFile('.obsidian/secret.json', encode('secret')));
    assert.equal((await store.scan()).has('.obsidian/secret.json'), false);
    readFailure = true;
    await assert.rejects(store.scan(), /read failed/);
    readFailure = false;
    await store.removeChecked('a.md', hash(encode('typing during download')));
    assert.equal(files.has('a.md'), false);
    assert.ok(trashed.has('a.md'));
  } finally { await rm(dir, { recursive: true, force: true }); }
});
