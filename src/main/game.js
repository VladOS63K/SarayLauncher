'use strict';

const fsp = require('node:fs/promises');
const path = require('node:path');
const { Agent, RetryAgent } = require('undici');
// Патч undici должен загрузиться до @xmcl/installer — см. xmcl-compat.js.
require('./xmcl-compat');
const {
  getVersionList,
  installTask,
  installNeoForgedTask,
} = require('@xmcl/installer');
const { launch, createMinecraftProcessWatcher } = require('@xmcl/core');
const { runTask } = require('./tasks');
const { ensureDir, pathExists, downloadFile, fetchJson, hashFile, writeFileAtomic, errorText, stripAnsi } = require('./util');

const MINECRAFT_VERSION = '1.21.1';
const NEOFORGE_VERSION = '21.1.267';
const NEOFORGE_PROJECT = 'neoforge';
// Официальный каталог сборок authlib-injector: в релизах меняется имя файла,
// поэтому адрес берём из latest.json, а не хардкодим ссылку на GitHub.
const AUTHLIB_INJECTOR_META_URL = 'https://authlib-injector.yushi.moe/artifact/latest.json';
// authlib-injector принимает корень API Yggdrasil, а не имя хоста.
const ELY_INJECTOR_API_ROOT = 'https://authserver.ely.by/api/authlib-injector';
const INSTALL_STATE_VERSION = 1;

let downloadsDispatcher = null;

/**
 * Общий dispatcher с ограничением соединений и автоматическими повторами.
 * Без него @xmcl/installer открывает тысячи параллельных сокетов к Mojang,
 * и часть загрузок отваливается по таймауту.
 */
function getDownloadsDispatcher() {
  if (!downloadsDispatcher) {
    const agent = new Agent({
      connections: 16,
      keepAliveTimeout: 30_000,
      keepAliveMaxTimeout: 90_000,
      connect: { timeout: 30_000 },
    });
    downloadsDispatcher = new RetryAgent(agent, {
      maxRetries: 4,
      minTimeout: 700,
      maxTimeout: 8_000,
      timeoutFactor: 1.7,
      errorCodes: [
        'ETIMEDOUT',
        'ECONNRESET',
        'ECONNREFUSED',
        'ENETUNREACH',
        'EAI_AGAIN',
        'UND_ERR_CONNECT_TIMEOUT',
        'UND_ERR_HEADERS_TIMEOUT',
        'UND_ERR_BODY_TIMEOUT',
        'UND_ERR_SOCKET',
      ],
      statusCodes: [408, 429, 500, 502, 503, 504, 520, 521, 522, 524],
    });
  }
  return downloadsDispatcher;
}

function installStatePath(root) {
  return path.join(root, '.saray', 'install-state.json');
}

async function readInstallState(root) {
  try {
    return JSON.parse(await fsp.readFile(installStatePath(root), 'utf8'));
  } catch {
    return {};
  }
}

