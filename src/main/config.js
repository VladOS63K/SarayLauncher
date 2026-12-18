'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const DEFAULT_MODS_URL = 'https://dl.vlados63k.bond/saray/mods/';
const DEFAULT_EMOTES_URL = 'https://dl.vlados63k.bond/saray/emotes/';

/** Сервер сборки: добавляется в список серверов при запуске игры. */
const SERVER_ENTRY = { name: 'СарайMINE', ip: '130.61.178.90' };

/**
 * Эмоции лежат рядом с модами на том же сервере, поэтому адрес выводим
 * из адреса модов — если пользователь сменит сервер сборки, поменяется и он.
 */
function resolveEmotesUrl(modsBaseUrl) {
  const raw = String(modsBaseUrl || '').trim();
  if (/\/mods\/?$/i.test(raw)) return raw.replace(/\/mods\/?$/i, '/emotes/');
  return DEFAULT_EMOTES_URL;
}

/**
 * Стартовые значения памяти: примерно половина ОЗУ, но не больше 8 ГБ.
 * Завышенный -Xmx на слабой машине приводит к тому, что игру убивает
 * системный OOM-killer, а не сама Java.
 */
function defaultMemory() {
  const totalMb = Math.floor(os.totalmem() / (1024 * 1024));
  const half = Math.floor((totalMb * 0.5) / 512) * 512;
  const max = Math.min(8192, Math.max(2048, half || 2048));
  return {
    min: Math.min(1024, max),
    max,
  };
}

/** Максимум памяти, который безопасно выделять игре на этой машине (60% ОЗУ). */
function memoryCeiling() {
  const totalMb = Math.floor(os.totalmem() / (1024 * 1024));
  return Math.min(8192, Math.max(2048, Math.floor((totalMb * 0.6) / 512) * 512));
}

function defaults() {
  return {
    account: null,
    clientToken: null,
    memory: defaultMemory(),
    javaPath: null,
    gamePath: null,
    autoUpdateMods: true,
    autoUpdateEmotes: true,
    modsBaseUrl: DEFAULT_MODS_URL,
    versionId: null,
    window: { width: 1120, height: 720 },
  };
}

function mergeConfig(base, patch) {
  if (!patch || typeof patch !== 'object') return base;
  const result = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value && typeof value === 'object' && !Array.isArray(value)
      && base[key] && typeof base[key] === 'object' && !Array.isArray(base[key])) {
      result[key] = { ...base[key], ...value };
    } else {
      result[key] = value;
    }
  }
  return result;
}

class ConfigStore {
  constructor(userDataDir) {
    this.dir = userDataDir;
    this.file = path.join(userDataDir, 'config.json');
    this.data = defaults();
    this.load();
  }

  load() {
    try {
      const raw = fs.readFileSync(this.file, 'utf8');
      const parsed = JSON.parse(raw);
      this.data = mergeConfig(defaults(), parsed);
    } catch {
      this.data = defaults();
    }
    return this.data;
  }

  get all() {
    return this.data;
  }

  get(key) {
    return this.data[key];
  }

  set(key, value) {
    this.data[key] = value;
    this.save();
  }

  patch(patch) {
    this.data = mergeConfig(this.data, patch);
    this.save();
    return this.data;
  }

  save() {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } catch (error) {
      console.error('[config] не удалось сохранить конфигурацию:', error);
    }
  }
}

module.exports = {
  ConfigStore,
  DEFAULT_MODS_URL,
  DEFAULT_EMOTES_URL,
  SERVER_ENTRY,
  resolveEmotesUrl,
  defaultMemory,
  memoryCeiling,
};