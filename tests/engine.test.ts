import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compare, synchronize, conflictPath, type LocalStore, type RemoteStore } from '../src/engine';
import { hash, planSync, safePath, type Entry, type SyncState } from '../src/protocol';

const bytes = (text: string) => new TextEncoder().encode(text);
const text = (data: Uint8Array) => new TextDecoder().decode(data);
const fresh = (): SyncState => ({ serverId: '', files: Object.create(null) });
class Local implements LocalStore {
  files = new Map<string, Uint8Array>();
  trash = new Map<string, Uint8Array>();
  async scan() { return new Map([...this.files].map(([p, b]) => [p, hash(b)])); }
  async read(path: string) { return this.files.get(path) ?? null; }
  async writeChecked(path: string, b: Uint8Array, expected: string | null) {
    const current = this.files.get(path);
    assert.equal(current ? hash(current) : null, expected);
    this.files.set(path, b.slice());
  }
  async removeChecked(path: string, expected: string) {
    assert.equal(hash(this.files.get(path)!), expected);
    this.trash.set(path, this.files.get(path)!); this.files.delete(path);
  }
}
class Remote implements RemoteStore {
  files = new Map<string, { entry: Entry; bytes: Uint8Array | null }>();
  serverId = 'one';
  async manifest() { return { serverId: this.serverId, device: 'pc', files: [...this.files.values()].map(f => ({ ...f.entry })) }; }
  async read(path: string) {
    const file = this.files.get(path)!;
    assert.ok(file?.bytes);
    return { bytes: file.bytes.slice(), rev: file.entry.rev, hash: file.entry.hash! };
  }
  async put(path: string, b: Uint8Array | null, expectedRev: number) {
    assert.equal(this.files.get(path)?.entry.rev ?? 0, expectedRev, 'stale revision');
    const entry = { path, rev: expectedRev + 1, hash: b === null ? null : hash(b), size: b?.length ?? 0 };
    this.files.set(path, { entry, bytes: b }); return { ...entry };
  }
  async report(_files: Map<string, string>) {}
}
const sync = (local: Local, remote: Remote, state: SyncState, deletes = true) => synchronize(local, remote, state, deletes, async () => {});

test('PC -> relay -> Android, offline edits and repeat sync converge', async () => {
  const pc = new Local(), phone = new Local(), remote = new Remote(), ps = fresh(), as = fresh();
  pc.files.set('notes/Тест.md', bytes('first'));
  assert.equal((await sync(pc, remote, ps)).errors.length, 0);
  await sync(phone, remote, as);
  assert.equal(text(phone.files.get('notes/Тест.md')!), 'first');
  phone.files.set('notes/Тест.md', bytes('offline edit'));
  await sync(phone, remote, as); await sync(pc, remote, ps);
  assert.equal(text(pc.files.get('notes/Тест.md')!), 'offline edit');
  assert.equal((await sync(pc, remote, ps)).changed, 0);
});

test('concurrent offline edits preserve both versions on all devices', async () => {
  const pc = new Local(), phone = new Local(), remote = new Remote(), ps = fresh(), as = fresh();
  pc.files.set('a.md', bytes('base')); await sync(pc, remote, ps); await sync(phone, remote, as);
  pc.files.set('a.md', bytes('PC edit')); phone.files.set('a.md', bytes('phone edit'));
  await sync(pc, remote, ps);
  const result = await sync(phone, remote, as);
  assert.equal(result.conflicts, 1); assert.deepEqual(result.errors, []);
  await sync(pc, remote, ps);
  const copy = conflictPath('a.md', hash(bytes('PC edit')));
  assert.equal(text(pc.files.get(copy)!), 'PC edit');
  assert.equal(text(phone.files.get(copy)!), 'PC edit');
  assert.equal(text(pc.files.get('a.md')!), 'phone edit');
  assert.equal((await sync(phone, remote, as)).changed, 0);
});

test('deletion is disabled by default and enabled deletion uses trash', async () => {
  const pc = new Local(), phone = new Local(), remote = new Remote(), ps = fresh(), as = fresh();
  pc.files.set('a.md', bytes('base')); await sync(pc, remote, ps); await sync(phone, remote, as);
  pc.files.delete('a.md');
  assert.equal((await sync(pc, remote, ps, false)).blocked, 1);
  assert.ok(remote.files.get('a.md')!.bytes);
  await sync(pc, remote, ps);
  assert.equal((await sync(phone, remote, as, false)).blocked, 1);
  await sync(phone, remote, as);
  assert.equal(phone.files.has('a.md'), false);
  assert.equal(text(phone.trash.get('a.md')!), 'base');
});

