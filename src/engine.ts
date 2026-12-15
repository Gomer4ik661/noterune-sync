import { hash, planSync, type Entry, type Manifest, type Plan, type SyncState } from './protocol';
const emptyRecord = <T>(): Record<string, T> => Object.create(null) as unknown as Record<string, T>;

export interface LocalStore {
  scan(): Promise<Map<string, string>>;
  read(path: string): Promise<Uint8Array | null>;
  writeChecked(path: string, bytes: Uint8Array, expected: string | null): Promise<void>;
  removeChecked(path: string, expected: string): Promise<void>;
}
export interface RemoteStore {
  manifest(): Promise<Manifest>;
  read(path: string): Promise<{ bytes: Uint8Array; rev: number; hash: string }>;
  put(path: string, bytes: Uint8Array | null, expectedRev: number): Promise<Entry>;
  report(files: Map<string, string>): Promise<void>;
}
export interface Result { changed: number; conflicts: number; blocked: number; errors: string[]; }

export function checkServer(state: SyncState, manifest: Manifest): void {
  if (state.serverId && state.serverId !== manifest.serverId)
    throw new Error('Это другой или пересозданный сервер. Синхронизация остановлена; восстанови исходную базу или настрой новое подключение.');
}

export async function compare(local: LocalStore, remote: RemoteStore, state: SyncState, allowDeletes: boolean) {
  const manifest = await remote.manifest();
  checkServer(state, manifest);
  const inventory = await local.scan();
  const plans = planSync(inventory, manifest.files, state.files, allowDeletes, state.pendingDeletes ?? {});
  await remote.report(inventory);
  return { plans, manifest };
}

export function conflictPath(path: string, digest: string): string {
  const slash = path.lastIndexOf('/'), dot = path.lastIndexOf('.');
  const split = dot > slash ? dot : path.length;
  return `${path.slice(0, split)} (conflict-${digest.slice(0, 16)})${path.slice(split)}`;
}

