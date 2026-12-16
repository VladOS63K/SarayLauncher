'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
// Патч undici должен загрузиться до @xmcl/installer — см. xmcl-compat.js.
require('./xmcl-compat');
const {
  resolveJava,
  getPotentialJavaLocations,
  fetchJavaRuntimeManifest,
  installJavaRuntimeTask,
} = require('@xmcl/installer');
const { runTask } = require('./tasks');
const { pathExists, ensureDir, getDownloadsDispatcher, errorText } = require('./util');

const RECOMMENDED_MAJOR = 21;
const MINIMUM_MAJOR = 21;
const RUNTIME_TARGET = 'java-runtime-delta'; // Java 21 в манифесте Mojang

function javaExecutable(dir) {
  return process.platform === 'win32'
    ? path.join(dir, 'bin', 'java.exe')
    : path.join(dir, 'bin', 'java');
}

async function findJavaExecutable(dir, depth = 4) {
  const direct = [
    javaExecutable(dir),
    path.join(dir, 'Contents', 'Home', 'bin', process.platform === 'win32' ? 'java.exe' : 'java'),
    path.join(dir, 'jre.bundle', 'Contents', 'Home', 'bin', 'java'),
    path.join(dir, 'jre', 'bin', process.platform === 'win32' ? 'java.exe' : 'java'),
  ];
  for (const candidate of direct) {
    if (await pathExists(candidate)) return candidate;
  }
  if (depth <= 0) return null;

  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name === 'bin' && depth === 1) continue;
    const found = await findJavaExecutable(path.join(dir, entry.name), depth - 1);
    if (found) return found;
  }
  return null;
}

async function walkForJavas(root) {
  const found = [];
  async function walk(dir, depth) {
    if (depth <= 0) return;
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    if (entries.some((entry) => entry.name === 'bin')) {
      const exe = javaExecutable(dir);
      if (await pathExists(exe)) {
        found.push(exe);
        return;
      }
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      await walk(path.join(dir, entry.name), depth - 1);
    }
  }
  await walk(root, 5);
  return found;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function expandGlob(pattern) {
  const absolute = path.isAbsolute(pattern);
  const parts = pattern.split(path.sep).filter((part, index) => !(index === 0 && absolute));
  let bases = [absolute ? path.sep : '.'];

  for (const part of parts) {
    const next = [];
    for (const base of bases) {
      if (!part.includes('*')) {
        next.push(path.join(base, part));
        continue;
      }
      const matcher = new RegExp(`^${part.split('*').map(escapeRegExp).join('.*')}$`);
      let entries = [];
      try {
        entries = fs.readdirSync(base, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (matcher.test(entry.name)) next.push(path.join(base, entry.name));
      }
    }
    bases = next;
  }
  return bases;
}

function platformCandidates() {
  const home = os.homedir();
  if (process.platform === 'win32') {
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    return [
      path.join(pf, 'Java', '*', 'bin', 'java.exe'),
      path.join(pf, 'Eclipse Adoptium', '*', 'bin', 'java.exe'),
      path.join(pf, 'Microsoft', 'jdk-*', 'bin', 'java.exe'),
      path.join(pf, 'Zulu', '*', 'bin', 'java.exe'),
      path.join(pf86, 'Java', '*', 'bin', 'java.exe'),
      path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'Programs', '*', 'bin', 'java.exe'),
      path.join(home, '.jdks', '*', 'bin', 'java.exe'),
    ];
  }
  if (process.platform === 'darwin') {
    return [
      '/Library/Java/JavaVirtualMachines/*/Contents/Home/bin/java',
      path.join(home, 'Library/Java/JavaVirtualMachines/*/Contents/Home/bin/java'),
      path.join(home, '.jdks', '*', 'Contents', 'Home', 'bin', 'java'),
      '/opt/homebrew/opt/openjdk*/bin/java',
    ];
  }
  return [
    '/usr/lib/jvm/*/bin/java',
    '/usr/java/*/bin/java',
    '/opt/java/*/bin/java',
    '/opt/jdk/*/bin/java',
    path.join(home, '.jdks', '*', 'bin', 'java'),
    path.join(home, '.sdkman/candidates/java/*/bin/java'),
    path.join(home, '.local/share/PrismLauncher/java/*/bin/java'),
    path.join(home, '.minecraft/runtime/*/bin/java'),
  ];
}

async function collectCandidates(gamePath, configuredPath) {
  const paths = new Set();

  const add = (p) => {
    if (!p || typeof p !== 'string') return;
    paths.add(path.resolve(p));
  };

  if (configuredPath) {
    const stat = await fsp.stat(configuredPath).catch(() => null);
    if (stat?.isDirectory()) {
      add(javaExecutable(configuredPath));
    } else {
      add(configuredPath);
    }
  }

  for (const exe of await walkForJavas(path.join(gamePath, 'java'))) add(exe);

  if (process.env.JAVA_HOME) {
    add(javaExecutable(process.env.JAVA_HOME));
    add(path.join(process.env.JAVA_HOME, 'Contents', 'Home', 'bin', 'java'));
  }

  try {
    for (const exe of await getPotentialJavaLocations()) add(exe);
  } catch {
    // which/where мог не сработать — не критично.
  }

  for (const pattern of platformCandidates()) {
    for (const candidate of expandGlob(pattern)) add(candidate);
  }

  return [...paths];
}

function scoreJava(info) {
  if (info.majorVersion === RECOMMENDED_MAJOR) return 0;
  if (info.majorVersion > RECOMMENDED_MAJOR) return info.majorVersion - RECOMMENDED_MAJOR;
  return 1000 + (RECOMMENDED_MAJOR - info.majorVersion);
}

async function detectJava(gamePath, configuredPath = null) {
  const candidates = await collectCandidates(gamePath, configuredPath);
  const results = [];
  const seen = new Set();

  await Promise.all(candidates.map(async (candidate) => {
    try {
      const info = await resolveJava(candidate);
      if (!info || seen.has(info.path)) return;
      seen.add(info.path);
      results.push({
        path: info.path,
        version: info.version,
        majorVersion: info.majorVersion,
        suitable: info.majorVersion >= MINIMUM_MAJOR,
        recommended: info.majorVersion === RECOMMENDED_MAJOR,
        score: scoreJava(info),
      });
    } catch {
      // Битый или недоступный java — пропускаем.
    }
  }));

  results.sort((a, b) => a.score - b.score);
  return results;
}

async function installJavaRuntimeOnce(destination, onProgress) {
  await ensureDir(destination);

  const manifest = await fetchJavaRuntimeManifest({ target: RUNTIME_TARGET });
  // Общий dispatcher обязателен: без него file-transfer создаёт отдельный
  // пул соединений под каждый файл (137 файлов JRE) и часть загрузок отваливается.
  const task = installJavaRuntimeTask({
    destination,
    manifest,
    dispatcher: getDownloadsDispatcher(),
  });
  await runTask(task, (update) => {
    const percent = update.total > 0
      ? Math.min(100, (update.progress / update.total) * 100)
      : 0;
    onProgress({
      stage: 'java',
      title: 'Установка Java 21',
      detail: update.path ? path.basename(update.path) : 'Загрузка среды выполнения',
      percent,
    });
  });

  // @xmcl/installer не применяет флаг executable из манифеста Mojang,
  // поэтому на Linux/macOS java остаётся без права на запуск и игра не стартует.
  if (process.platform !== 'win32') {
    const executables = Object.entries(manifest.files || {})
      .filter(([, entry]) => entry && entry.executable && entry.type === 'file')
      .map(([file]) => path.join(destination, file));
    await Promise.all(executables.map((file) => fsp.chmod(file, 0o755).catch(() => {})));
  }

  const exe = await findJavaExecutable(destination);
  if (!exe) {
    throw new Error('Среда выполнения скачана, но файл bin/java не найден.');
  }
  const info = await resolveJava(exe);
  if (!info || info.majorVersion !== RECOMMENDED_MAJOR) {
    throw new Error(`Среда выполнения установлена, но не запускается (${exe}).`);
  }
  return {
    path: exe,
    version: info.version,
    majorVersion: info.majorVersion,
    installed: true,
  };
}

/**
 * Ставит Java 21. Сеть до Mojang бывает нестабильной, поэтому делаем две попытки,
 * а недокачанные файлы удаляем — иначе следующая проверка увидит «Java есть»,
 * хотя запустить её нельзя.
 */
async function installJavaRuntime(gamePath, onProgress) {
  const destination = path.join(gamePath, 'java', RUNTIME_TARGET);
  const attempts = 2;
  let lastError = null;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await installJavaRuntimeOnce(destination, onProgress);
    } catch (error) {
      lastError = error;
      await fsp.rm(destination, { recursive: true, force: true }).catch(() => {});
      if (attempt < attempts) {
        onProgress({
          stage: 'java',
          title: 'Установка Java 21',
          detail: 'Загрузка не удалась, повторяем…',
          percent: 0,
        });
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    }
  }

  const error = new Error(`Не удалось установить Java 21: ${errorText(lastError)}`);
  error.details = lastError?.details || null;
  throw error;
}

