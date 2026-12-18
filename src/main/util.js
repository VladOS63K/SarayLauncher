'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { once } = require('node:events');
const { Agent, RetryAgent } = require('undici');

const USER_AGENT = 'SarayLauncher/1.0.0 (+https://dl.vlados63k.bond/saray/)';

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

class HttpError extends Error {
  constructor(status, url, statusText) {
    super(`HTTP ${status}${statusText ? ` ${statusText}` : ''}: ${url}`);
    this.name = 'HttpError';
    this.status = status;
    this.url = url;
  }
}

class NetworkError extends Error {
  constructor(message, cause) {
    super(message);
    this.name = 'NetworkError';
    this.cause = cause;
  }
}

async function ensureDir(dir) {
  await fsp.mkdir(dir, { recursive: true });
}

async function pathExists(target) {
  try {
    await fsp.access(target);
    return true;
  } catch {
    return false;
  }
}

async function fileSize(file) {
  try {
    const stat = await fsp.stat(file);
    return stat.size;
  } catch {
    return null;
  }
}

async function hashFile(file, algorithm = 'sha1') {
  const hash = crypto.createHash(algorithm);
  const stream = fs.createReadStream(file);
  for await (const chunk of stream) {
    hash.update(chunk);
  }
  return hash.digest('hex');
}

