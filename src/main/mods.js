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
} = require('./util');

const STATE_DIR = '.saray';
const STATE_FILE = 'mods-state.json';
const HASH_FIELDS = [
  ['sha1', ['sha1', 'sha1sum', 'hash']],
  ['sha256', ['sha256', 'sha256sum']],
  ['md5', ['md5', 'md5sum']],
];

function modsDirectory(gamePath) {
  return path.join(gamePath, 'mods');
}

function statePath(gamePath) {
  return path.join(gamePath, STATE_DIR, STATE_FILE);
}

async function loadState(gamePath) {
  try {
    const raw = await fsp.readFile(statePath(gamePath), 'utf8');
    const parsed = JSON.parse(raw);
    return {
      updatedAt: parsed.updatedAt || null,
      source: parsed.source || null,
      items: parsed.items && typeof parsed.items === 'object' ? parsed.items : {},
    };
  } catch {
    return { updatedAt: null, source: null, items: {} };
  }
}

async function saveState(gamePath, state) {
  const file = statePath(gamePath);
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

async function scanLocalMods(gamePath) {
  const dir = modsDirectory(gamePath);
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
 * Возвращает состояние модов: что установлено, что устарело, чего не хватает.
 * При недоступности сервера возвращает локальный список и текст ошибки.
 */
async function inspectMods(gamePath, baseUrl) {
  const state = await loadState(gamePath);
  const local = await scanLocalMods(gamePath);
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
    directory: modsDirectory(gamePath),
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
 * Синхронизирует папку mods с list.json.
 * Удаляет только файлы, которые ранее поставил сам лаунчер.
 */
async function syncMods(gamePath, baseUrl, onProgress = () => {}) {
  const state = await loadState(gamePath);
  const dir = modsDirectory(gamePath);
  await ensureDir(dir);

  onProgress({ phase: 'check', message: 'Получение списка модов…', percent: 0 });
  const manifest = await fetchManifest(baseUrl);
  const remoteNames = new Set(manifest.items.map((item) => item.name));

  const plan = [];
  for (const item of manifest.items) {
    const file = path.join(dir, item.name);
    const exists = await pathExists(file);
    const size = exists ? await fileSize(file) : null;
    const previous = state.items[item.name];

    let need = !exists;
    let probeInfo = null;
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
      probeInfo = await probeRemote(item.url);
      if (previous) {
        need = remoteChanged(previous, probeInfo);
      } else {
        // Первый проход: файл, уже лежащий локально с тем же размером, не качаем.
        need = !(probeInfo?.size && probeInfo.size === size);
      }
    }

    // Файл в плане, даже если не требует загрузки: нужен для состояния.
    plan.push({ item, need, file, probe: probeInfo });
  }

  const toDownload = plan.filter((entry) => entry.need);
  let completed = 0;
  let totalBytes = 0;
  const failures = [];
  const installed = { ...state.items };

  // Файлы, совпавшие с сервером, но ещё не отмеченные в состоянии
  // (например, папку mods скопировали вручную) — фиксируем, чтобы ими управлять.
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

  for (const entry of toDownload) {
    const { item, file } = entry;
    const index = completed;
    onProgress({
      phase: 'download',
      message: item.name,
      current: index,
      total: toDownload.length,
      percent: toDownload.length ? (index / toDownload.length) * 100 : 0,
      filePercent: 0,
    });

    try {
      const result = await downloadFile(item.url, file, {
        expectedSha1: item.hash?.algorithm === 'sha1' ? item.hash.hash : undefined,
        expectedSize: item.size || undefined,
        timeout: 120_000,
        onProgress: (p) => {
          onProgress({
            phase: 'download',
            message: item.name,
            current: index,
            total: toDownload.length,
            percent: toDownload.length
              ? ((index + p.percent / 100) / toDownload.length) * 100
              : 0,
            filePercent: p.percent,
          });
        },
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
      failures.push(`${item.name}: ${error.message}`);
      if (await pathExists(file) && state.items[item.name]) {
        installed[item.name] = state.items[item.name];
      } else {
        delete installed[item.name];
      }
    } finally {
      completed += 1;
    }
  }

  // Убираем моды, которые лаунчер ставил раньше, но которых больше нет в списке.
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
    source: manifest.url,
    items: installed,
  };
  await saveState(gamePath, nextState);

  onProgress({ phase: 'done', message: 'Моды обновлены', percent: 100 });

  if (failures.length) {
    const error = new Error(`Не удалось обновить ${failures.length} мод(ов):\n${failures.join('\n')}`);
    error.code = 'PARTIAL_SYNC';
    error.details = { failures, removed, downloaded: toDownload.length - failures.length };
    throw error;
  }

  return {
    source: manifest.url,
    downloaded: toDownload.length,
    removed,
    bytes: totalBytes,
    items: manifest.items.length,
    updatedAt: nextState.updatedAt,
  };
}

async function cachedSummary(gamePath) {
  const state = await loadState(gamePath);
  let count = 0;
  try {
    const entries = await fsp.readdir(modsDirectory(gamePath), { withFileTypes: true });
    count = entries.filter((entry) => entry.isFile() && entry.name.endsWith('.jar')).length;
  } catch {
    count = 0;
  }
  return {
    count,
    managed: Object.keys(state.items).length,
    updatedAt: state.updatedAt,
    source: state.source,
  };
}

module.exports = {
  modsDirectory,
  statePath,
  loadState,
  fetchManifest,
  normalizeManifest,
  inspectMods,
  syncMods,
  cachedSummary,
  listJsonUrl,
};