test('concurrent edit and deletion pause without resurrection in either order', async () => {
  for (const deleteFirst of [true, false]) {
    const pc = new Local(), phone = new Local(), remote = new Remote(), ps = fresh(), as = fresh();
    pc.files.set('a.md', bytes('base')); await sync(pc, remote, ps); await sync(phone, remote, as);
    pc.files.delete('a.md'); phone.files.set('a.md', bytes('keep me'));
    if (deleteFirst) {
      await sync(pc, remote, ps);
      assert.equal((await sync(phone, remote, as)).errors.length, 1);
      assert.equal(remote.files.get('a.md')!.bytes, null);
    } else {
      await sync(phone, remote, as);
      assert.equal((await sync(pc, remote, ps)).errors.length, 1);
      assert.equal(pc.files.has('a.md'), false);
    }
    assert.equal(phone.files.size, 1);
  }
});
test('third device cannot resurrect a known server deletion with no baseline', async () => {
  const pc = new Local(), remote = new Remote(), state = fresh();
  pc.files.set('a.md', bytes('old')); await sync(pc, remote, state);
  pc.files.delete('a.md'); await sync(pc, remote, state);
  const laptop = new Local(); laptop.files.set('a.md', bytes('old'));
  const result = await sync(laptop, remote, fresh());
  assert.equal(result.errors.length, 1); assert.equal(remote.files.get('a.md')!.bytes, null);
  assert.equal(laptop.files.size, 1);
});

test('unknown local files are uploaded, not mistaken for server deletions', async () => {
  const pc = new Local(), remote = new Remote(); pc.files.set('new.md', bytes('new'));
  await sync(pc, remote, fresh()); assert.equal(text(remote.files.get('new.md')!.bytes!), 'new');
});

test('changed server identity or rolled-back revisions stop synchronization', async () => {
  const pc = new Local(), remote = new Remote(), state = fresh();
  pc.files.set('a.md', bytes('base')); await sync(pc, remote, state);
  remote.serverId = 'recreated'; await assert.rejects(sync(pc, remote, state), /сервер/);
  remote.serverId = 'one'; remote.files.clear(); await assert.rejects(sync(pc, remote, state), /откатилась/);
});

test('remote edit between manifest and upload cannot be overwritten', async () => {
  const pc = new Local(), remote = new Remote(), state = fresh();
  pc.files.set('a.md', bytes('base')); await sync(pc, remote, state);
  pc.files.set('a.md', bytes('local'));
  remote.report = async () => { remote.report = async () => {}; await remote.put('a.md', bytes('racing remote'), 1); };
  const result = await sync(pc, remote, state);
  assert.equal(result.errors.length, 1);
  assert.equal(text(remote.files.get('a.md')!.bytes!), 'racing remote');
  await sync(pc, remote, state);
  assert.ok([...pc.files.values()].some(b => text(b) === 'racing remote'));
});

test('local edit between scan and download cannot be overwritten', async () => {
  const pc = new Local(), remote = new Remote(), state = fresh();
  pc.files.set('a.md', bytes('base')); await sync(pc, remote, state);
  await remote.put('a.md', bytes('remote'), 1);
  remote.report = async () => { remote.report = async () => {}; pc.files.set('a.md', bytes('typing')); };
  assert.equal((await sync(pc, remote, state)).errors.length, 1);
  assert.equal(text(pc.files.get('a.md')!), 'typing');
});

test('preview does not change local files, server content or baseline', async () => {
  const pc = new Local(), remote = new Remote(), state = fresh(); pc.files.set('a.md', bytes('new'));
  const before = JSON.stringify(state);
  assert.equal((await compare(pc, remote, state, false)).plans[0].action, 'upload');
  assert.equal(remote.files.size, 0); assert.equal(JSON.stringify(state), before);
});

test('hidden files and traversal are rejected; unusual safe names remain files', () => {
  for (const p of ['../a', 'a/../b', '/a', 'a//b', '.obsidian/x', 'a/.hidden', 'a\\b']) assert.equal(safePath(p), false);
  for (const p of ['__proto__', 'Заметки/тест.md', 'a b.md']) assert.equal(safePath(p), true);
  const baseline = Object.create(null);
  assert.equal(planSync(new Map([['__proto__', 'x']]), [], baseline, false)[0].action, 'upload');
});

