import { App, Modal, Notice, Platform, Setting, requestUrl } from 'obsidian';
import { validateOrigin } from './remote';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export class Enrollment extends Modal {
  private claim = '';
  private sending = false;
  constructor(app: App, private origin: string, private connected: (url: string, token: string) => Promise<void>) {
    super(app);
    this.origin = origin.replace(/\/$/, '');
    validateOrigin(this.origin);
  }
  private async api(path: string, body: unknown): Promise<unknown> {
    const response = await requestUrl({ url: this.origin + path, method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), throw: false });
    if (response.status !== 200) {
      let message = `Ошибка подключения HTTP ${response.status}`;
      try {
        const payload: unknown = response.json as unknown;
        if (isRecord(payload) && typeof payload.error === 'string') message = payload.error;
      } catch { /* An HTML proxy error must not be rendered as markup. */ }
      throw new Error(message);
    }
    return response.json as unknown;
  }
  onOpen() {
    this.titleEl.setText('Подключить Bridge Sync');
    this.contentEl.createEl('p', { text: `Сервис: ${this.origin}` });
    this.contentEl.createEl('p', { text: 'В личном кабинете открой «Устройства → Подключить». Введи выданный код ниже. Пароль аккаунта плагину не нужен.' });
    const account = this.contentEl.createEl('p');
    account.appendText('Нет аккаунта? Зарегистрируйся на ');
    const link = account.createEl('a', { text: this.origin, href: this.origin });
    link.setAttr('target', '_blank'); link.setAttr('rel', 'noopener');
    account.appendText(' и создай код подключения в личном кабинете.');
    let code = '', name = Platform.isMobile ? 'Мой телефон' : 'Мой компьютер';
    new Setting(this.contentEl).setName('Имя этого устройства').addText(text => text.setValue(name).onChange(value => { name = value.trim(); }));
    new Setting(this.contentEl).setName('Одноразовый код').addText(text => {
      text.inputEl.autocomplete = 'off'; text.setPlaceholder('ABCD-EFGH-JKLM').onChange(value => { code = value.trim(); });
    });
    new Setting(this.contentEl).addButton(button => button.setButtonText('Запросить подключение').setCta().onClick(async () => {
      if (this.sending) return;
      if (!name || name.length > 64) { new Notice('Имя устройства: от 1 до 64 символов'); return; }
      this.sending = true; button.setDisabled(true);
      try {
        const response = await this.api('/api/enroll/start', { code, name, platform: Platform.isAndroidApp ? 'android' : Platform.isIosApp ? 'ios' : 'desktop' });
        if (!isRecord(response) || typeof response.claimToken !== 'string' || typeof response.verification !== 'string' || !/^\d{6}$/.test(response.verification)) throw new Error('Некорректный ответ сервера');
        this.claim = response.claimToken; this.confirmation(response.verification);
      } catch (error) { new Notice(error instanceof Error ? error.message : String(error), 10000); }
      finally { this.sending = false; button.setDisabled(false); }
    }));
  }
  private confirmation(verification: string) {
    this.contentEl.empty();
    this.contentEl.createEl('p', { text: 'Сверь число в личном кабинете и разреши доступ только если оно совпадает:' });
    this.contentEl.createEl('h2', { text: verification, cls: 'bridge-verification' });
    this.contentEl.createEl('p', { text: `Подтверждение выполняется на ${this.origin}. После этого нажми кнопку ниже. Если закрыть это окно, понадобится новый код.` });
    new Setting(this.contentEl).addButton(button => button.setButtonText('Завершить подключение').setCta().onClick(async () => {
      if (this.sending || !this.claim) return;
      this.sending = true; button.setDisabled(true);
      try {
        const result = await this.api('/api/enroll/poll', { claimToken: this.claim });
        if (!isRecord(result)) throw new Error('Некорректный ответ сервера');
        if (result.status === 'pending') { new Notice('Сначала подтверди устройство в личном кабинете.'); return; }
        if (result.status !== 'connected' || typeof result.token !== 'string' || result.token.length < 32) throw new Error('Некорректный ответ сервера');
        await this.connected(this.origin, result.token);
        this.claim = ''; new Notice('Устройство подключено. Начни со сравнения файлов.'); this.close();
      } catch (error) { new Notice(error instanceof Error ? error.message : String(error), 12000); }
      finally { this.sending = false; button.setDisabled(false); }
    }));
  }
  onClose() { this.claim = ''; this.contentEl.empty(); }
}
