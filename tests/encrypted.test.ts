import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EncryptedRemote, generateKey } from '../src/encrypted';
import { hash, type Entry } from '../src/protocol';

test('encrypted transport hides paths, authenticates payloads and preserves deletion records', async () => {
  const records = new Map<string, { bytes: Uint8Array; rev: number }>();
  const transport = {
    async manifest() { return { serverId: 'test', device: 'a', files: [...records].map(([path, f]) => ({ path, hash: hash(f.bytes), size: f.bytes.length, rev: f.rev })) }; },
    async read(path: string) { const f = records.get(path)!; return { ...f, hash: hash(f.bytes) }; },
    async put(path: string, bytes: Uint8Array | null, rev: number): Promise<Entry> {
      assert.ok(bytes); assert.equal(records.get(path)?.rev ?? 0, rev);
      records.set(path, { bytes, rev: rev + 1 }); return { path, hash: hash(bytes), size: bytes.length, rev: rev + 1 };
    },
    async report(files: Map<string, string>) { assert.equal(files.size, 0); }
  };
  const key = generateKey(), a = new EncryptedRemote(transport, key), b = new EncryptedRemote(transport, key);
  const bytes = new TextEncoder().encode('my secret note');
  await a.put('Private/secret.md', bytes, 0);
  const [id, stored] = [...records][0];
  assert.match(id, /^e2ee-v1\/[a-f0-9]{64}$/);
  assert.ok(!new TextDecoder().decode(stored.bytes).includes('secret'));
  assert.deepEqual((await b.read('Private/secret.md')).bytes, bytes);
  assert.equal((await b.manifest()).files[0].path, 'Private/secret.md');
  await assert.rejects(new EncryptedRemote(transport, generateKey()).manifest());
  stored.bytes[20] ^= 1;
  await assert.rejects(b.manifest());
  stored.bytes[20] ^= 1;
  await a.put('Private/secret.md', null, 1);
  assert.equal((await b.manifest()).files[0].hash, null);
  assert.ok(records.get(id)!.bytes.length > 0);
  await a.report(new Map([['secret.md', hash(bytes)]]));
});
