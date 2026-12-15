import { App, Modal, Notice, Plugin, PluginSettingTab, Setting } from 'obsidian';
import { compare, synchronize } from './engine';
import { VaultStore } from './local';
import { Remote, validateOrigin } from './remote';
import { EncryptedRemote, generateKey, parseKey } from './encrypted';
import { KeyDisplay, KeyImport } from './key-modal';
import { Enrollment } from './enrollment';
import type { Baseline, Plan, SyncState } from './protocol';

interface Settings { encryptionKey: string; url: string; token: string; auto: boolean; allowDeletes: boolean; schema?: number; }
const defaults: Settings = { encryptionKey: '', url: '', token: '', auto: false, allowDeletes: true, schema: 2 };
const freshState = (pending?: Record<string, Baseline>): SyncState => ({ serverId: '', files: Object.create(null), pendingDeletes: Object.assign(Object.create(null), pending ?? {}) });
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const labels: Record<Plan['action'], string> = {
  'review-delete': 'Спорное удаление — требуется выбор', same: 'Совпадает', upload: 'На сервер ↑', download: 'На устройство ↓',
  'delete-local': 'В локальную корзину', 'delete-remote': 'Удалить на сервере',
  conflict: 'Конфликт — сохранить обе версии', 'blocked-delete': 'Удаление отключено'
};

export default class BridgeSync extends Plugin {
  settings: Settings = { ...defaults };
  state: SyncState = freshState();
  busy = false;
  private ready = false;
  private saveQueue: Promise<void> = Promise.resolve();
  private pendingTimer: number | undefined;
  private status!: HTMLElement;
  async onload() {
    const stored = await this.loadData();
    const storedSettings = stored?.settings as Partial<Settings> | undefined;
    this.settings = { ...defaults, ...storedSettings };
    const migrated = (storedSettings?.schema ?? 1) < 2;
    if (migrated) { this.settings.allowDeletes = true; this.settings.schema = 2; }
    if (!this.settings.url) {
      try {
        const directory = this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
        const host = JSON.parse(await this.app.vault.adapter.read(directory + '/bridge-host.json'));
        validateOrigin(host.serverUrl);
        this.settings.url = host.serverUrl;
      } catch { /* Generic packages have no preconfigured public host. */ }
    }
    this.state = stored?.state ?? freshState();
    this.state.files = Object.assign(Object.create(null), this.state.files);
    this.state.pendingDeletes = Object.assign(Object.create(null), this.state.pendingDeletes ?? {});
    if (migrated && storedSettings) await this.persist();
    this.status = this.addStatusBarItem();
    this.status.setText('Bridge: готов');
    this.addRibbonIcon('git-compare-arrows', 'Bridge Sync: сравнить файлы', () => void this.preview());
    this.addCommand({ id: 'compare', name: 'Сравнить файлы', callback: () => void this.preview() });
    this.addCommand({ id: 'sync', name: 'Синхронизировать', callback: () => void this.sync(true) });
    this.addSettingTab(new BridgeSettings(this.app, this));
    this.app.workspace.onLayoutReady(() => {
      this.ready = true;
      if (this.settings.auto) void this.sync(false);
    });
    this.registerInterval(window.setInterval(() => {
      if (this.ready && this.settings.auto) void this.sync(false);
    }, 60000));
    const changed = () => {
      if (!this.settings.auto || this.busy || !this.ready) return;
      window.clearTimeout(this.pendingTimer);
      this.pendingTimer = window.setTimeout(() => void this.sync(false), 4000);
    };
    for (const event of ['create', 'modify', 'delete', 'rename'] as const)
      this.registerEvent(this.app.vault.on(event as 'create', changed));
    this.register(() => window.clearTimeout(this.pendingTimer));
  }
  persist(): Promise<void> {
    const data = JSON.parse(JSON.stringify({ settings: this.settings, state: this.state }));
    this.saveQueue = this.saveQueue.catch(() => {}).then(() => this.saveData(data));
    return this.saveQueue;
  }
  private remote(): EncryptedRemote { return new EncryptedRemote(new Remote(this.settings.url, this.settings.token), this.settings.encryptionKey); }
  async preview() {
    if (!this.ready) { new Notice('Хранилище ещё загружается'); return; }
    if (this.busy) { new Notice('Дождись текущей операции'); return; }
    this.busy = true;
    this.status.setText('Bridge: сравнение…');
    try {
      const remote = this.remote();
      const { plans } = await compare(new VaultStore(this.app), remote, this.state, this.settings.allowDeletes);
      new Comparison(this.app, this, plans).open();
      this.status.setText('Bridge: сравнение готово');
    } catch (error) { this.failed(error); }
    finally { this.busy = false; }
  }
  async sync(interactive: boolean, firstApproved = false) {
    if (!this.state.serverId && !firstApproved) {
      this.settings.auto = false;
      await this.persist();
      if (interactive) await this.preview();
      else new Notice('Первое подключение: открой сравнение и проверь объединение файлов. Автосинхронизация отключена.', 12000);
      return;
    }
    if (!this.ready || this.busy) return;
    this.busy = true;
    this.status.setText('Bridge: синхронизация…');
    try {
      const result = await synchronize(new VaultStore(this.app), this.remote(), this.state,
        this.settings.allowDeletes, () => this.persist());
      const text = `Изменений: ${result.changed}; конфликтов: ${result.conflicts}; отложенных удалений: ${result.blocked}; ошибок: ${result.errors.length}`;
      this.status.setText(result.errors.length ? 'Bridge: нужна проверка' : 'Bridge: ' + new Date().toLocaleTimeString());
      if (interactive || result.errors.length || result.conflicts || result.blocked) new Notice(text, 10000);
      if (result.errors.length) { this.settings.auto = false; await this.persist(); }
      if (interactive && result.errors.length) new Report(this.app, result.errors).open();
    } catch (error) { this.failed(error); }
    finally { this.busy = false; }
  }
  private failed(error: unknown) {
    this.status.setText('Bridge: ошибка');
    new Notice('Bridge Sync: ' + errorText(error), 12000);
  }
}