async function writeFileAtomic(file, data) {
  await ensureDir(path.dirname(file));
  const tmp = `${file}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  await fsp.writeFile(tmp, data, { mode: 0o600 });
  await fsp.rename(tmp, file);
}

function timeoutSignal(ms, external) {
  const timeout = AbortSignal.timeout(ms);
  if (!external) return timeout;
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([timeout, external]);
  const controller = new AbortController();
  const abort = () => controller.abort();
  timeout.addEventListener('abort', abort, { once: true });
  external.addEventListener('abort', abort, { once: true });
  return controller.signal;
}

async function fetchResponse(url, options = {}) {
  const { timeout = 20_000, headers, signal, method = 'GET', body, redirect = 'follow' } = options;
  try {
    return await fetch(url, {
      method,
      body,
      redirect,
      headers: {
        'User-Agent': USER_AGENT,
        ...headers,
      },
      signal: timeoutSignal(timeout, signal),
    });
  } catch (error) {
    if (error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
      throw new NetworkError(`Сервер не ответил вовремя: ${url}`, error);
    }
    throw new NetworkError(`Не удалось подключиться к ${url}`, error);
  }
}

async function fetchJson(url, options = {}) {
  const response = await fetchResponse(url, {
    ...options,
    headers: {
      Accept: 'application/json',
      ...(options.headers || {}),
    },
  });
  if (response.status === 304) {
    return { notModified: true, headers: response.headers, data: null };
  }
  if (!response.ok) {
    throw new HttpError(response.status, url, response.statusText);
  }
  const text = await response.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new Error(`Некорректный JSON с ${url}: ${error.message}`);
  }
  return { notModified: false, headers: response.headers, data };
}

/**
 * Скачивает файл во временный путь, проверяет хеш и атомарно переименовывает.
 * Сетевые сбои повторяются: в наборе эмоций больше полутора тысяч файлов,
 * и одиночный таймаут не должен оставлять список недокачанным.
 * @returns {Promise<{sha1: string, size: number, headers: Headers}>}
 */
async function downloadFile(url, destination, options = {}) {
  const attempts = Math.max(1, Number(options.retries ?? 2) + 1);
  let lastError = null;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await downloadFileOnce(url, destination, options);
    } catch (error) {
      lastError = error;
      const retriable = !(error instanceof HttpError && error.status >= 400 && error.status < 500)
        && !/повреждён/.test(String(error.message || ''));
      if (attempt >= attempts || !retriable) break;
      await new Promise((resolve) => setTimeout(resolve, 600 * attempt));
    }
  }
  throw lastError;
}

async function downloadFileOnce(url, destination, options = {}) {
  const {
    onProgress,
    expectedSha1,
    expectedSize,
    timeout = 60_000,
    headers,
    signal,
  } = options;

  await ensureDir(path.dirname(destination));
  const tmp = `${destination}.${crypto.randomBytes(6).toString('hex')}.part`;
  const sha1 = crypto.createHash('sha1');
  let received = 0;
  let total = expectedSize && expectedSize > 0 ? expectedSize : 0;

  let stream;
  try {
    const response = await fetchResponse(url, { timeout, headers, signal });
    if (!response.ok) throw new HttpError(response.status, url, response.statusText);
    if (!response.body) throw new Error(`Пустой ответ от ${url}`);

    const contentLength = Number(response.headers.get('content-length'));
    if (Number.isFinite(contentLength) && contentLength > 0) total = contentLength;

    const out = fs.createWriteStream(tmp);
    try {
      for await (const chunk of response.body) {
        sha1.update(chunk);
        received += chunk.length;
        if (!out.write(chunk)) await once(out, 'drain');
        if (onProgress) {
          onProgress({
            received,
            total,
            percent: total > 0 ? Math.min(100, (received / total) * 100) : 0,
          });
        }
      }
    } finally {
      out.end();
      await once(out, 'close');
    }

    const digest = sha1.digest('hex');
    if (expectedSha1 && digest.toLowerCase() !== expectedSha1.toLowerCase()) {
      throw new Error(
        `Файл повреждён (SHA1 не совпал): ${path.basename(destination)}\n` +
        `ожидался ${expectedSha1}, получен ${digest}`,
      );
    }
    if (expectedSize && received !== expectedSize) {
      throw new Error(
        `Файл повреждён (размер не совпал): ${path.basename(destination)} ` +
        `(${received} вместо ${expectedSize} байт)`,
      );
    }

    await fsp.rename(tmp, destination);
    return { sha1: digest, size: received, headers: response.headers };
  } catch (error) {
    stream = null;
    try {
      await fsp.unlink(tmp);
    } catch {
      // Игнорируем: временного файла могло не быть.
    }
    throw error;
  }
}

function toInt(value, fallback = 0) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Параллельная обработка с ограничением: 1624 файла эмоций последовательно
 * означали бы минуты ожидания даже при быстром сервере.
 */
async function mapPool(items, limit, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  const size = Math.max(1, Math.min(Number(limit) || 1, items.length));
  const workers = Array.from({ length: size }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * Текст ошибки для журнала и UI. Загрузчики бросают AggregateError без message —
 * без разбора вложенных причин пользователь видит пустое «Неизвестная ошибка».
 */
function errorText(error) {
  if (!error) return 'Неизвестная ошибка';
  if (error.message) return error.message;
  if (Array.isArray(error.errors) && error.errors.length) {
    const nested = [...new Set(error.errors.map((item) => item?.message || String(item)).filter(Boolean))];
    if (nested.length) {
      const head = nested.slice(0, 3).join('; ');
      return error.errors.length > nested.length
        ? `${head} (всего ошибок: ${error.errors.length})`
        : head;
    }
  }
  return error.name && error.name !== 'Error' ? error.name : 'Неизвестная ошибка';
}

function stripAnsi(text) {
  // eslint-disable-next-line no-control-regex
  return String(text).replace(/\u001B\[[0-?]*[ -/]*[@-~]/g, '');
}

function isHttpUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

function basenameSafe(name) {
  return path.basename(String(name).replace(/\\/g, '/')).trim();
}

module.exports = {
  USER_AGENT,
  HttpError,
  NetworkError,
  ensureDir,
  pathExists,
  fileSize,
  hashFile,
  writeFileAtomic,
  fetchResponse,
  fetchJson,
  downloadFile,
  getDownloadsDispatcher,
  toInt,
  mapPool,
  errorText,
  stripAnsi,
  isHttpUrl,
  basenameSafe,
};