/**
 * Возвращает подходящую Java для сборки: настроенную вручную, найденную в системе
 * или скачанную с Mojang. Рекомендуется Java 21, но подходит и более новая.
 */
async function ensureJava(store, gamePath, onProgress = () => {}) {
  const configured = store.get('javaPath');
  if (configured) {
    try {
      const info = await resolveJava(configured);
      if (info && info.majorVersion >= MINIMUM_MAJOR) {
        return {
          path: info.path,
          version: info.version,
          majorVersion: info.majorVersion,
          recommended: info.majorVersion === RECOMMENDED_MAJOR,
        };
      }
    } catch {
      // Настройка устарела — ищем дальше.
    }
  }

  const detected = await detectJava(gamePath, null);
  const suitable = detected.find((java) => java.suitable);
  if (suitable) {
    // Java 21 — рекомендуемая, но более новая тоже запускает сборку:
    // не тянем лишние 180 МБ, если на машине уже есть подходящая Java.
    return {
      path: suitable.path,
      version: suitable.version,
      majorVersion: suitable.majorVersion,
      recommended: suitable.majorVersion === RECOMMENDED_MAJOR,
    };
  }

  onProgress({
    stage: 'java',
    title: 'Установка Java 21',
    detail: 'Подходящая Java не найдена — скачиваем среду выполнения Mojang',
    percent: 0,
  });

  if (!detected.length) {
    // Ничего не найдено: остаётся только скачать.
    const installed = await installJavaRuntime(gamePath, onProgress);
    store.set('javaPath', installed.path);
    return installed;
  }

  // Есть только Java старее 21 — пробуем поставить рекомендуемую, при неудаче
  // запускаем на том, что есть (Minecraft потребует минимум Java 21).
  try {
    const installed = await installJavaRuntime(gamePath, onProgress);
    store.set('javaPath', installed.path);
    return installed;
  } catch (error) {
    const fallbackJava = detected[0];
    return {
      path: fallbackJava.path,
      version: fallbackJava.version,
      majorVersion: fallbackJava.majorVersion,
      recommended: false,
      fallback: true,
      installError: errorText(error),
    };
  }
}

module.exports = {
  RECOMMENDED_MAJOR,
  RUNTIME_TARGET,
  detectJava,
  ensureJava,
  installJavaRuntime,
  findJavaExecutable,
};