import { App, Modal, Notice, Setting } from 'obsidian';
import QRCode from 'qrcode';
import jsQR from 'jsqr';
import { canonicalKey, keyWords } from './master-key';

export class KeyDisplay extends Modal {
  private active = false;
  constructor(app: App, private key: string, private save?: (key: string) => Promise<void>) { super(app); }
  async onOpen() {
    this.active = true;
    this.titleEl.setText('Мастер-ключ Noterune');
    this.contentEl.createEl('p', { text: 'Эти 24 слова и QR-код дают доступ к расшифровке заметок. Сохрани слова отдельно. Не отправляй их в Telegram, на сайт или в поддержку. Не используй фразу от криптокошелька.' });
    const words = keyWords(this.key);
    const list = this.contentEl.createEl('ol', { cls: 'noterune-key-words' });
    words.split(' ').forEach(word => list.createEl('li', { text: word }));
    const canvas = this.contentEl.createEl('canvas', { cls: 'noterune-key-qr' });
    try { await QRCode.toCanvas(canvas, words, { width: 300, margin: 4, errorCorrectionLevel: 'M' }); }
    catch { if (this.active) this.contentEl.createEl('p', { text: 'QR-код недоступен. Перенеси 24 слова вручную.' }); }
    if (!this.active) return;
    new Setting(this.contentEl).addButton(button => button.setButtonText('Скрыть').onClick(() => this.close()));
    if (this.save) new Setting(this.contentEl).addButton(button => button.setButtonText('Слова сохранены — использовать').setCta().onClick(async () => {
      button.setDisabled(true);
      try { await this.save!(canonicalKey(words)); this.close(); }
      catch (error) { new Notice(error instanceof Error ? error.message : 'Не удалось сохранить ключ'); button.setDisabled(false); }
    }));
  }
  onClose() { this.active = false; this.key = ''; this.contentEl.empty(); }
}

export class KeyImport extends Modal {
  private active = false;
  constructor(app: App, private save: (key: string) => Promise<void>) { super(app); }
  onOpen() {
    this.active = true;
    this.titleEl.setText('Восстановить мастер-ключ');
    this.contentEl.createEl('p', { text: 'Введи 24 английских слова по порядку или прочитай QR-код из изображения. Обработка выполняется только на устройстве. Старый ключ Base64 тоже поддерживается.' });
    const input = this.contentEl.createEl('textarea', { cls: 'noterune-key-input' });
    input.setAttribute('aria-label', '24 слова мастер-ключа'); input.spellcheck = false;
    input.autocomplete = 'off'; input.setAttribute('autocapitalize', 'none'); input.maxLength = 512;
    const file = this.contentEl.createEl('input'); file.type = 'file'; file.accept = 'image/*'; file.setAttribute('capture', 'environment'); file.hidden = true;
    new Setting(this.contentEl).addButton(button => button.setButtonText('QR из фото / камеры').onClick(() => file.click()));
    file.onchange = async () => {
      const selected = file.files?.[0]; if (!selected) return;
      if (selected.size > 15 * 1024 * 1024) { new Notice('Изображение должно быть меньше 15 МиБ'); return; }
      const url = URL.createObjectURL(selected);
      try {
        const img = new Image(); img.src = url; await img.decode();
        if (!this.active) return;
        const canvas = document.createElement('canvas'), scale = Math.min(1, 1600 / Math.max(img.width, img.height));
        canvas.width = Math.max(1, Math.round(img.width * scale)); canvas.height = Math.max(1, Math.round(img.height * scale));
        const ctx = canvas.getContext('2d')!; ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const code = jsQR(pixels.data, pixels.width, pixels.height);
        pixels.data.fill(0); canvas.width = 0;
        if (!code) throw new Error('QR-код не распознан. Попробуй более чёткое фото.');
        input.value = keyWords(code.data);
        new Notice('Ключ прочитан. Нажми «Сохранить ключ».');
      } catch (error) { new Notice(error instanceof Error ? error.message : 'Не удалось прочитать QR'); }
      finally { URL.revokeObjectURL(url); file.value = ''; }
    };
    new Setting(this.contentEl).addButton(button => button.setButtonText('Сохранить ключ').setCta().onClick(async () => {
      button.setDisabled(true);
      try { await this.save(canonicalKey(input.value)); input.value = ''; this.close(); }
      catch (error) { new Notice(error instanceof Error ? error.message : 'Не удалось сохранить ключ'); button.setDisabled(false); }
    }));
  }
  onClose() { this.active = false; this.contentEl.empty(); }
}
