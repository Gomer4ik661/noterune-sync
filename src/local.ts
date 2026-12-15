import { App, TFile, normalizePath } from 'obsidian';
import type { LocalStore } from './engine';
import { conflictPath } from './engine';
import { hash, safePath } from './protocol';

const MAX_FILE = 16 * 1024 * 1024;
export class VaultStore implements LocalStore {
  constructor(private app: App) {}
  private allowed(path: string) {
    const config = this.app.vault.configDir;
    return safePath(path) && path !== config && !path.startsWith(config + '/');
  }
  private validate(path: string) { if (!this.allowed(path)) throw new Error(`Недоступный путь: ${path}`); }
  async scan(): Promise<Map<string, string>> {
    const result = new Map<string, string>();
    // Fail the whole scan on unreadable/oversized files; never infer deletion from a skipped read.
    for (const file of this.app.vault.getFiles()) {
      if (!this.allowed(file.path)) continue;
      if (file.stat.size > MAX_FILE) throw new Error(`${file.path}: файл больше 16 МиБ. Синхронизация остановлена.`);
      const data = await this.read(file.path);
      if (data === null) throw new Error('Список файлов изменился во время сканирования. Повтори сравнение.');
      result.set(file.path, hash(data));
    }
    if (result.size > 10000) throw new Error('В первой версии поддерживается до 10 000 файлов.');
    return result;
  }
  async read(path: string): Promise<Uint8Array | null> {
    this.validate(path);
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!file) {
      if (await this.app.vault.adapter.exists(path)) throw new Error(`${path}: файл ещё не проиндексирован, повтори позже`);
      return null;
    }
    if (!(file instanceof TFile)) throw new Error(`${path}: путь занят папкой`);
    if (file.stat.size > MAX_FILE) throw new Error(`${path}: файл больше 16 МиБ`);
    return new Uint8Array(await this.app.vault.readBinary(file));
  }
  private async parents(path: string) {
    const parts = path.split('/');
    for (let i = 1; i < parts.length; i++) {
      const parent = normalizePath(parts.slice(0, i).join('/'));
      const item = this.app.vault.getAbstractFileByPath(parent);
      if (item instanceof TFile) throw new Error(`${parent}: вместо папки существует файл`);
      if (!item) await this.app.vault.createFolder(parent);
    }
  }
  async writeChecked(path: string, bytes: Uint8Array, expected: string | null): Promise<void> {
    this.validate(path);
    if (bytes.length > MAX_FILE) throw new Error('Файл больше 16 МиБ');
    const current = await this.read(path);
    if ((current === null ? null : hash(current)) !== expected) throw new Error('Локальный файл изменился, повтори сравнение');
    await this.parents(path);
    const file = this.app.vault.getAbstractFileByPath(path);
    if (expected === null) {
      if (file) throw new Error('Локальный файл появился во время загрузки');
      await this.app.vault.createBinary(path, bytes.slice().buffer);
    } else if (file instanceof TFile && file.extension.toLowerCase() === 'md') {
      // process provides the synchronous read/modify transaction recommended by Obsidian.
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
      await this.app.vault.process(file, previous => {
        if (hash(new TextEncoder().encode(previous)) !== expected)
          throw new Error('Заметка изменена во время синхронизации; повтори её');
        return text;
      });
    } else {
      // Vault has no binary compare-and-swap API. Keep both versions instead of risking an editor race.
      const copy = conflictPath(path, hash(bytes));
      const existing = await this.read(copy);
      if (existing === null) await this.writeChecked(copy, bytes, null);
      else if (hash(existing) !== hash(bytes)) throw new Error(`Конфликтная копия уже изменена: ${copy}`);
      throw new Error(`Обновлённое вложение сохранено как «${copy}». Выбери нужную версию вручную; оригинал сохранён.`);
    }
  }
  async removeChecked(path: string, expected: string): Promise<void> {
    const bytes = await this.read(path);
    if (bytes === null || hash(bytes) !== expected) throw new Error('Файл изменился перед удалением');
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) throw new Error('Файл изменился перед удалением');
    // Respect Obsidian's configured file deletion preference; never permanently delete locally.
    await this.app.fileManager.trashFile(file);
  }
}
