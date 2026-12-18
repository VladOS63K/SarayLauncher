'use strict';

const fsp = require('node:fs/promises');
const path = require('node:path');
const {
  ensureDir,
  pathExists,
  fileSize,
  hashFile,
  fetchJson,
  fetchResponse,
  downloadFile,
  basenameSafe,
  isHttpUrl,
  toInt,
  mapPool,
  errorText,
} = require('./util');

const STATE_DIR = '.saray';
const HASH_FIELDS = [
  ['sha1', ['sha1', 'sha1sum', 'hash']],
  ['sha256', ['sha256', 'sha256sum']],
  ['md5', ['md5', 'md5sum']],
];

/**
 * Набор файлов, который лаунчер держит в актуальном состоянии.
 * `probeIntervalMs` — как часто сверять уже скачанные файлы с сервером
 * (в списке только имена, поэтому сверка — это HEAD-запрос на каждый файл).
 */
const MODS_COLLECTION = {
  key: 'mods',
  label: 'Моды',
  dir: 'mods',
  stateFile: 'mods-state.json',
  extensions: ['.jar'],
  probeIntervalMs: 0,
};

const EMOTES_COLLECTION = {
  key: 'emotes',
  label: 'Эмоции',
  dir: 'emotes',
  stateFile: 'emotes-state.json',
  extensions: null, // .json + .png и что угодно ещё
  probeIntervalMs: 12 * 60 * 60 * 1000,
};

const DOWNLOAD_CONCURRENCY = 6;
const PROBE_CONCURRENCY = 12;

function collectionDir(gamePath, collection = MODS_COLLECTION) {
  return path.join(gamePath, collection.dir || 'mods');
}

function modsDirectory(gamePath) {
  return collectionDir(gamePath, MODS_COLLECTION);
}

function statePath(gamePath, collection = MODS_COLLECTION) {
  return path.join(gamePath, STATE_DIR, collection.stateFile || 'mods-state.json');
}

async function loadState(gamePath, collection = MODS_COLLECTION) {
  try {
    const raw = await fsp.readFile(statePath(gamePath, collection), 'utf8');
    const parsed = JSON.parse(raw);
    return {
      updatedAt: parsed.updatedAt || null,
      checkedAt: parsed.checkedAt || null,
      source: parsed.source || null,
      items: parsed.items && typeof parsed.items === 'object' ? parsed.items : {},
    };
  } catch {
    return { updatedAt: null, checkedAt: null, source: null, items: {} };
  }
}