class Comparison extends Modal {
  constructor(app: App, private plugin: BridgeSync, private plans: Plan[]) { super(app); }
  onOpen() {
    this.titleEl.setText('Bridge Sync — сравнение');
    this.contentEl.createEl('p', { text: 'Сравнение не меняет заметки. Имена и содержимое файлов передаются только в зашифрованном виде. Перед синхронизацией состояние будет проверено заново.' });
    if (!this.plugin.state.serverId) this.contentEl.createEl('p', { text: 'ПЕРВОЕ ПОДКЛЮЧЕНИЕ: файлы этого хранилища и сервера будут объединены. Отсутствие заметки здесь ещё не означает её удаление. Для нового телефона или ноутбука рекомендуется пустое хранилище. Проверь список перед подтверждением.' });
    if (!this.plugin.settings.allowDeletes) {
      this.contentEl.createEl('p', { text: 'ВНИМАНИЕ: передача удалений выключена. Если удалить заметку только на этом устройстве, её копия останется на сервере и других устройствах.' });
      new Setting(this.contentEl).setName('Передавать удаления между устройствами').setDesc('Включение учтёт также ранее отложенные удаления. Сначала будет показан новый список; файлы пока не меняются.').addButton(button => button.setButtonText('Включить и пересмотреть список').onClick(async () => {
        if (this.plugin.busy) return;
        this.plugin.settings.allowDeletes = true; await this.plugin.persist(); this.close(); await this.plugin.preview();
      }));
    }
    const changed = this.plans.filter(p => p.action !== 'same');
    this.contentEl.createEl('p', { text: `${this.plans.length - changed.length} совпадают, ${changed.length} требуют действий.` });
    const scroll = this.contentEl.createDiv({ cls: 'bridge-sync-scroll' });
    const table = scroll.createEl('table', { cls: 'bridge-sync-table' });
    const head = table.createEl('tr');
    ['Файл', 'Это устройство', 'Сервер', 'Действие'].forEach(text => head.createEl('th', { text }));
    for (const plan of changed) {
      const row = table.createEl('tr');
      const cell = row.createEl('td');
      if (plan.local !== null) {
        const link = cell.createEl('a', { text: plan.path, href: '#' });
        link.onclick = event => { event.preventDefault(); void this.app.workspace.openLinkText(plan.path, '', true); };
      } else cell.setText(plan.path);
      row.createEl('td', { text: plan.local?.slice(0, 10) ?? 'Нет файла' });
      row.createEl('td', { text: plan.remote.hash?.slice(0, 10) ?? 'Нет файла' });
      row.createEl('td', { text: labels[plan.action] });
    }
    new Setting(this.contentEl).addButton(button => button.setButtonText(this.plugin.state.serverId ? 'Синхронизировать' : 'Подтверждаю объединение файлов').setCta().onClick(() => {
      this.close(); void this.plugin.sync(true, true);
    }));
  }
  onClose() { this.contentEl.empty(); }
}

class Report extends Modal {
  constructor(app: App, private errors: string[]) { super(app); }
  onOpen() {
    this.titleEl.setText('Требуется проверка');
    this.contentEl.createEl('p', { text: 'Эти операции не завершены. Исправь причину и повтори сравнение.' });
    const list = this.contentEl.createEl('ul');
    for (const error of this.errors) list.createEl('li', { text: error });
  }
}

