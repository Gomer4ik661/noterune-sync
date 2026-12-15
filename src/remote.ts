import { requestUrl } from 'obsidian';
import type { RemoteStore } from './engine';
import { fromBase64, toBase64, safePath, type Entry, type Manifest } from './protocol';

export const DEFAULT_SERVER = 'https://noterune.nevop.site';
export interface DeviceInventory { id: string; name?: string; seen: number; files: { path: string; hash: string }[]; }
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
export function validateOrigin(url: string): void {
    const parsed = new URL(url);
    const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname);
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback))
      throw new Error('Для сервера нужен HTTPS. HTTP разрешён только для localhost.');
    if (parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== '/')
      throw new Error('Укажи адрес вида https://notes.example.com, без пути и пароля.');
}
export class Remote implements RemoteStore {
  constructor(readonly url: string, readonly token: string) {
    validateOrigin(url);
    if (token.length < 32) throw new Error('Подключи устройство по одноразовому коду из личного кабинета.');
  }
  private async api(path: string, method = 'GET', body?: unknown): Promise<unknown> {
    const response = await requestUrl({ url: this.url.replace(/\/$/, '') + path, method,
      headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), throw: false });
    if (response.status !== 200) {
      const messages: Record<number, string> = {
        401: 'Неверный или отозванный ключ устройства', 409: 'Данные изменились на сервере; повтори сравнение',
        413: 'Превышен лимит файла (16 МиБ) или хранилища', 404: 'Файл или API не найден'
      };
      throw new Error(messages[response.status] ?? `Ошибка сервера HTTP ${response.status}`);
    }
    return response.json as unknown;
  }
  async manifest(): Promise<Manifest> {
    const data = await this.api('/v1/manifest');
    if (!isRecord(data) || typeof data.serverId !== 'string' || !data.serverId
      || typeof data.device !== 'string' || !Array.isArray(data.files)) throw new Error('Некорректный ответ сервера');
    const seen = new Set<string>();
    const files: Entry[] = [];
    for (const item of data.files) {
      if (!isRecord(item) || typeof item.path !== 'string' || !safePath(item.path) || seen.has(item.path)
        || typeof item.rev !== 'number' || !Number.isSafeInteger(item.rev) || item.rev < 1
        || !(item.hash === null || (typeof item.hash === 'string' && /^[a-f0-9]{64}$/.test(item.hash)))
        || typeof item.size !== 'number' || !Number.isSafeInteger(item.size) || item.size < 0 || item.size > 16 * 1024 * 1024)
        throw new Error('Некорректный список файлов сервера');
      seen.add(item.path);
      const fileHash: string | null = item.hash === null ? null : typeof item.hash === 'string' ? item.hash : '';
      files.push({ path: item.path, rev: item.rev, hash: fileHash, size: item.size });
    }
    return { serverId: data.serverId, device: data.device, files };
  }
  async read(path: string) {
    const data = await this.api('/v1/file?path=' + encodeURIComponent(path));
    if (!isRecord(data) || typeof data.content !== 'string' || typeof data.rev !== 'number' || typeof data.hash !== 'string')
      throw new Error('Некорректный ответ сервера');
    return { bytes: fromBase64(data.content), rev: data.rev, hash: data.hash };
  }
  async put(path: string, bytes: Uint8Array | null, expectedRev: number): Promise<Entry> {
    const data = await this.api('/v1/file', 'PUT', { path, expectedRev, content: bytes === null ? null : toBase64(bytes) });
    if (!isRecord(data) || typeof data.path !== 'string' || typeof data.rev !== 'number'
      || !(data.hash === null || typeof data.hash === 'string') || typeof data.size !== 'number')
      throw new Error('Некорректный ответ сервера');
    const fileHash: string | null = data.hash === null ? null : typeof data.hash === 'string' ? data.hash : '';
    return { path: data.path, rev: data.rev, hash: fileHash, size: data.size };
  }
  async report(files: Map<string, string>): Promise<void> {
    await this.api('/v1/inventory', 'POST', { files: [...files].map(([path, hash]) => ({ path, hash })) });
  }
  async devices(): Promise<DeviceInventory[]> {
    const data = await this.api('/v1/devices');
    if (!isRecord(data) || !Array.isArray(data.devices)) throw new Error('Некорректный ответ сервера');
    const result: DeviceInventory[] = [];
    for (const item of data.devices) {
      if (!isRecord(item) || typeof item.id !== 'string' || typeof item.seen !== 'number' || !Array.isArray(item.files)) continue;
      const files: { path: string; hash: string }[] = [];
      for (const file of item.files) {
        if (isRecord(file) && typeof file.path === 'string' && typeof file.hash === 'string') files.push({ path: file.path, hash: file.hash });
      }
      const name = typeof item.name === 'string' ? item.name : undefined;
      result.push({ id: item.id, ...(name === undefined ? {} : { name }), seen: item.seen, files });
    }
    return result;
  }
}
