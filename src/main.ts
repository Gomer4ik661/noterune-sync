import { App, Modal, Notice, Plugin, PluginSettingTab, Setting, type SettingDefinitionItem } from 'obsidian';
import { compare, synchronize } from './engine';
import { VaultStore } from './local';
import { DEFAULT_SERVER, Remote, validateOrigin } from './remote';
import { EncryptedRemote, generateKey, parseKey } from './encrypted';
import { KeyDisplay, KeyImport } from './key-modal';
import { Enrollment } from './enrollment';
import type { Baseline, Plan, SyncState } from './protocol';

interface Settings { encryptionKey: string; url: string; token: string; auto: boolean; allowDeletes: boolean; schema?: number; }
const defaults: Settings = { encryptionKey: '', url: DEFAULT_SERVER, token: '', auto: false, allowDeletes: true, schema: 2 };
const emptyRecord = <T>(): Record<string, T> => Object.create(null) as unknown as Record<string, T>;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;
const readBaselines = (value: unknown): Record<string, Baseline> => {
  const result = emptyRecord<Baseline>();
  if (!isRecord(value)) return result;
  for (const [path, entry] of Object.entries(value)) {
    if (!isRecord(entry)) continue;
    const hash = entry.hash, rev = entry.rev;
    if ((hash === null || typeof hash === 'string') && typeof rev === 'number') result[path] = { hash, rev };
  }
  return result;
};
const freshState = (pending?: Record<string, Baseline>): SyncState => {
  const pendingDeletes = readBaselines(pending);
  return { serverId: '', files: emptyRecord<Baseline>(), pendingDeletes };
};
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
  private parseState(raw: unknown): SyncState {
    const state = freshState();
    if (!isRecord(raw)) return state;
    state.serverId = typeof raw.serverId === 'string' ? raw.serverId : '';
    state.files = readBaselines(raw.files);
    state.pendingDeletes = readBaselines(raw.pendingDeletes);
    return state;
  }
  async onload() {
    const stored: unknown = await this.loadData() as unknown;
    const record = isRecord(stored) ? stored : {};
    const storedSettings = isRecord(record.settings) ? record.settings as unknown as Partial<Settings> : undefined;
    this.settings = { ...defaults, ...storedSettings };
    const migrated = (storedSettings?.schema ?? 1) < 2;
    if (migrated) { this.settings.allowDeletes = true; this.settings.schema = 2; }
    if (!this.settings.url) {
      try {
        const directory = this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
        const rawHost: unknown = JSON.parse(await this.app.vault.adapter.read(directory + '/bridge-host.json')) as unknown;
        if (isRecord(rawHost) && typeof rawHost.serverUrl === 'string') {
          validateOrigin(rawHost.serverUrl);
          this.settings.url = rawHost.serverUrl;
        }
      } catch { /* Generic packages have no preconfigured public host. */ }
    }
    const filledDefault = !this.settings.url;
    if (filledDefault) this.settings.url = DEFAULT_SERVER;
    this.state = this.parseState(record.state);
    if ((migrated || filledDefault) && storedSettings) await this.persist();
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
    const data: unknown = JSON.parse(JSON.stringify({ settings: this.settings, state: this.state })) as unknown;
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
  getSettingDefinitions(): SettingDefinitionItem[] {
    const { plugin } = this;
    let url = plugin.settings.url, token = plugin.settings.token;
    return [{
      type: 'group',
      heading: 'Bridge Sync',
      items: [
        {
          name: 'Сайт и регистрация',
          desc: 'Нет аккаунта? Зарегистрируйся и создай код подключения в личном кабинете на сайте сервиса.',
          render: setting => {
            const site = plugin.settings.url || DEFAULT_SERVER;
            const link = setting.descEl.createEl('a', { text: site, href: site });
            link.setAttr('target', '_blank'); link.setAttr('rel', 'noopener');
            setting.addButton(button => button.setButtonText('Открыть сайт').setCta().onClick(() => window.open(site, '_blank', 'noopener')));
          },
        },
        {
          name: 'Подключение устройства',
          desc: 'Каждое устройство получает отдельный ключ, который можно отозвать в личном кабинете. Не копируй data.json между устройствами.',
        },
        {
          name: 'Мастер-ключ: 24 слова',
          desc: 'Один ключ для всех устройств. Слова и QR-код создаются локально. Ключ хранится в настройках плагина и доступен программам с доступом к этим файлам.',
          render: setting => {
            setting.addButton(button => button.setButtonText('Ввести слова / QR').onClick(() => {
              if (plugin.busy) { new Notice('Дождись завершения операции'); return; }
              new KeyImport(this.app, async key => {
                if (plugin.busy) throw new Error('Дождись завершения операции');
                plugin.settings.encryptionKey = key; plugin.settings.auto = false;
                await plugin.persist(); this.update(); new Notice('Ключ сохранён. Сначала выполни сравнение.');
              }).open();
            }));
            setting.addButton(button => button.setButtonText('Показать слова и QR').setDisabled(!plugin.settings.encryptionKey).onClick(() => {
              try { parseKey(plugin.settings.encryptionKey); new KeyDisplay(this.app, plugin.settings.encryptionKey).open(); }
              catch (error) { new Notice(errorText(error)); }
            }));
          },
        },
        {
          name: 'Первое устройство',
          desc: 'Создай новую фразу только для пустого хранилища. Для остальных устройств используй те же слова или QR-код.',
          render: setting => {
            setting.addButton(button => button.setButtonText('Создать 24 слова').setDisabled(!!plugin.settings.encryptionKey).onClick(() => {
              if (plugin.busy || plugin.settings.encryptionKey) return;
              new KeyDisplay(this.app, generateKey(), async key => {
                if (plugin.busy || plugin.settings.encryptionKey) throw new Error('Ключ уже установлен или идёт операция');
                plugin.settings.encryptionKey = key; plugin.settings.auto = false;
                await plugin.persist(); this.update();
              }).open();
            }));
          },
        },
        {
          name: 'Адрес сервера',
          render: setting => {
            setting.addText(text => text.setPlaceholder('https://notes.example.com').setValue(url).onChange(value => { url = value.trim().replace(/\/$/, ''); }));
          },
        },
        {
          name: plugin.settings.token ? 'Подключить заново' : 'Подключить устройство',
          desc: 'Создай одноразовый код во вкладке «Устройства» на сайте сервиса. Пароль аккаунта сюда вводить не нужно.',
          render: setting => {
            setting.addButton(button => button.setButtonText('Ввести код').setCta().onClick(() => {
              if (plugin.busy) { new Notice('Дождись завершения синхронизации'); return; }
              try {
                new Enrollment(this.app, url, async (origin, key) => {
                  if (plugin.busy) throw new Error('Дождись текущей синхронизации и подключи устройство заново.');
                  const pending = plugin.settings.url && origin === plugin.settings.url ? plugin.state.pendingDeletes : undefined;
                  plugin.settings.url = origin; plugin.settings.token = key; plugin.settings.auto = false;
                  plugin.state = freshState(pending); await plugin.persist(); this.update();
                }).open();
              } catch (error) { new Notice(errorText(error)); }
            }));
          },
        },
        {
          name: 'Ключ этого устройства',
          desc: 'Ручное подключение (дополнительно): вставь ключ устройства из data.json или из кабинета.',
          render: setting => {
            setting.addText(text => {
              text.inputEl.type = 'password';
              text.setValue(token).onChange(value => { token = value.trim(); });
            });
          },
        },
        {
          name: 'Сохранить подключение',
          desc: 'При смене адреса или ключа сравнение начнётся заново: существующие разные версии будут сохранены как конфликты.',
          render: setting => {
            setting.addButton(button => button.setButtonText('Сохранить').onClick(async () => {
              if (plugin.busy) { new Notice('Дождись завершения операции'); return; }
              try {
                new Remote(url, token);
                if (url !== plugin.settings.url) { plugin.state = freshState(); plugin.settings.auto = false; }
                else if (token !== plugin.settings.token) { plugin.state = freshState(plugin.state.pendingDeletes); plugin.settings.auto = false; }
                plugin.settings.url = url; plugin.settings.token = token;
                await plugin.persist(); new Notice('Подключение сохранено'); this.update();
              } catch (error) { new Notice(errorText(error)); }
            }));
          },
        },
        {
          name: 'Автосинхронизация',
          desc: 'При открытии, спустя 4 секунды после изменения и раз в минуту. Работает, пока Obsidian активен. Сначала проверь ручную синхронизацию.',
          render: setting => {
            setting.addToggle(toggle => toggle.setValue(plugin.settings.auto).onChange(async value => {
              plugin.settings.auto = value; await plugin.persist();
            }));
          },
        },
        {
          name: 'Передавать удаления',
          desc: 'Включено по умолчанию. Удалённые файлы уходят в корзину Obsidian; на сервере запись удаляется без архива. Отложенные удаления применяются после повторного сравнения.',
          render: setting => {
            setting.addToggle(toggle => toggle.setValue(plugin.settings.allowDeletes).onChange(async value => {
              if (plugin.busy) { toggle.setValue(plugin.settings.allowDeletes); new Notice('Дождись завершения операции'); return; }
              plugin.settings.allowDeletes = value; await plugin.persist();
            }));
          },
        },
        {
          name: 'Сравнить устройства',
          render: setting => {
            setting.addButton(button => button.setButtonText('Сравнить').onClick(() => void plugin.preview()));
          },
        },
        {
          name: 'Ограничения',
          desc: 'Заметки и вложения до 16 МиБ. Скрытые папки, настройки, плагины и корзина не синхронизируются. Обновление существующего вложения создаёт отдельную копию для ручного выбора. Сквозное шифрование AES-256-GCM. Сервер видит размеры, время обмена и устройства. Максимальный исходный файл — немного меньше 12 МиБ. Старое незашифрованное хранилище требует отдельной миграции.',
        },
      ],
    }];
  }
}