class BridgeSettings extends PluginSettingTab {
  constructor(app: App, private plugin: BridgeSync) { super(app, plugin); }
  display() {
    const { containerEl: el, plugin } = this;
    el.empty();
    new Setting(el).setName('Bridge Sync').setHeading();
    el.createEl('p', { text: 'Подключи это устройство к аккаунту Bridge. Каждое устройство получает отдельный ключ, который можно отозвать в личном кабинете. Не копируй data.json между устройствами.' });
    new Setting(el).setName('Мастер-ключ: 24 слова').setDesc('Один ключ для всех устройств. Слова и QR-код создаются локально. Ключ хранится в настройках плагина и доступен программам с доступом к этим файлам.').addButton(button => button.setButtonText('Ввести слова / QR').onClick(() => {
      if (plugin.busy) { new Notice('Дождись завершения операции'); return; }
      new KeyImport(this.app, async key => {
        if (plugin.busy) throw new Error('Дождись завершения операции');
        plugin.settings.encryptionKey = key; plugin.settings.auto = false;
        await plugin.persist(); this.display(); new Notice('Ключ сохранён. Сначала выполни сравнение.');
      }).open();
    })).addButton(button => button.setButtonText('Показать слова и QR').setDisabled(!plugin.settings.encryptionKey).onClick(() => {
      try { parseKey(plugin.settings.encryptionKey); new KeyDisplay(this.app, plugin.settings.encryptionKey).open(); }
      catch (error) { new Notice(errorText(error)); }
    }));
    new Setting(el).setName('Первое устройство').setDesc('Создай новую фразу только для пустого хранилища. Для остальных устройств используй те же слова или QR-код.').addButton(button => button.setButtonText('Создать 24 слова').setDisabled(!!plugin.settings.encryptionKey).onClick(() => {
      if (plugin.busy || plugin.settings.encryptionKey) return;
      new KeyDisplay(this.app, generateKey(), async key => {
        if (plugin.busy || plugin.settings.encryptionKey) throw new Error('Ключ уже установлен или идёт операция');
        plugin.settings.encryptionKey = key; plugin.settings.auto = false;
        await plugin.persist(); this.display();
      }).open();
    }));
    let url = plugin.settings.url, token = plugin.settings.token;
    new Setting(el).setName('Адрес сервера').addText(text => text.setPlaceholder('https://notes.example.com').setValue(url).onChange(value => { url = value.trim().replace(/\/$/, ''); }));
    new Setting(el).setName(plugin.settings.token ? 'Подключить заново' : 'Подключить устройство').setDesc('Создай одноразовый код во вкладке «Устройства» на сайте сервиса. Пароль аккаунта сюда вводить не нужно.').addButton(button => button.setButtonText('Ввести код').setCta().onClick(() => {
      if (plugin.busy) { new Notice('Дождись завершения синхронизации'); return; }
      try {
        new Enrollment(this.app, url, async (origin, key) => {
          if (plugin.busy) throw new Error('Дождись текущей синхронизации и подключи устройство заново.');
          const pending = plugin.settings.url && origin === plugin.settings.url ? plugin.state.pendingDeletes : undefined;
          plugin.settings.url = origin; plugin.settings.token = key; plugin.settings.auto = false;
          plugin.state = freshState(pending); await plugin.persist(); this.display();
        }).open();
      } catch (error) { new Notice(errorText(error)); }
    }));
    const advanced = el.createEl('details'); advanced.createEl('summary', { text: 'Ручное подключение (дополнительно)' });
    new Setting(advanced).setName('Ключ этого устройства').addText(text => {
      text.inputEl.type = 'password';
      text.setValue(token).onChange(value => { token = value.trim(); });
    });
    new Setting(advanced).setName('Сохранить подключение').setDesc('При смене адреса или ключа сравнение начнётся заново: существующие разные версии будут сохранены как конфликты.').addButton(button => button.setButtonText('Сохранить').onClick(async () => {
      if (plugin.busy) { new Notice('Дождись завершения операции'); return; }
      try {
        new Remote(url, token);
        if (url !== plugin.settings.url) { plugin.state = freshState(); plugin.settings.auto = false; }
        else if (token !== plugin.settings.token) { plugin.state = freshState(plugin.state.pendingDeletes); plugin.settings.auto = false; }
        plugin.settings.url = url; plugin.settings.token = token;
        await plugin.persist(); new Notice('Подключение сохранено'); this.display();
      } catch (error) { new Notice(errorText(error)); }
    }));
    new Setting(el).setName('Автосинхронизация').setDesc('При открытии, спустя 4 секунды после изменения и раз в минуту. Работает, пока Obsidian активен. Сначала проверь ручную синхронизацию.').addToggle(toggle => toggle.setValue(plugin.settings.auto).onChange(async value => {
      plugin.settings.auto = value; await plugin.persist();
    }));
    new Setting(el).setName('Передавать удаления').setDesc('Включено по умолчанию. Удалённые файлы уходят в .trash на устройствах; на сервере запись удаляется без архива. Отложенные удаления применяются после повторного сравнения.').addToggle(toggle => toggle.setValue(plugin.settings.allowDeletes).onChange(async value => {
      if (plugin.busy) { toggle.setValue(plugin.settings.allowDeletes); new Notice('Дождись завершения операции'); return; }
      plugin.settings.allowDeletes = value; await plugin.persist();
    }));
    new Setting(el).setName('Сравнить устройства').addButton(button => button.setButtonText('Сравнить').onClick(() => void plugin.preview()));
    el.createEl('p', { text: 'Заметки и вложения до 16 МиБ. Скрытые папки, настройки, плагины и корзина не синхронизируются. Обновление существующего вложения создаёт отдельную копию для ручного выбора. Сквозное шифрование AES-256-GCM. Сервер видит размеры, время обмена и устройства. Максимальный исходный файл — немного меньше 12 МиБ. Старое незашифрованное хранилище требует отдельной миграции.' });
  }
}
