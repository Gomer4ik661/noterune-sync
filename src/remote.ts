import { requestUrl } from 'obsidian';
import type { RemoteStore } from './engine';
import { fromBase64, toBase64, safePath, type Entry, type Manifest } from './protocol';

export interface DeviceInventory { id: string; name?: string; seen: number; files: { path: string; hash: string }[]; }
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
  private async api(path: string, method = 'GET', body?: unknown): Promise<any> {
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
    return response.json;
  }
  async manifest(): Promise<Manifest> {
    const data = await this.api('/v1/manifest');
    if (typeof data.serverId !== 'string' || !data.serverId || !Array.isArray(data.files)
      || typeof data.device !== 'string') throw new Error('Некорректный ответ сервера');
    const seen = new Set<string>();
    for (const entry of data.files) {
      if (!safePath(entry.path) || seen.has(entry.path) || !Number.isSafeInteger(entry.rev) || entry.rev < 1
        || (entry.hash !== null && !/^[a-f0-9]{64}$/.test(entry.hash))
        || !Number.isSafeInteger(entry.size) || entry.size < 0 || entry.size > 16 * 1024 * 1024)
        throw new Error('Некорректный список файлов сервера');
      seen.add(entry.path);
    }
    return data;
  }
  async read(path: string) {
    const data = await this.api('/v1/file?path=' + encodeURIComponent(path));
    return { bytes: fromBase64(data.content), rev: data.rev as number, hash: data.hash as string };
  }
  async put(path: string, bytes: Uint8Array | null, expectedRev: number): Promise<Entry> {
    return this.api('/v1/file', 'PUT', { path, expectedRev, content: bytes === null ? null : toBase64(bytes) });
  }
  async report(files: Map<string, string>): Promise<void> {
    await this.api('/v1/inventory', 'POST', { files: [...files].map(([path, hash]) => ({ path, hash })) });
  }
  async devices(): Promise<DeviceInventory[]> { return (await this.api('/v1/devices')).devices; }
}
