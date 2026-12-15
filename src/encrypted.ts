import { hmac } from '@noble/hashes/hmac';
import { sha256 } from '@noble/hashes/sha2';
import { bytesToHex } from '@noble/hashes/utils';
import { fromBase64, toBase64, hash, safePath, type Entry, type Manifest } from './protocol';
import type { RemoteStore } from './engine';

const encoder = new TextEncoder();
const prefix = 'e2ee-v1/';
export { newMasterKey as generateKey, parseMasterKey as parseKey } from './master-key';
import { parseMasterKey as parseKey } from './master-key';
// Independent domain-separated subkeys. The master key never leaves this adapter.
export class EncryptedRemote implements RemoteStore {
  private encryption: Promise<CryptoKey>;
  private names: Uint8Array;
  constructor(private transport: RemoteStore, key: string) {
    const master = parseKey(key);
    this.names = hmac(sha256, master, encoder.encode('bridge/e2ee/v1/names'));
    this.encryption = crypto.subtle.importKey('raw', new Uint8Array(hmac(sha256, master,
      encoder.encode('bridge/e2ee/v1/content'))), 'AES-GCM', false, ['encrypt', 'decrypt']);
  }
  private id(path: string): string {
    if (!safePath(path)) throw new Error('Недопустимый путь');
    return prefix + bytesToHex(hmac(sha256, this.names, encoder.encode(path)));
  }
  private async decode(id: string, bytes: Uint8Array): Promise<{ path: string; bytes: Uint8Array | null }> {
    if (!/^e2ee-v1\/[a-f0-9]{64}$/.test(id) || bytes.length < 29 || bytes[0] !== 1)
      throw new Error('Обнаружены незашифрованные или неподдерживаемые данные. Нужна отдельная миграция.');
    try {
      const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: new Uint8Array(bytes.slice(1, 13)),
        additionalData: encoder.encode(id), tagLength: 128 }, await this.encryption, new Uint8Array(bytes.slice(13)));
      const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plain));
      if (typeof parsed !== 'object' || parsed === null) throw new Error();
      const value = parsed as Record<string, unknown>;
      if (typeof value.path !== 'string' || this.id(value.path) !== id
        || !(value.content === null || typeof value.content === 'string')) throw new Error();
      return { path: value.path, bytes: value.content === null ? null : fromBase64(value.content) };
    } catch { throw new Error('Не удалось проверить шифротекст: неверный ключ или повреждение данных.'); }
  }
  async manifest(): Promise<Manifest> {
    const manifest = await this.transport.manifest();
    const files: Entry[] = [];
    for (const entry of manifest.files) {
      // Deletions are encrypted authenticated records, never bare server tombstones.
      if (entry.hash === null) throw new Error('Неаутентифицированное удаление на сервере. Синхронизация остановлена.');
      const file = await this.transport.read(entry.path);
      if (file.rev !== entry.rev || hash(file.bytes) !== entry.hash) throw new Error('Список файлов изменился; повтори сравнение.');
      const decoded = await this.decode(entry.path, file.bytes);
      files.push({ path: decoded.path, rev: entry.rev, hash: decoded.bytes === null ? null : hash(decoded.bytes), size: decoded.bytes?.length ?? 0 });
    }
    return { ...manifest, files };
  }
  async read(path: string) {
    const file = await this.transport.read(this.id(path));
    const decoded = await this.decode(this.id(path), file.bytes);
    if (decoded.bytes === null) throw new Error('Файл удалён; повтори сравнение.');
    return { bytes: decoded.bytes, rev: file.rev, hash: hash(decoded.bytes) };
  }
  async put(path: string, bytes: Uint8Array | null, expectedRev: number): Promise<Entry> {
    const id = this.id(path), nonce = crypto.getRandomValues(new Uint8Array(12));
    const plain = encoder.encode(JSON.stringify({ path, content: bytes === null ? null : toBase64(bytes) }));
    const encrypted = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce,
      additionalData: encoder.encode(id), tagLength: 128 }, await this.encryption, plain));
    const payload = new Uint8Array(13 + encrypted.length);
    payload[0] = 1; payload.set(nonce, 1); payload.set(encrypted, 13);
    if (payload.length > 16 * 1024 * 1024) throw new Error('Зашифрованный файл превышает 16 МиБ (исходный файл должен быть меньше 12 МиБ).');
    const entry = await this.transport.put(id, payload, expectedRev);
    return { path, rev: entry.rev, hash: bytes === null ? null : hash(bytes), size: bytes?.length ?? 0 };
  }
  async report(_files: Map<string, string>): Promise<void> {
    // Clear legacy inventories; plaintext paths and hashes must not be published.
    await this.transport.report(new Map());
  }
}
