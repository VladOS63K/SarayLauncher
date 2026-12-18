'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell, Menu } = require('electron');
const path = require('node:path');
const os = require('node:os');

const { ConfigStore, memoryCeiling, resolveEmotesUrl, SERVER_ENTRY } = require('./config');
const auth = require('./auth');
const mods = require('./mods');
const servers = require('./servers');
const javaManager = require('./java');
const game = require('./game');
const { ensureDir, isHttpUrl, errorText } = require('./util');

app.setName('SarayLauncher');
if (process.platform === 'win32') app.setAppUserModelId('bond.vlados63k.saray.launcher');

const isDev = process.argv.includes('--dev');
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
}

let win = null;
let store = null;
let launching = false;
let gameProcess = null;
let javaCache = null;
let lastProgressAt = 0;
let modsSyncing = false;
let emotesSyncPromise = null;

const ASSETS = path.join(__dirname, '..', '..', 'assets');
const PRELOAD = path.join(__dirname, '..', 'preload', 'index.js');
const RENDERER = path.join(__dirname, '..', 'renderer', 'index.html');

function defaultGamePath() {
  return path.join(app.getPath('userData'), 'minecraft');
}

function gamePath() {
  return game.resolveGamePath(store, defaultGamePath());
}

function emotesUrl() {
  return resolveEmotesUrl(store.get('modsBaseUrl'));
}

/**
 * Догружает эмоции Emotecraft в `<папка игры>/emotes`.
 * Одновременно выполняется только один проход; вызывающий получает его же промис.
 * Автоматические проходы уважают выключатель в настройках, ручной — нет.
 */
function syncEmotes({ force = false, manual = false } = {}) {
  if (emotesSyncPromise) return emotesSyncPromise;
  if (!manual && store.get('autoUpdateEmotes') === false) return Promise.resolve(null);

  const root = gamePath();
  const baseUrl = emotesUrl();

  emotesSyncPromise = (async () => {
    progress({ stage: 'emotes', title: 'Эмоции', detail: 'Получение списка…', percent: 0 });
    try {
      const result = await mods.syncCollection(root, baseUrl, {
        collection: mods.EMOTES_COLLECTION,
        force,
        onProgress: (update) => {
          if (update.phase === 'check') return;
          const suffix = update.total ? ` (${update.current}/${update.total})` : '';
          progress({
            stage: 'emotes',
            title: 'Эмоции',
            detail: `${update.message || ''}${suffix}`.trim(),
            percent: update.percent || 0,
          });
        },
      });
      log(
        'info',
        `Эмоции: загружено ${result.downloaded}, удалено ${result.removed.length}, всего в списке ${result.items}.`,
      );
      if (!result.downloaded && result.checkedAt) {
        progress({ stage: 'emotes', title: 'Эмоции', detail: 'Актуальны', percent: 100 });
      }
      return result;
    } catch (error) {
      if (error.code === 'PARTIAL_SYNC') {
        log('warn', `Часть эмоций не обновилась: ${errorText(error)}`);
      } else {
        log('warn', `Эмоции не обновлены: ${errorText(error)}`);
      }
      throw error;
    } finally {
      emotesSyncPromise = null;
      broadcastState().catch(() => {});
    }
  })();

  return emotesSyncPromise;
}