test('conflict keeps the losing version once and never duplicates the winner', async () => {
  const pc = new Local(), phone = new Local(), remote = new Remote(), ps = fresh(), as = fresh();
  pc.files.set('note.md', bytes('base')); await sync(pc, remote, ps); await sync(phone, remote, as);
  pc.files.set('note.md', bytes('PC edit')); phone.files.set('note.md', bytes('phone edit'));
  await sync(pc, remote, ps); await sync(phone, remote, as);
  for (let i = 0; i < 3; i++) { await sync(pc, remote, ps); await sync(phone, remote, as); }
  const pcHash = hash(bytes('PC edit')), phoneHash = hash(bytes('phone edit'));
  const winner = pcHash > phoneHash ? 'PC edit' : 'phone edit';
  const loser = pcHash > phoneHash ? 'phone edit' : 'PC edit';
  const copy = conflictPath('note.md', pcHash > phoneHash ? phoneHash : pcHash);
  assert.deepEqual([...pc.files.keys()].sort(), ['note.md', copy].sort());
  assert.deepEqual([...phone.files.keys()].sort(), ['note.md', copy].sort());
  assert.equal(text(pc.files.get('note.md')!), winner);
  assert.equal(text(phone.files.get('note.md')!), winner);
  assert.equal(text(pc.files.get(copy)!), loser);
  assert.equal(text(phone.files.get(copy)!), loser);
  assert.equal(remote.files.size, 2);
  assert.equal((await sync(pc, remote, ps)).changed, 0);
  assert.equal((await sync(phone, remote, as)).changed, 0);
});

test('pending local deletion survives baseline loss and does not resurrect the file', async () => {
  const pc = new Local(), phone = new Local(), remote = new Remote(), ps = fresh(), as = fresh();
  pc.files.set('a.md', bytes('base')); pc.files.set('keep.md', bytes('keep'));
  await sync(pc, remote, ps); await sync(phone, remote, as);
  pc.files.delete('a.md');
  assert.equal((await sync(pc, remote, ps, false)).blocked, 1);
  assert.ok(ps.pendingDeletes!['a.md']);
  // Reconnect with a fresh baseline but the same pending deletion: the deleted file must not return.
  const restoredState: SyncState = { serverId: '', files: Object.create(null), pendingDeletes: { ...ps.pendingDeletes } };
  const again = await sync(pc, remote, restoredState, false);
  assert.equal(again.blocked, 1);
  assert.equal(pc.files.has('a.md'), false);
  assert.equal(await again.errors.length, 0);
  assert.ok(restoredState.pendingDeletes!['a.md']);
  // Recreating the file locally cancels the pending deletion.
  pc.files.set('a.md', bytes('base'));
  await sync(pc, remote, restoredState, false);
  assert.equal(remote.files.get('a.md')!.bytes !== null, true);
  assert.equal(restoredState.pendingDeletes!['a.md'], undefined);
  // Deleting again and enabling deletions removes the file from the server and the other device.
  pc.files.delete('a.md');
  assert.equal((await sync(pc, remote, restoredState, false)).blocked, 1);
  const applied = await sync(pc, remote, restoredState, true);
  assert.equal(applied.changed, 1);
  assert.equal(remote.files.get('a.md')!.bytes, null);
  assert.equal(restoredState.pendingDeletes!['a.md'], undefined);
  await sync(phone, remote, as);
  assert.equal(phone.files.has('a.md'), false);
});

test('pending deletion pauses instead of overwriting a note edited on another device', async () => {
  const pc = new Local(), phone = new Local(), remote = new Remote(), ps = fresh(), as = fresh();
  pc.files.set('a.md', bytes('base')); await sync(pc, remote, ps); await sync(phone, remote, as);
  pc.files.delete('a.md');
  await sync(pc, remote, ps, false);
  phone.files.set('a.md', bytes('changed')); await sync(phone, remote, as);
  const state: SyncState = { serverId: '', files: Object.create(null), pendingDeletes: { ...ps.pendingDeletes } };
  const result = await sync(pc, remote, state, false);
  assert.equal(result.errors.length, 1);
  assert.equal(remote.files.get('a.md')!.bytes!.byteLength > 0, true);
  assert.equal(pc.files.has('a.md'), false);
  assert.ok(state.pendingDeletes!['a.md']);
});