export async function synchronize(local: LocalStore, remote: RemoteStore, state: SyncState,
  allowDeletes: boolean, save: () => Promise<void>): Promise<Result> {
  const { plans, manifest } = await compare(local, remote, state, allowDeletes);
  state.serverId = manifest.serverId;
  const pending: Record<string, { hash: string | null; rev: number }> = state.pendingDeletes ?? emptyRecord<{ hash: string | null; rev: number }>();
  if (!state.pendingDeletes) state.pendingDeletes = pending;
  await save();
  const result: Result = { changed: 0, conflicts: 0, blocked: 0, errors: [] };
  const remoteIndex = new Map(manifest.files.map(entry => [entry.path, entry]));
  const touched = new Set<string>();
  const clearPending = async (path: string) => {
    if (!Object.prototype.hasOwnProperty.call(pending, path)) return;
    delete pending[path];
    await save();
  };
  const adopt = async (entry: Entry) => {
    const previous = state.files[entry.path];
    if (previous?.hash === entry.hash && previous?.rev === entry.rev) return;
    // rev=0 means neither side has ever contained this path.
    if (entry.rev > 0) state.files[entry.path] = { hash: entry.hash, rev: entry.rev };
    await save();
  };
  const put = async (path: string, bytes: Uint8Array | null, expectedRev: number) => {
    const entry = await remote.put(path, bytes, expectedRev);
    if (entry.rev > 0) remoteIndex.set(entry.path, entry);
    return entry;
  };
  const readLocal = async (p: Plan) => {
    const bytes = await local.read(p.path);
    if ((bytes === null ? null : hash(bytes)) !== p.local) throw new Error('Файл изменился во время синхронизации; повтори её');
    return bytes;
  };
  const readRemote = async (p: Plan) => {
    const file = await remote.read(p.path);
    if (file.rev !== p.remote.rev || file.hash !== p.remote.hash || hash(file.bytes) !== file.hash)
      throw new Error('Версия на сервере изменилась или повреждена; повтори сравнение');
    return file.bytes;
  };
  const ensureConflictCopy = async (sibling: string, loserHash: string, loserBytes: Uint8Array) => {
    let other = remoteIndex.get(sibling);
    if (other === undefined) {
      // The copy may have been created by another device since the manifest was read.
      const current = await remote.manifest();
      for (const entry of current.files) remoteIndex.set(entry.path, entry);
      other = remoteIndex.get(sibling);
    }
    let saved: Entry;
    if (other?.hash === loserHash) saved = other;
    else {
      if (other && other.hash !== null) throw new Error(`Имя конфликтной копии занято: ${sibling}`);
      saved = await put(sibling, loserBytes, other?.rev ?? 0);
    }
    const existing = await local.read(sibling);
    if (existing && hash(existing) !== loserHash) throw new Error(`Локальная конфликтная копия изменена: ${sibling}`);
    if (existing === null) await local.writeChecked(sibling, loserBytes, null);
    await adopt(saved);
    touched.add(sibling);
  };
  for (const p of plans) {
    if (touched.has(p.path)) continue;
    try {
      if (p.local !== null) await clearPending(p.path);
      switch (p.action) {
        case 'review-delete':
          result.errors.push(`${p.path}: удаление конфликтует с имеющейся копией. Автоматическое восстановление остановлено. Выбери нужную версию вручную и повтори сравнение.`);
          break;
        case 'same':
          await adopt(p.remote);
          if (p.local === null) await clearPending(p.path);
          break;
        case 'blocked-delete':
          if (p.local === null && p.remote.hash !== null && p.base?.hash === p.remote.hash) {
            pending[p.path] = { hash: p.remote.hash, rev: p.remote.rev };
            await save();
          }
          result.blocked++;
          break;
        case 'upload':
        case 'delete-remote': {
          const bytes = await readLocal(p);
          await adopt(await put(p.path, bytes, p.remote.rev));
          if (p.action === 'delete-remote') await clearPending(p.path);
          result.changed++; break;
        }
        case 'download': {
          await local.writeChecked(p.path, await readRemote(p), p.local);
          await adopt(p.remote); result.changed++; break;
        }
        case 'delete-local': {
          await local.removeChecked(p.path, p.local!);
          await adopt(p.remote); result.changed++; break;
        }
        case 'conflict': {
          result.conflicts++;
          {
            if (p.local === null || p.remote.hash === null) throw new Error('Требуется выбор для спорного удаления');
            // Deterministic winner: the same content wins on every device, so only the
            // losing version is preserved once and the winner is never duplicated.
            const localWins = p.local > p.remote.hash;
            const winnerHash = localWins ? p.local : p.remote.hash;
            const loserHash = localWins ? p.remote.hash : p.local;
            const sibling = conflictPath(p.path, loserHash);
            if (localWins) {
              const remoteBytes = await readRemote(p);
              if (hash(remoteBytes) !== loserHash) throw new Error('Версия на сервере изменилась; повтори сравнение');
              await ensureConflictCopy(sibling, loserHash, remoteBytes);
              const localBytes = await readLocal(p);
              if (hash(localBytes!) !== winnerHash) throw new Error('Файл изменился во время синхронизации; повтори её');
              await adopt(await put(p.path, localBytes, p.remote.rev));
            } else {
              const localBytes = await readLocal(p);
              if (hash(localBytes!) !== loserHash) throw new Error('Файл изменился во время синхронизации; повтори её');
              await ensureConflictCopy(sibling, loserHash, localBytes!);
              const winner = await readRemote(p);
              if (hash(winner) !== winnerHash) throw new Error('Версия на сервере изменилась или повреждена; повтори сравнение');
              await local.writeChecked(p.path, winner, p.local);
              await adopt(p.remote);
            }
          }
          result.changed++; break;
        }
      }
    } catch (error) {
      result.errors.push(`${p.path}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  await remote.report(await local.scan());
  return result;
}