/** Добавляет сервер сборки в servers.dat, ничего не затирая. */
async function ensureGameServer(root) {
  try {
    const result = await servers.ensureServer(path.join(root, 'servers.dat'), SERVER_ENTRY);
    if (result.backup) {
      log('warn', `servers.dat повреждён, сохранена копия: ${result.backup}`);
    }
    if (result.added) {
      log('info', `Сервер «${SERVER_ENTRY.name}» (${SERVER_ENTRY.ip}) добавлен в список серверов.`);
    } else if (result.matchedBy === 'name') {
      log('info', `Сервер «${SERVER_ENTRY.name}» уже в списке (${result.existing}).`);
    } else if (result.matchedBy === 'address') {
      log('info', `Сервер «${SERVER_ENTRY.name}» уже в списке.`);
    }
  } catch (error) {
    log('warn', `Не удалось обновить список серверов: ${errorText(error)}`);
  }
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function log(level, message) {
  const entry = { level, message: String(message), time: Date.now() };
  if (isDev || level === 'error') {
    // eslint-disable-next-line no-console
    console[level === 'error' ? 'error' : 'log'](`[${level}] ${message}`);
  }
  send('launcher:log', entry);
}

function progress(payload) {
  const now = Date.now();
  const isEdge = !payload.percent || payload.percent >= 100;
  if (!isEdge && now - lastProgressAt < 100) return;
  lastProgressAt = now;
  send('launcher:progress', { ...payload, time: now });
}

function ok(data) {
  return { ok: true, data };
}

function fail(error) {
  return {
    ok: false,
    error: {
      code: error?.code || 'ERROR',
      message: errorText(error),
      details: error?.details || null,
    },
  };
}

function handle(channel, fn) {
  ipcMain.handle(channel, async (event, ...args) => {
    if (event.sender !== win?.webContents) {
      return fail(new Error('Недоступный отправитель запроса'));
    }
    try {
      return ok(await fn(...args));
    } catch (error) {
      return fail(error);
    }
  });
}

function safeWindowState() {
  const memory = store.get('memory') || {};
  const root = gamePath();
  const account = auth.summary(store.get('account'));
  return {
    account,
    config: {
      memory: {
        min: Number(memory.min) || 1024,
        max: Number(memory.max) || 4096,
        ceiling: memoryCeiling(),
        total: Math.floor(os.totalmem() / (1024 * 1024)),
      },
      javaPath: store.get('javaPath'),
      gamePath: root,
      autoUpdateMods: store.get('autoUpdateMods') !== false,
      autoUpdateEmotes: store.get('autoUpdateEmotes') !== false,
      modsBaseUrl: store.get('modsBaseUrl'),
      emotesBaseUrl: emotesUrl(),
    },
    accountTypes: ['offline', 'elyby'],
    game: {
      minecraft: game.MINECRAFT_VERSION,
      neoforge: game.NEOFORGE_VERSION,
      installedVersionId: store.get('versionId') || null,
    },
    running: launching,
    appVersion: app.getVersion(),
    platform: process.platform,
  };
}

function pickJava(candidates) {
  const suitable = candidates.filter((java) => java.suitable);
  if (!suitable.length) return null;
  return suitable.find((java) => java.recommended) || suitable[0];
}

async function buildState() {
  const root = gamePath();
  if (!javaCache) {
    javaCache = await javaManager.detectJava(root, store.get('javaPath'));
  }
  const installedNeoForge = await game.findInstalledNeoForge(root, store.get('versionId'));
  const vanillaInstalled = await game.isVanillaReady(root);
  const modsSummary = await mods.cachedSummary(root);
  const emotesSummary = await mods.cachedSummary(root, mods.EMOTES_COLLECTION);
  return {
    ...safeWindowState(),
    java: {
      selected: pickJava(javaCache),
      candidates: javaCache.slice(0, 12),
      recommendedMajor: javaManager.RECOMMENDED_MAJOR,
    },
    modsSummary,
    emotesSummary,
    emotesSyncing: Boolean(emotesSyncPromise),
    game: {
      ...safeWindowState().game,
      vanillaInstalled,
      installedVersionId: installedNeoForge,
      neoforgeInstalled: Boolean(installedNeoForge),
    },
  };
}

async function broadcastState() {
  send('launcher:state', await buildState());
}

function createWindow() {
  const bounds = store.get('window') || {};
  win = new BrowserWindow({
    width: Math.max(960, Number(bounds.width) || 1120),
    height: Math.max(640, Number(bounds.height) || 720),
    x: Number.isFinite(bounds.x) ? bounds.x : undefined,
    y: Number.isFinite(bounds.y) ? bounds.y : undefined,
    minWidth: 960,
    minHeight: 640,
    show: false,
    frame: false,
    backgroundColor: '#0e120c',
    title: 'SarayLauncher',
    icon: path.join(ASSETS, 'icon.png'),
    webPreferences: {
      preload: PRELOAD,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      webviewTag: false,
    },
  });

  Menu.setApplicationMenu(null);
  win.loadFile(RENDERER);

  win.once('ready-to-show', () => {
    win.show();
    if (isDev) win.webContents.openDevTools({ mode: 'detach' });
  });

  if (process.env.SARAY_CAPTURE) {
    win.webContents.on('console-message', (event, level, message) => {
      if (event && typeof event === 'object' && 'message' in event) {
        console.log(`[renderer:${event.level}] ${event.message}`);
      } else {
        console.log(`[renderer:${level}] ${message}`);
      }
    });
    win.webContents.on('preload-error', (_event, preloadPath, error) => {
      console.error('[preload-error]', preloadPath, error);
    });
    win.once('ready-to-show', () => {
      setTimeout(async () => {
        try {
          if (process.env.SARAY_TEST_JS) {
            await win.webContents.executeJavaScript(process.env.SARAY_TEST_JS, true);
            await new Promise((resolve) => setTimeout(resolve, Number(process.env.SARAY_TEST_WAIT) || 1400));
          }
          const image = await win.webContents.capturePage();
          await require('node:fs/promises').writeFile(process.env.SARAY_CAPTURE, image.toPNG());
          console.log('[capture] saved', process.env.SARAY_CAPTURE);
        } catch (error) {
          console.error('[capture-error]', error);
        } finally {
          app.quit();
        }
      }, Number(process.env.SARAY_CAPTURE_DELAY) || 3500);
    });
  }

  win.on('maximize', () => send('window:maximized', true));
  win.on('unmaximize', () => send('window:maximized', false));

  const saveBounds = () => {
    if (!win || win.isDestroyed() || win.isMaximized() || win.isFullScreen()) return;
    const [width, height] = win.getSize();
    const [x, y] = win.getPosition();
    store.patch({ window: { width, height, x, y } });
  };
  win.on('resize', saveBounds);
  win.on('move', saveBounds);

  win.on('closed', () => {
    win = null;
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isHttpUrl(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    if (url !== win.webContents.getURL()) {
      event.preventDefault();
      if (isHttpUrl(url)) shell.openExternal(url);
    }
  });
}

function registerIpc() {
  handle('app:state', async () => buildState());

  handle('app:version', async () => ({
    version: app.getVersion(),
    electron: process.versions.electron,
    node: process.versions.node,
  }));

  handle('window:minimize', async () => {
    win?.minimize();
    return true;
  });
  handle('window:maximize', async () => {
    if (!win) return false;
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
    return win.isMaximized();
  });
  handle('window:close', async () => {
    win?.close();
    return true;
  });

  handle('auth:offline', async ({ nickname } = {}) => {
    const account = auth.offlineLogin(store, nickname);
    log('info', `Выполнен вход: ${account.name} (оффлайн)`);
    await broadcastState();
    return { account, state: await buildState() };
  });

  handle('auth:ely', async (credentials = {}) => {
    const account = await auth.elyLogin(store, credentials);
    log('info', `Выполнен вход Ely.by: ${account.name}`);
    await broadcastState();
    return { account, state: await buildState() };
  });

  handle('auth:logout', async () => {
    await auth.logout(store);
    log('info', 'Вы вышли из аккаунта.');
    await broadcastState();
    return buildState();
  });

  handle('auth:refresh', async () => {
    const result = await auth.refreshElyAccount(store, { force: true });
    if (result.warning) log('warn', result.warning);
    if (result.account) await broadcastState();
    return { ...result, state: await buildState() };
  });

  handle('settings:update', async (patch = {}) => {
    const next = {};

    if (patch.memory && typeof patch.memory === 'object') {
      const min = Math.round(Number(patch.memory.min));
      const max = Math.round(Number(patch.memory.max));
      if (!Number.isFinite(min) || !Number.isFinite(max) || min < 512 || max > 65536 || min > max) {
        throw new Error('Память: минимум 512 МБ, максимум не меньше минимума и не больше 64 ГБ.');
      }
      next.memory = { min, max };
    }

    if ('javaPath' in patch) {
      if (patch.javaPath && typeof patch.javaPath !== 'string') {
        throw new Error('Некорректный путь к Java.');
      }
      next.javaPath = patch.javaPath || null;
    }

    if ('gamePath' in patch) {
      if (patch.gamePath) {
        if (typeof patch.gamePath !== 'string' || !path.isAbsolute(patch.gamePath)) {
          throw new Error('Папка игры должна быть абсолютным путём.');
        }
        await ensureDir(patch.gamePath);
        next.gamePath = patch.gamePath;
      } else {
        next.gamePath = null;
      }
    }

    if ('autoUpdateMods' in patch) {
      next.autoUpdateMods = Boolean(patch.autoUpdateMods);
    }

    if ('autoUpdateEmotes' in patch) {
      next.autoUpdateEmotes = Boolean(patch.autoUpdateEmotes);
    }

    if ('modsBaseUrl' in patch) {
      const url = String(patch.modsBaseUrl || '').trim();
      if (!isHttpUrl(url)) throw new Error('Адрес сервера модов должен начинаться с http(s)://');
      next.modsBaseUrl = url.endsWith('/') ? url : `${url}/`;
    }

    store.patch(next);
    javaCache = null;
    await broadcastState();
    return buildState();
  });

  handle('settings:detectJava', async () => {
    javaCache = await javaManager.detectJava(gamePath(), store.get('javaPath'));
    return {
      selected: pickJava(javaCache),
      candidates: javaCache.slice(0, 16),
      recommendedMajor: javaManager.RECOMMENDED_MAJOR,
    };
  });

  handle('settings:installJava', async () => {
    const installed = await javaManager.installJavaRuntime(gamePath(), (update) => progress(update));
    store.set('javaPath', installed.path);
    javaCache = null;
    log('info', `Java ${installed.majorVersion} установлена: ${installed.path}`);
    await broadcastState();
    return { java: installed, state: await buildState() };
  });

  handle('dialog:pickGameDir', async () => {
    const result = await dialog.showOpenDialog(win, {
      title: 'Папка игры',
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: gamePath(),
    });
    return result.canceled ? null : result.filePaths[0];
  });

  handle('dialog:pickJava', async () => {
    const result = await dialog.showOpenDialog(win, {
      title: 'Выберите исполняемый файл Java',
      properties: ['openFile'],
      defaultPath: gamePath(),
      filters: process.platform === 'win32'
        ? [{ name: 'Java', extensions: ['exe'] }]
        : [],
    });
    return result.canceled ? null : result.filePaths[0];
  });

  handle('dialog:pickModsDir', async () => {
    const result = await dialog.showOpenDialog(win, {
      title: 'Папка игры',
      properties: ['openDirectory'],
      defaultPath: gamePath(),
    });
    return result.canceled ? null : result.filePaths[0];
  });

  handle('system:openPath', async (which) => {
    const root = gamePath();
    const targets = {
      game: root,
      mods: path.join(root, 'mods'),
      emotes: path.join(root, 'emotes'),
      logs: path.join(root, 'logs'),
      crashReports: path.join(root, 'crash-reports'),
      config: app.getPath('userData'),
    };
    const target = targets[which];
    if (!target) throw new Error('Неизвестная папка.');
    await ensureDir(target);
    const error = await shell.openPath(target);
    if (error) throw new Error(error);
    return true;
  });

  handle('system:openExternal', async (url) => {
    if (!isHttpUrl(url)) throw new Error('Ссылка отклонена.');
    await shell.openExternal(url);
    return true;
  });

  handle('mods:inspect', async () => {
    const result = await mods.inspectMods(gamePath(), store.get('modsBaseUrl'));
    if (result.error) log('warn', `Сервер модов недоступен: ${result.error}`);
    return result;
  });

  handle('mods:sync', async () => {
    if (modsSyncing) throw new Error('Обновление модов уже выполняется.');
    if (launching) throw new Error('Идёт запуск игры.');
    modsSyncing = true;
    try {
      progress({ stage: 'mods', title: 'Моды', detail: 'Получение списка…', percent: 0 });
      const result = await mods.syncMods(gamePath(), store.get('modsBaseUrl'), (update) => {
        progress({
          stage: 'mods',
          title: 'Обновление модов',
          detail: update.message || update.phase,
          percent: update.percent || 0,
        });
      });
      log(
        'info',
        `Моды обновлены: загружено ${result.downloaded}, удалено ${result.removed.length}, ` +
        `всего в списке ${result.items}.`,
      );
      if (result.downloaded === 0) log('info', 'Все моды уже актуальны.');
      modsCacheInvalidate();
      await broadcastState();
      return result;
    } catch (error) {
      if (error.code === 'PARTIAL_SYNC') {
        log('error', error.message);
        modsCacheInvalidate();
        await broadcastState();
        const wrapped = new Error('Часть модов не обновилась — подробности в журнале.');
        wrapped.code = 'PARTIAL_SYNC';
        throw wrapped;
      }
      throw error;
    } finally {
      modsSyncing = false;
      progress({ stage: 'mods', title: 'Моды', detail: '', percent: 100 });
    }
  });

  handle('emotes:inspect', async () => {
    const result = await mods.inspectCollection(gamePath(), emotesUrl(), {
      collection: mods.EMOTES_COLLECTION,
    });
    if (result.error) log('warn', `Сервер эмоций недоступен: ${result.error}`);
    return result;
  });

  handle('emotes:sync', async () => {
    try {
      return await syncEmotes({ force: true, manual: true });
    } catch (error) {
      const wrapped = new Error(errorText(error));
      wrapped.code = error.code || 'ERROR';
      throw wrapped;
    }
  });

  handle('game:launch', async () => {
    if (launching) {
      const error = new Error('Игра уже запускается или запущена.');
      error.code = 'BUSY';
      throw error;
    }
    if (modsSyncing) {
      const error = new Error('Дождитесь окончания обновления модов.');
      error.code = 'BUSY';
      throw error;
    }

    launching = true;
    send('launcher:busy', { busy: true, stage: 'auth' });
    const root = gamePath();
    let launchedChild = null;

    try {
      const authInfo = await auth.getLaunchAuth(store);
      if (authInfo.warning) log('warn', authInfo.warning);
      log('info', `Аккаунт: ${authInfo.account.name} (${authInfo.account.type === 'elyby' ? 'Ely.by' : 'оффлайн'})`);

      const java = await javaManager.ensureJava(store, root, (update) => progress(update));
      log('info', `Java ${java.majorVersion}: ${java.path}`);
      if (java.fallback) {
        log('warn', `Java 21 не установилась (${java.installError}). Используется Java ${java.majorVersion}.`);
      }

      const memory = store.get('memory') || {};
      const ceiling = memoryCeiling();
      if (Number(memory.max) > ceiling) {
        log(
          'warn',
          `Выделено ${memory.max} МБ при ${Math.round(os.totalmem() / (1024 * 1024 * 1024))} ГБ ОЗУ. ` +
          `Безопасно не больше ${ceiling} МБ: иначе игру может закрыть система из-за нехватки памяти.`,
        );
      }

      const { versionId } = await game.ensureGameFiles(store, root, java.path, (update) => progress(update));
      log('info', `Файлы игры готовы: ${versionId}`);

      if (store.get('autoUpdateMods') !== false) {
        progress({ stage: 'mods', title: 'Обновление модов', detail: 'Проверка списка…', percent: 0 });
        try {
          const result = await mods.syncMods(root, store.get('modsBaseUrl'), (update) => {
            progress({
              stage: 'mods',
              title: 'Обновление модов',
              detail: update.message || update.phase,
              percent: update.percent || 0,
            });
          });
          log('info', `Моды: обновлено ${result.downloaded}, удалено ${result.removed.length}.`);
        } catch (error) {
          modsCacheInvalidate();
          const count = (await mods.cachedSummary(root)).count;
          if (error.code === 'PARTIAL_SYNC') {
            log('error', error.message);
            log('warn', 'Запуск продолжится, но часть модов могла не обновиться.');
          } else {
            log('warn', `Сервер модов недоступен: ${error.message}`);
            if (count === 0) {
              log('warn', 'Моды ещё не загружены. Игра запустится без модов.');
            } else {
              log('info', `Используются локальные моды (${count} шт.).`);
            }
          }
        }
      }

      await ensureGameServer(root);

      // Эмоции косметические: не задерживаем из-за них запуск, качаем в фоне.
      syncEmotes().catch(() => {});

      progress({ stage: 'launch', title: 'Запуск Minecraft', detail: versionId, percent: 98 });
      launchedChild = await game.launchGame({
        store,
        root,
        auth: authInfo.launch,
        java,
        versionId,
        onLog: (entry) => log(entry.level, entry.message),
        onExit: async (info) => {
          gameProcess = null;
          launching = false;
          send('launcher:busy', { busy: false });
          if (info.code === 0) {
            log('info', 'Minecraft завершился.');
          } else {
            log('error', `Minecraft завершился с кодом ${info.code}${info.signal ? ` (${info.signal})` : ''}.`);
            if (info.crashReportLocation) {
              log('error', `Крэш-репорт: ${info.crashReportLocation.trim()}`);
            }
          }
          send('launcher:game-exit', info);
          await broadcastState();
        },
      });

      gameProcess = launchedChild;
      if (typeof launchedChild.unref === 'function') launchedChild.unref();
      progress({ stage: 'launch', title: 'Minecraft запущен', detail: versionId, percent: 100 });
      send('launcher:busy', { busy: true, stage: 'running' });
      broadcastState().catch(() => {});
      return { versionId, pid: launchedChild.pid };
    } catch (error) {
      launching = false;
      if (launchedChild) {
        try {
          launchedChild.kill();
        } catch {
          // Процесс мог уже завершиться.
        }
      }
      gameProcess = null;
      send('launcher:busy', { busy: false });
      progress({ stage: 'error', title: 'Ошибка запуска', detail: error.message, percent: 0 });
      log('error', error.message);
      await broadcastState();
      throw error;
    }
  });

  handle('game:isRunning', async () => ({
    running: launching,
    pid: gameProcess?.pid || null,
  }));
}

function modsCacheInvalidate() {
  // Кэш модов читается с диска, отдельного кэша нет — функция для явности.
}

app.on('second-instance', () => {
  if (win) {
    if (win.isMinimized()) win.restore();
    win.focus();
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0 && store) createWindow();
});

app.whenReady().then(async () => {
  store = new ConfigStore(app.getPath('userData'));
  await ensureDir(gamePath());
  await ensureDir(path.join(gamePath(), 'mods'));
  await ensureDir(path.join(gamePath(), 'emotes'));

  registerIpc();
  createWindow();

  // Подтягиваем свежий профиль Ely.by в фоне, не блокируя окно.
  if (store.get('account')?.type === 'elyby') {
    auth.refreshElyAccount(store)
      .then((result) => {
        if (result.warning) log('warn', result.warning);
        if (win) broadcastState();
      })
      .catch(() => {});
  }

  // Эмоций бывает больше полутора тысяч файлов — начинаем качать заранее,
  // чтобы к моменту нажатия «Играть» папка уже была заполнена.
  setTimeout(() => {
    if (!emotesSyncPromise) syncEmotes().catch(() => {});
  }, 4000);
}).catch((error) => {
  console.error(error);
  app.quit();
});

process.on('unhandledRejection', (reason) => {
  const message = reason instanceof Error ? reason.message : String(reason);
  console.error('[unhandledRejection]', reason);
  send('launcher:log', { level: 'error', message: `Внутренняя ошибка: ${message}`, time: Date.now() });
});