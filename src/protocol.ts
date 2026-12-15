import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex } from '@noble/hashes/utils';

export type Digest = string | null;
export interface Entry { path: string; hash: Digest; rev: number; size: number; }
export interface Manifest { serverId: string; device: string; files: Entry[]; }
export interface Baseline { hash: Digest; rev: number; }
export interface SyncState { serverId: string; files: Record<string, Baseline>; pendingDeletes?: Record<string, Baseline>; }
export type Action = 'same' | 'upload' | 'download' | 'delete-local' | 'delete-remote' | 'conflict' | 'blocked-delete' | 'review-delete';
export interface Plan { path: string; local: Digest; remote: Entry; base?: Baseline; action: Action; }
export function hash(data: Uint8Array): string { return bytesToHex(sha256(data)); }
export function safePath(path: string): boolean {
  if (path.length === 0 || path.length > 1024) return false;
  for (let i = 0; i < path.length; i++) {
    const code = path.charCodeAt(i);
    if (path[i] === '\\' || code < 32 || code === 127) return false;
  }
  return path.split('/').every(part => !!part && !part.startsWith('.') && part !== '..');
}
export function planSync(local: Map<string, string>, remote: Entry[], baseline: Record<string, Baseline>, allowDeletes: boolean,
  pendingDeletes: Record<string, Baseline> = {}): Plan[] {
  const byPath = new Map(remote.map(entry => [entry.path, entry]));
  const paths = new Set([...local.keys(), ...byPath.keys(), ...Object.keys(baseline), ...Object.keys(pendingDeletes)]);
  return [...paths].sort().map(path => {
    if (!safePath(path)) throw new Error(`Недопустимый путь: ${path}`);
    const l = local.get(path) ?? null;
    const r = byPath.get(path) ?? { path, hash: null, rev: 0, size: 0 };
    const b = Object.prototype.hasOwnProperty.call(baseline, path) ? baseline[path] : undefined;
    const pending = Object.prototype.hasOwnProperty.call(pendingDeletes, path) ? pendingDeletes[path] : undefined;
    if (b && (!byPath.has(path) || r.rev < b.rev || (r.rev === b.rev && r.hash !== b.hash))) throw new Error('История сервера откатилась. Остановлено для защиты локальных файлов.');
    const bh = b?.hash ?? null;
    let action: Action;
    if (l === null && pending) {
      // A local deletion that was not yet sent to the server. Never download the old copy again.
      if (r.hash === null) action = 'same';
      else if (r.hash === pending.hash) action = allowDeletes ? 'delete-remote' : 'blocked-delete';
      else action = 'review-delete';
    } else if (l !== null && r.hash === null && r.rev > 0 && !b) action = 'review-delete';
    else if (l === r.hash) action = 'same';
    else if (l === bh) action = r.hash === null ? 'delete-local' : 'download';
    else if (r.hash === bh) action = l === null ? 'delete-remote' : 'upload';
    else action = 'conflict';
    if (action === 'conflict' && (l === null || r.hash === null)) action = 'review-delete';
    if (!allowDeletes && (action === 'delete-local' || action === 'delete-remote')) action = 'blocked-delete';
    return { path, local: l, remote: r, base: b, action };
  });
}

export function toBase64(bytes: Uint8Array): string {
  let result = '';
  for (let i = 0; i < bytes.length; i += 8192) result += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(result);
}
export function fromBase64(value: string): Uint8Array { return Uint8Array.from(atob(value), c => c.charCodeAt(0)); }