async function saveState(gamePath, collection, state) {
  const file = statePath(gamePath, collection);
  await ensureDir(path.dirname(file));
  const tmp = `${file}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(state, null, 2));
  await fsp.rename(tmp, file);
}

function normalizeHash(value) {
  if (!value) return null;
  const text = String(value).trim().toLowerCase().replace(/^(sha1|sha256|md5):/, '');
  return /^[a-f0-9]{32,128}$/.test(text) ? text : null;
}

function pickHash(item) {
  for (const [algorithm, fields] of HASH_FIELDS) {
    for (const field of fields) {
      const hash = normalizeHash(item[field]);
      if (hash) return { algorithm, hash };
    }
  }
  return null;
}

function pickName(item, url) {
  const raw = item.name || item.file || item.filename || item.path || item.jar;
  let name = '';
  if (typeof raw === 'string' && raw.trim()) {
    name = basenameSafe(raw);
  } else if (url) {
    try {
      name = basenameSafe(decodeURIComponent(new URL(url).pathname));
    } catch {
      name = '';
    }
  }
  name = name.replace(/[\u0000-\u001f]/g, '');
  if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
    return null;
  }
  return name;
}

function pickUrl(item, baseUrl, name) {
  const raw = item.url || item.download || item.downloadUrl || item.link || item.href || item.src;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      return new URL(raw.trim(), baseUrl).href;
    } catch {
      return null;
    }
  }
  if (!name) return null;
  try {
    return new URL(name, baseUrl).href;
  } catch {
    return null;
  }
}

function normalizeManifest(data, baseUrl) {
  let list = [];
  if (Array.isArray(data)) {
    list = data;
  } else if (data && typeof data === 'object') {
    const candidate = data.mods || data.files || data.list || data.entries || data.items;
    if (Array.isArray(candidate)) {
      list = candidate;
    } else if (candidate && typeof candidate === 'object') {
      list = Object.entries(candidate).map(([name, value]) => (
        typeof value === 'string'
          ? { name, url: value }
          : { name, ...(value && typeof value === 'object' ? value : {}) }
      ));
    }
  }

  const items = [];
  const seen = new Set();
  for (const entry of list) {
    // list.json может быть просто списком имён файлов: ["mod-1.0.jar", ...].
    const item = typeof entry === 'string' ? { name: entry } : entry;
    if (!item || typeof item !== 'object') continue;
    if (item.enabled === false || item.disabled === true) continue;

    const hashed = pickHash(item);
    const name = pickName(item, item.url || item.download || item.link);
    if (!name) continue;
    const url = pickUrl(item, baseUrl, name);
    if (!url || !isHttpUrl(url)) continue;
    if (seen.has(name)) continue;
    seen.add(name);

    items.push({
      name,
      url,
      sha1: hashed?.algorithm === 'sha1' ? hashed.hash : null,
      hash: hashed,
      size: item.size != null ? toInt(item.size, 0) || null : null,
      version: item.version || item.ver || null,
      description: item.description || null,
    });
  }
  return items;
}

function listJsonUrl(baseUrl) {
  const trimmed = String(baseUrl || '').trim();
  if (/\.json($|\?)/i.test(trimmed)) return trimmed;
  return new URL('list.json', trimmed.endsWith('/') ? trimmed : `${trimmed}/`).href;
}

async function fetchManifest(baseUrl, timeout = 20_000) {
  const url = listJsonUrl(baseUrl);
  const { data } = await fetchJson(url, { timeout });
  const items = normalizeManifest(data, url);
  return { url, items, raw: data };
}

function statusFor(item, local, previous) {
  if (!local.exists) return 'new';
  if (item.sha1) {
    if (previous && previous.sha1 === item.sha1 && (!item.size || local.size === item.size)) {
      return 'ok';
    }
    return 'update';
  }
  if (item.size && local.size !== item.size) return 'update';
  if (previous && item.size && local.size === item.size) return 'ok';
  if (previous) return 'ok';
  return 'ok';
}

async function scanLocalMods(gamePath, collection = MODS_COLLECTION) {
  const dir = collectionDir(gamePath, collection);
  const result = new Map();
  let entries = [];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return result;
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (entry.name.endsWith('.part')) continue;
    const file = path.join(dir, entry.name);
    result.set(entry.name, { exists: true, size: await fileSize(file), file });
  }
  return result;
}

/**
 * Возвращает состояние набора: что установлено, что устарело, чего не хватает.
 * При недоступности сервера возвращает локальный список и текст ошибки.
 */
async function inspectCollection(gamePath, baseUrl, { collection = MODS_COLLECTION } = {}) {
  const state = await loadState(gamePath, collection);
  const local = await scanLocalMods(gamePath, collection);
  let manifest = null;
  let error = null;

  try {
    manifest = await fetchManifest(baseUrl);
  } catch (e) {
    error = e.message;
  }

  const items = [];
  const managed = new Set(Object.keys(state.items));

  if (manifest) {
    for (const item of manifest.items) {
      const lm = local.get(item.name);
      const previous = state.items[item.name];
      items.push({
        name: item.name,
        url: item.url,
        size: item.size,
        version: item.version,
        status: statusFor(item, lm || { exists: false, size: null }, previous),
      });
      managed.delete(item.name);
    }
  } else {
    for (const [name, info] of Object.entries(state.items)) {
      const lm = local.get(name);
      items.push({
        name,
        size: info.size || lm?.size || null,
        version: info.version || null,
        status: lm?.exists ? 'ok' : 'new',
        offline: true,
      });
    }
  }

  // Локальные файлы, которыми лаунчер не управляет (добавлены вручную).
  for (const [name, info] of local) {
    if (manifest && manifest.items.some((item) => item.name === name)) continue;
    if (state.items[name]) continue;
    items.push({ name, size: info.size, status: 'user', version: null });
  }

  items.sort((a, b) => a.name.localeCompare(b.name, 'ru'));

  return {
    items,
    error,
    serverOnline: Boolean(manifest),
    updatedAt: state.updatedAt,
    source: manifest?.url || state.source || listJsonUrl(baseUrl),
    directory: collectionDir(gamePath, collection),
    collection: collection.key,
    counts: {
      total: items.length,
      ok: items.filter((item) => item.status === 'ok').length,
      update: items.filter((item) => item.status === 'update').length,
      new: items.filter((item) => item.status === 'new').length,
      user: items.filter((item) => item.status === 'user').length,
    },
  };
}

async function probeRemote(url) {
  try {
    const response = await fetchResponse(url, { method: 'HEAD', timeout: 15_000 });
    if (!response.ok) return null;
    const size = Number(response.headers.get('content-length'));
    return {
      size: Number.isFinite(size) && size > 0 ? size : null,
      etag: response.headers.get('etag'),
      lastModified: response.headers.get('last-modified'),
    };
  } catch {
    return null;
  }
}

function remoteChanged(previous, probe) {
  if (!probe) return false;
  if (previous.etag && probe.etag && previous.etag !== probe.etag) return true;
  if (previous.lastModified && probe.lastModified && previous.lastModified !== probe.lastModified) return true;
  if (previous.size && probe.size && previous.size !== probe.size) return true;
  return false;
}

/**
 * Синхронизирует папку набора (`mods`, `emotes`) с его list.json.
 * Удаляет только файлы, которые ранее поставил сам лаунчер.
 *
 * `force` — сверять с сервером файлы, даже если проверяли недавно.
 */
async function syncCollection(gamePath, baseUrl, {
  collection = MODS_COLLECTION,
  onProgress = () => {},
  force = false,
} = {}) {
  const label = collection.label || 'файлы';
  const state = await loadState(gamePath, collection);
  const dir = collectionDir(gamePath, collection);
  await ensureDir(dir);

  onProgress({ phase: 'check', message: 'Получение списка…', percent: 0 });
  const manifest = await fetchManifest(baseUrl);
  const remoteNames = new Set(manifest.items.map((item) => item.name));

  const interval = Number(collection.probeIntervalMs) || 0;
  const recentlyChecked = !force
    && interval > 0
    && Boolean(state.checkedAt)
    && Date.now() - state.checkedAt < interval;

  const plan = [];
  const toProbe = [];
  let skippedProbe = false;

  for (const item of manifest.items) {
    const file = path.join(dir, item.name);
    const exists = await pathExists(file);
    const size = exists ? await fileSize(file) : null;
    const previous = state.items[item.name];

    let need = !exists;
    if (!need && item.hash) {
      if (previous?.sha1 === item.hash.hash && (!item.size || size === item.size)) {
        need = false;
      } else if (item.hash.algorithm === 'sha1' && (!item.size || size === item.size)) {
        const actual = await hashFile(file, 'sha1');
        need = actual.toLowerCase() !== item.hash.hash.toLowerCase();
      } else {
        const actual = await hashFile(file, item.hash.algorithm);
        need = actual.toLowerCase() !== item.hash.hash.toLowerCase();
      }
    } else if (!need && item.size) {
      need = size !== item.size;
    } else if (!need && !item.hash && !item.size) {
      // В списке только имена файлов — сверяемся с заголовками сервера.
      if (previous && recentlyChecked) {
        skippedProbe = true;
      } else {
        toProbe.push(item.name);
      }
    }

    // Файл в плане, даже если не требует загрузки: нужен для состояния.
    plan.push({ item, need, file, size, previous, probe: null });
  }

  let probed = false;
  if (toProbe.length) {
    probed = true;
    const probeNames = new Set(toProbe);
    const targets = plan.filter((entry) => probeNames.has(entry.item.name));
    const probes = await mapPool(targets, PROBE_CONCURRENCY, (entry) => probeRemote(entry.item.url));
    targets.forEach((entry, index) => {
      const probe = probes[index];
      entry.probe = probe;
      if (entry.previous) {
        entry.need = remoteChanged(entry.previous, probe);
      } else {
        // Первый проход: файл, уже лежащий локально с тем же размером, не качаем.
        entry.need = !(probe?.size && probe.size === entry.size);
      }
    });
  }

  const toDownload = plan.filter((entry) => entry.need);
  const total = toDownload.length;
  let completed = 0;
  let totalBytes = 0;
  const failures = [];
  const installed = { ...state.items };

  const report = (message, extra = {}) => {
    onProgress({
      phase: 'download',
      message,
      current: completed,
      total,
      percent: total ? Math.min(100, (completed / total) * 100) : 0,
      ...extra,
    });
  };

  // Файлы, совпавшие с сервером, но ещё не отмеченные в состоянии
  // (например, папку скопировали вручную) — фиксируем, чтобы ими управлять.
  for (const entry of plan) {
    if (entry.need || installed[entry.item.name]) continue;
    try {
      const stat = await fsp.stat(entry.file);
      installed[entry.item.name] = {
        sha1: await hashFile(entry.file, 'sha1'),
        size: stat.size,
        version: entry.item.version || null,
        etag: entry.probe?.etag || null,
        lastModified: entry.probe?.lastModified || null,
        url: entry.item.url,
      };
    } catch {
      // Файл мог исчезнуть между проверкой и чтением.
    }
  }

  await mapPool(toDownload, DOWNLOAD_CONCURRENCY, async (entry) => {
    const { item, file } = entry;
    report(item.name, { filePercent: 0 });

    try {
      const result = await downloadFile(item.url, file, {
        expectedSha1: item.hash?.algorithm === 'sha1' ? item.hash.hash : undefined,
        expectedSize: item.size || undefined,
        timeout: 120_000,
        onProgress: (p) => report(item.name, { filePercent: p.percent }),
      });

      if (item.hash && item.hash.algorithm !== 'sha1') {
        const actual = await hashFile(file, item.hash.algorithm);
        if (actual.toLowerCase() !== item.hash.hash.toLowerCase()) {
          await fsp.unlink(file).catch(() => {});
          throw new Error(`SHA256/MD5 не совпал: ${item.name}`);
        }
      }

      installed[item.name] = {
        sha1: result.sha1,
        size: result.size,
        version: item.version || null,
        etag: result.headers.get('etag') || null,
        lastModified: result.headers.get('last-modified') || null,
        url: item.url,
      };
      totalBytes += result.size;
    } catch (error) {
      failures.push(`${item.name}: ${errorText(error)}`);
      if (await pathExists(file) && state.items[item.name]) {
        installed[item.name] = state.items[item.name];
      } else {
        delete installed[item.name];
      }
    } finally {
      completed += 1;
      report(item.name);
    }
  });

  // Убираем файлы, которые лаунчер ставил раньше, но которых больше нет в списке.
  const removed = [];
  for (const name of Object.keys(state.items)) {
    if (remoteNames.has(name)) continue;
    const file = path.join(dir, name);
    try {
      await fsp.unlink(file);
      removed.push(name);
    } catch {
      // Файла уже нет.
    }
    delete installed[name];
  }

  // Мусор от прерванных загрузок.
  try {
    const entries = await fsp.readdir(dir);
    await Promise.all(entries
      .filter((name) => name.endsWith('.part'))
      .map((name) => fsp.unlink(path.join(dir, name)).catch(() => {})));
  } catch {
    // Папки может не быть — не критично.
  }

  const nextState = {
    updatedAt: Date.now(),
    // Время последней сверки с сервером: если часть файлов мы намеренно
    // не проверяли, оставляем прежнее значение, чтобы интервал истёк сам.
    checkedAt: failures.length || skippedProbe ? (state.checkedAt || null) : Date.now(),
    source: manifest.url,
    items: installed,
  };
  await saveState(gamePath, collection, nextState);

  onProgress({ phase: 'done', message: `${label} обновлены`, percent: 100 });

  if (failures.length) {
    const error = new Error(`${label}: не удалось обновить ${failures.length} файл(ов):\n${failures.join('\n')}`);
    error.code = 'PARTIAL_SYNC';
    error.details = { failures, removed, downloaded: total - failures.length };
    throw error;
  }

  return {
    source: manifest.url,
    downloaded: total,
    removed,
    bytes: totalBytes,
    items: manifest.items.length,
    updatedAt: nextState.updatedAt,
    checkedAt: nextState.checkedAt,
    collection: collection.key,
  };
}

async function cachedSummary(gamePath, collection = MODS_COLLECTION) {
  const state = await loadState(gamePath, collection);
  const extensions = collection.extensions;
  let count = 0;
  try {
    const entries = await fsp.readdir(collectionDir(gamePath, collection), { withFileTypes: true });
    count = entries.filter((entry) => {
      if (!entry.isFile()) return false;
      if (!extensions) return true;
      const name = entry.name.toLowerCase();
      return extensions.some((ext) => name.endsWith(ext));
    }).length;
  } catch {
    count = 0;
  }
  return {
    count,
    managed: Object.keys(state.items).length,
    updatedAt: state.updatedAt,
    checkedAt: state.checkedAt,
    source: state.source,
    collection: collection.key,
  };
}

/* ---------- обёртки для привычных вызовов ---------- */

function inspectMods(gamePath, baseUrl) {
  return inspectCollection(gamePath, baseUrl, { collection: MODS_COLLECTION });
}

function syncMods(gamePath, baseUrl, onProgress = () => {}) {
  return syncCollection(gamePath, baseUrl, { collection: MODS_COLLECTION, onProgress });
}

module.exports = {
  MODS_COLLECTION,
  EMOTES_COLLECTION,
  modsDirectory,
  collectionDir,
  statePath,
  loadState,
  fetchManifest,
  normalizeManifest,
  inspectCollection,
  inspectMods,
  syncCollection,
  syncMods,
  cachedSummary,
  listJsonUrl,
};