async function writeInstallState(root, patch) {
  const file = installStatePath(root);
  const next = {
    ...(await readInstallState(root)),
    ...patch,
    version: INSTALL_STATE_VERSION,
    updatedAt: Date.now(),
  };
  await ensureDir(path.dirname(file));
  const tmp = `${file}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(next, null, 2));
  await fsp.rename(tmp, file);
}

async function assetsLookComplete(root) {
  try {
    const indexes = await fsp.readdir(path.join(root, 'assets', 'indexes'));
    if (!indexes.some((name) => name.endsWith('.json'))) return false;
    const objects = await fsp.readdir(path.join(root, 'assets', 'objects'));
    return objects.length > 0;
  } catch {
    return false;
  }
}

async function neoforgeLookComplete(root, versionId) {
  if (!versionId || !await hasVersion(root, versionId)) return false;
  const clientJar = path.join(
    root,
    'libraries',
    'net',
    'neoforged',
    NEOFORGE_PROJECT,
    NEOFORGE_VERSION,
    `${NEOFORGE_PROJECT}-${NEOFORGE_VERSION}-client.jar`,
  );
  return pathExists(clientJar);
}

async function runTaskWithRetry(factory, onUpdate, attempts = 3) {
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await runTask(factory(), onUpdate);
    } catch (error) {
      lastError = error;
      if (attempt < attempts) {
        console.warn(`[game] попытка ${attempt} не удалась: ${errorText(error)}; повтор…`);
        await new Promise((resolve) => setTimeout(resolve, 1200 * attempt));
      }
    }
  }
  throw lastError;
}

function resolveGamePath(store, fallbackRoot) {
  const configured = store.get('gamePath');
  return configured ? path.resolve(configured) : fallbackRoot;
}

function versionJsonPath(root, id) {
  return path.join(root, 'versions', id, `${id}.json`);
}

async function hasVersion(root, id) {
  return pathExists(versionJsonPath(root, id));
}

async function readVersionIds(root) {
  const dir = path.join(root, 'versions');
  let entries = [];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const ids = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try {
      const json = JSON.parse(await fsp.readFile(versionJsonPath(root, entry.name), 'utf8'));
      ids.push({ id: entry.name, inheritsFrom: json.inheritsFrom || null });
    } catch {
      // Недоустановленная/битая версия.
    }
  }
  return ids;
}

async function findInstalledNeoForge(root, preferredId) {
  if (preferredId && await hasVersion(root, preferredId)) return preferredId;

  const versions = await readVersionIds(root);
  const match = versions.find(({ id, inheritsFrom }) => (
    /neoforge/i.test(id)
    && id.includes(NEOFORGE_VERSION)
    && (!inheritsFrom || inheritsFrom === MINECRAFT_VERSION)
  ));
  return match?.id || null;
}

async function isVanillaReady(root) {
  const json = versionJsonPath(root, MINECRAFT_VERSION);
  if (!await pathExists(json)) return false;
  const jar = path.join(root, 'versions', MINECRAFT_VERSION, `${MINECRAFT_VERSION}.jar`);
  if (!await pathExists(jar)) return false;
  try {
    const stat = await fsp.stat(jar);
    return stat.size > 1024 * 1024;
  } catch {
    return false;
  }
}

const TASK_NAMES = {
  install: 'Установка Minecraft',
  version: 'Файлы версии',
  dependencies: 'Библиотеки и ресурсы',
  assets: 'Ресурсы игры',
  asset: 'Ресурсы игры',
  libraries: 'Библиотеки',
  library: 'Библиотека',
  installForge: 'Установка NeoForge',
  installNeoForged: 'Установка NeoForge',
  downloadInstaller: 'Загрузка установщика NeoForge',
  download: 'Загрузка',
  extract: 'Распаковка',
  unzip: 'Распаковка',
  hash: 'Проверка файлов',
  processor: 'Подготовка NeoForge',
  installJavaRuntime: 'Установка Java 21',
  parse: 'Чтение файлов',
};

/** xmcl отдаёт имена вида `install.dependencies.assets.asset` — берём последнюю часть. */
function friendlyTaskName(name) {
  const raw = String(name || '').trim();
  if (!raw) return 'Подготовка';
  const key = raw.split('.').pop();
  return TASK_NAMES[raw] || TASK_NAMES[key] || key;
}

function mapTaskProgress(update, stage) {
  const percent = Number.isFinite(update.percent)
    ? Math.max(0, Math.min(100, update.percent))
    : (update.total > 0 ? Math.min(100, (update.progress / update.total) * 100) : 0);
  const rawPath = String(update.path || '');
  // В path у xmcl лежит либо путь к файлу, либо то же имя задачи через точку.
  const detail = /[\\/]/.test(rawPath)
    ? path.basename(rawPath)
    : (rawPath ? friendlyTaskName(rawPath) : friendlyTaskName(update.name));
  return {
    stage,
    title: friendlyTaskName(update.name),
    detail,
    percent,
  };
}

/**
 * Ставит ванильную версию и NeoForge (если ещё не установлены).
 * @returns {Promise<{versionId: string, installedVanilla: boolean, installedNeoForge: boolean}>}
 */
async function ensureGameFiles(store, root, javaPath, onProgress = () => {}) {
  await ensureDir(root);
  await ensureDir(path.join(root, 'mods'));

  const installState = await readInstallState(root);
  const dispatcher = getDownloadsDispatcher();
  let installedVanilla = false;
  let installedNeoForge = false;

  const vanillaComplete = installState.vanilla === MINECRAFT_VERSION
    && await isVanillaReady(root)
    && await assetsLookComplete(root);

  if (!vanillaComplete) {
    onProgress({ stage: 'game', title: 'Подготовка Minecraft', detail: 'Получение списка версий', percent: 0 });
    const list = await getVersionList();
    const meta = list.versions.find((version) => version.id === MINECRAFT_VERSION);
    if (!meta) throw new Error(`Версия ${MINECRAFT_VERSION} не найдена в манифесте Mojang.`);

    try {
      await runTaskWithRetry(
        () => installTask(meta, root, { dispatcher }),
        (update) => onProgress(mapTaskProgress(update, 'game')),
        3,
      );
    } catch (error) {
      throw new Error(`Не удалось установить файлы Minecraft: ${errorText(error)}`);
    }
    await writeInstallState(root, { vanilla: MINECRAFT_VERSION });
    installedVanilla = true;
  }

  let versionId = await findInstalledNeoForge(root, store.get('versionId'));
  const neoforgeComplete = installState.neoforge === NEOFORGE_VERSION
    && await neoforgeLookComplete(root, versionId);

  if (!neoforgeComplete) {
    onProgress({
      stage: 'game',
      title: 'Подготовка NeoForge',
      detail: `NeoForge ${NEOFORGE_VERSION}`,
      percent: 0,
    });

    try {
      versionId = await runTaskWithRetry(
        () => installNeoForgedTask(NEOFORGE_PROJECT, NEOFORGE_VERSION, root, {
          java: javaPath,
          side: 'client',
          dispatcher,
        }),
        (update) => onProgress(mapTaskProgress(update, 'game')),
        3,
      );
    } catch (error) {
      throw new Error(
        `Не удалось установить NeoForge ${NEOFORGE_VERSION}: ${errorText(error)}\n` +
        'Проверьте подключение к maven.neoforged.net и свободное место на диске.',
      );
    }

    versionId = await findInstalledNeoForge(root, versionId);
    if (!versionId) {
      throw new Error('NeoForge установлен, но его версия не найдена в папке versions.');
    }
    await writeInstallState(root, { neoforge: NEOFORGE_VERSION });
    installedNeoForge = true;
  }

  if (!versionId) {
    throw new Error('Не удалось определить установленную версию NeoForge.');
  }

  store.set('versionId', versionId);
  return { versionId, installedVanilla, installedNeoForge };
}

async function ensureAuthlibInjector(root, onLog = () => {}) {
  const jar = path.join(root, 'authlib-injector.jar');
  const metaFile = path.join(root, '.saray', 'authlib-injector.json');

  const cached = await fsp.readFile(metaFile, 'utf8').then(JSON.parse).catch(() => null);
  const stat = await fsp.stat(jar).catch(() => null);
  const localOk = Boolean(stat && stat.size > 64 * 1024);

  let latest = null;
  try {
    const { data } = await fetchJson(AUTHLIB_INJECTOR_META_URL, { timeout: 20_000 });
    if (data?.download_url) {
      latest = {
        version: data.version || null,
        url: data.download_url,
        sha256: data.checksums?.sha256 || null,
      };
    }
  } catch (error) {
    if (localOk) {
      onLog({
        level: 'warn',
        message: `Не удалось проверить обновление authlib-injector (${error.message}) — используется локальная копия.`,
      });
      return jar;
    }
    onLog({
      level: 'warn',
      message: `authlib-injector не загружен (${error.message}). ` +
        'Вход через Ely.by может не работать на серверах с ely.by-авторизацией.',
    });
    return null;
  }

  const upToDate = localOk
    && latest
    && cached?.version === latest.version
    && (!latest.sha256 || cached.sha256 === latest.sha256);
  if (upToDate) return jar;

  onLog({ level: 'info', message: `Загрузка authlib-injector ${latest?.version || ''} для Ely.by…` });
  try {
    // Сначала качаем рядом, проверяем контрольную сумму и только потом заменяем.
    const candidate = `${jar}.new`;
    await downloadFile(latest.url, candidate, { timeout: 180_000 });
    if (latest.sha256) {
      const actual = await hashFile(candidate, 'sha256');
      if (actual.toLowerCase() !== latest.sha256.toLowerCase()) {
        await fsp.unlink(candidate).catch(() => {});
        throw new Error('SHA-256 не совпал');
      }
    }
    await fsp.rename(candidate, jar);
    await writeFileAtomic(metaFile, JSON.stringify({
      version: latest.version,
      sha256: latest.sha256,
      url: latest.url,
      updatedAt: Date.now(),
    }, null, 2));
    return jar;
  } catch (error) {
    onLog({ level: 'warn', message: `authlib-injector не обновлён: ${error.message}` });
    return localOk ? jar : null;
  }
}

function attachGameProcess(child, onLog, onExit) {
  const watcher = createMinecraftProcessWatcher(child);

  const forward = (stream, level) => {
    if (!stream) return;
    let buffer = '';
    stream.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        const text = stripAnsi(line).trimEnd();
        if (text) onLog({ level, message: text.slice(0, 4000) });
      }
    });
    stream.on('end', () => {
      const text = stripAnsi(buffer).trim();
      if (text) onLog({ level, message: text.slice(0, 4000) });
    });
  };

  forward(child.stdout, 'game');
  forward(child.stderr, 'game');

  watcher.on('minecraft-window-ready', () => {
    onLog({ level: 'info', message: 'Игровое окно открыто.' });
  });
  watcher.on('error', (error) => {
    onLog({ level: 'error', message: `Ошибка процесса Minecraft: ${error.message}` });
  });
  watcher.on('minecraft-exit', (info) => {
    onExit(info);
  });

  return watcher;
}

/**
 * Собирает параметры запуска (включая javaagent для Ely.by).
 * Вынесено отдельно, чтобы аргументы можно было проверить без старта игры.
 */
async function buildLaunchOptions({ store, root, auth, java, versionId, onLog = () => {} }) {
  const memory = store.get('memory') || {};
  const min = Math.max(512, Number(memory.min) || 1024);
  const max = Math.max(min, Number(memory.max) || 4096);

  const options = {
    gamePath: root,
    resourcePath: root,
    version: versionId,
    javaPath: java.path,
    minMemory: min,
    maxMemory: max,
    accessToken: auth.accessToken,
    userType: auth.userType || 'mojang',
    gameProfile: auth.gameProfile,
    properties: Array.isArray(auth.properties) ? auth.properties : [],
    launcherName: 'SarayLauncher',
    launcherBrand: '1.0.0',
    versionType: 'release',
    ignoreInvalidMinecraftCertificates: true,
    extraExecOption: { cwd: root, detached: true },
  };

  const account = store.get('account');
  if (account?.type === 'elyby') {
    const jar = await ensureAuthlibInjector(root, onLog);
    if (jar) {
      options.yggdrasilAgent = { jar, server: ELY_INJECTOR_API_ROOT };
      onLog({ level: 'info', message: 'authlib-injector подключён (Ely.by).' });
    }
  }

  return options;
}

async function launchGame({ store, root, auth, java, versionId, onLog = () => {}, onExit = () => {} }) {
  const options = await buildLaunchOptions({ store, root, auth, java, versionId, onLog });
  const { minMemory, maxMemory } = options;

  onLog({
    level: 'info',
    message: `Запуск ${versionId} · Java ${java.majorVersion} (${java.path}) · RAM ${minMemory}–${maxMemory} МБ`,
  });
  if (java.majorVersion !== 21) {
    onLog({
      level: 'warn',
      message: `Рекомендуется Java 21, используется Java ${java.majorVersion}. ` +
        'При проблемах со стабильностью установите Java 21 в настройках.',
    });
  }

  const child = await launch(options);
  if (!child) throw new Error('Minecraft не запустился: процесс не создан.');
  attachGameProcess(child, onLog, onExit);
  return child;
}

function openFolder(target) {
  // shell подключается в index.js, здесь только проверка/создание.
  return ensureDir(target);
}

module.exports = {
  MINECRAFT_VERSION,
  NEOFORGE_VERSION,
  resolveGamePath,
  ensureGameFiles,
  ensureAuthlibInjector,
  buildLaunchOptions,
  launchGame,
  findInstalledNeoForge,
  isVanillaReady,
  openFolder,
};