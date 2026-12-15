import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { once } from 'node:events';
import { hash, type SyncState } from '../src/protocol';
import { synchronize, type LocalStore } from '../src/engine';

test('built mobile-compatible transport + real HTTP server synchronize two clients', { timeout: 25000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-integration-'));
  const output = join(dir, 'remote.mjs');
  await build({ entryPoints: ['src/remote.ts'], bundle: true, platform: 'browser', format: 'esm',
    alias: { obsidian: resolve('tests/obsidian-shim.ts') }, outfile: output });
  const { Remote } = await import(pathToFileURL(output).href);
  const launcher = `import os,socket,uvicorn
from server.service import create_app
sock=socket.socket();sock.bind(('127.0.0.1',0));port=sock.getsockname()[1]
app=create_app(os.environ['BRIDGE_DATA'],f'http://127.0.0.1:{port}')
print(f'port {port}',flush=True)
uvicorn.Server(uvicorn.Config(app,log_level='error',access_log=False)).run(sockets=[sock])`;
  const proc = spawn(resolve('../.venv/bin/python'), ['-c', launcher], { cwd: resolve('..'), env: { ...process.env,
    BRIDGE_DATA: dir },
    stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  proc.stderr.on('data', chunk => { stderr += chunk.toString(); });
  try {
    const port = await new Promise<string>((resolvePort, reject) => {
      const timer = setTimeout(() => reject(new Error('Server did not start: ' + stderr)), 8000);
      proc.once('error', error => { clearTimeout(timer); reject(error); });
      proc.once('exit', code => { clearTimeout(timer); reject(new Error(`Server exited ${code}: ${stderr}`)); });
      proc.stdout.on('data', chunk => {
        const match = chunk.toString().match(/port (\d+)/);
        if (match) { clearTimeout(timer); resolvePort(match[1]); }
      });
    });
    const url = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 50; i++) {
      try { if ((await fetch(url + '/health')).ok) break; } catch { /* Wait for ASGI startup. */ }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    const registration = await fetch(url + '/api/register', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: url },
      body: JSON.stringify({ username: 'integration', password: 'test-only-password-123' }) });
    assert.equal(registration.status, 200);
    const cookie = registration.headers.get('set-cookie')!.split(';')[0];
    const user = await (await fetch(url + '/api/session', { headers: { Cookie: cookie } })).json();
    const post = async (route: string, body: unknown) => {
      const response = await fetch(url + route, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: url, Cookie: cookie, 'X-CSRF-Token': user.csrf }, body: JSON.stringify(body) });
      assert.equal(response.status, 200, route); return response.json();
    };
    const enroll = async (name: string, platform: string) => {
      const pair = await post('/api/pairings', { name, platform });
      const claim = await post('/api/enroll/start', { code: pair.code, name, platform });
      assert.equal((await post('/api/enroll/poll', { claimToken: claim.claimToken })).status, 'pending');
      await post(`/api/pairings/${pair.id}/approve`, {});
      return post('/api/enroll/poll', { claimToken: claim.claimToken });
    };
    const pcDevice = await enroll('pc', 'desktop'), phoneDevice = await enroll('android', 'android');
    const pcRemote = new Remote(url, pcDevice.token), phoneRemote = new Remote(url, phoneDevice.token);
    const local = () => {
      const files = new Map<string, Uint8Array>();
      const store: LocalStore = {
        scan: async () => new Map([...files].map(([path, data]) => [path, hash(data)])),
        read: async path => files.get(path) ?? null,
        writeChecked: async (path, data, expected) => {
          assert.equal(files.has(path) ? hash(files.get(path)!) : null, expected); files.set(path, data.slice());
        },
        removeChecked: async (path, expected) => { assert.equal(hash(files.get(path)!), expected); files.delete(path); }
      };
      return { files, store, state: { serverId: '', files: Object.create(null) } as SyncState };
    };
    const pc = local(), phone = local();
    const run = (device: ReturnType<typeof local>, remote: InstanceType<typeof Remote>) =>
      synchronize(device.store, remote, device.state, true, async () => {});
    const original = new TextEncoder().encode('Привет, телефон!\n');
    pc.files.set('Заметки/Тест.md', original);
    pc.files.set('assets/image.bin', new Uint8Array([0, 255, 1, 128]));
    assert.deepEqual((await run(pc, pcRemote)).errors, []);
    assert.deepEqual((await run(phone, phoneRemote)).errors, []);
    assert.deepEqual(phone.files.get('Заметки/Тест.md'), original);
    assert.deepEqual(phone.files.get('assets/image.bin'), pc.files.get('assets/image.bin'));
    pc.files.set('Заметки/Тест.md', new TextEncoder().encode('PC offline edit'));
    phone.files.set('Заметки/Тест.md', new TextEncoder().encode('Android offline edit'));
    await run(pc, pcRemote);
    const conflict = await run(phone, phoneRemote);
    assert.equal(conflict.conflicts, 1); assert.deepEqual(conflict.errors, []);
    await run(pc, pcRemote);
    assert.deepEqual(await pc.store.scan(), await phone.store.scan());
    phone.files.delete('assets/image.bin'); await run(phone, phoneRemote); await run(pc, pcRemote);
    assert.equal(pc.files.has('assets/image.bin'), false);
    const inventories = await pcRemote.devices();
    assert.deepEqual(inventories.map((x: { name: string }) => x.name).sort(), ['android', 'pc']);
    await assert.rejects(new Remote(url, 'z'.repeat(32)).manifest(), /ключ/);
    assert.throws(() => new Remote('http://example.com', 'a'.repeat(32)), /HTTPS/);
    await post(`/api/devices/${phoneDevice.deviceId}/revoke`, {});
    await assert.rejects(phoneRemote.manifest(), /ключ/);
  } finally {
    if (proc.exitCode === null) { const ended = once(proc, 'exit'); proc.kill(); await ended; }
    await rm(dir, { recursive: true, force: true });
  }
});
