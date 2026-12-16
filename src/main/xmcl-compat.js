'use strict';

/**
 * Совместимость undici 7 с @xmcl/installer 6.
 *
 * @xmcl/installer (и его зависимость @xmcl/file-transfer) жёстко закрепляют
 * undici 7, но в нескольких местах вызывают `undici.request(url, { throwOnError: true })`.
 * В undici 7 эта опция удалена, и вызов падает с «invalid throwOnError» —
 * ломаются, например, загрузка манифеста среды выполнения Java и списков версий.
 *
 * Шим снимает лишнюю опцию: в undici 7 проверка статуса всё равно выполняется
 * вызывающим кодом, так что поведение остаётся тем же, что и в undici 6.
 * Патч применяется к общему объекту модуля, поэтому подключать его нужно
 * до первого `require('@xmcl/installer')`.
 */
const undici = require('undici');

if (typeof undici.request === 'function' && !undici.request.__sarayPatched) {
  const originalRequest = undici.request;

  const patched = function request(url, options, ...rest) {
    if (!options || typeof options !== 'object' || !('throwOnError' in options)) {
      return originalRequest(url, options, ...rest);
    }
    const { throwOnError, ...clean } = options;
    return originalRequest(url, clean, ...rest);
  };

  patched.__sarayPatched = true;
  undici.request = patched;
}

module.exports = { patched: Boolean(undici.request?.__sarayPatched) };
