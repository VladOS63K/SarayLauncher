'use strict';

const api = window.saray;
const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

const el = {
  titleVersion: $('#titleVersion'),
  winMin: $('#winMin'),
  winMax: $('#winMax'),
  winClose: $('#winClose'),
  accountCard: $('#accountCard'),
  accountAvatar: $('#accountAvatar'),
  accountName: $('#accountName'),
  accountType: $('#accountType'),
  navModsCount: $('#navModsCount'),
  playBtn: $('#playBtn'),
  playLabel: $('#playLabel'),
  playHint: $('#playHint'),
  heroMods: $('#heroMods'),
  statRam: $('#statRam'),
  statJava: $('#statJava'),
  statMods: $('#statMods'),
  dotAccount: $('#dotAccount'),
  dotGame: $('#dotGame'),
  dotNeo: $('#dotNeo'),
  dotMods: $('#dotMods'),
  statusAccount: $('#statusAccount'),
  statusGame: $('#statusGame'),
  statusNeo: $('#statusNeo'),
  statusMods: $('#statusMods'),
  progressCard: $('#progressCard'),
  progressPercent: $('#progressPercent'),
  progressBar: $('#progressBar'),
  progressTitle: $('#progressTitle'),
  progressDetail: $('#progressDetail'),
  progressStage: $('#progressStage'),
  console: $('#console'),
  consoleBody: $('#consoleBody'),
  logCount: $('#logCount'),
  clearLog: $('#clearLog'),
  toggleLog: $('#toggleLog'),
  checkFilesBtn: $('#checkFilesBtn'),
  modsSource: $('#modsSource'),
  modsBanner: $('#modsBanner'),
  modsRefresh: $('#modsRefresh'),
  modsSync: $('#modsSync'),
  modsTotal: $('#modsTotal'),
  modsOk: $('#modsOk'),
  modsUpdates: $('#modsUpdates'),
  modsMissing: $('#modsMissing'),
  modsUser: $('#modsUser'),
  modsList: $('#modsList'),
  emotesInfo: $('#emotesInfo'),
  emotesTotal: $('#emotesTotal'),
  emotesSync: $('#emotesSync'),
  memMin: $('#memMin'),
  memMax: $('#memMax'),
  memRange: $('#memRange'),
  ramHint: $('#ramHint'),
  javaInfo: $('#javaInfo'),
  javaDetect: $('#javaDetect'),
  javaInstall: $('#javaInstall'),
  javaPick: $('#javaPick'),
  javaAuto: $('#javaAuto'),
  gamePathText: $('#gamePathText'),
  pickGameDir: $('#pickGameDir'),
  openGameDir: $('#openGameDir'),
  openModsDir: $('#openModsDir'),
  openEmotesDir: $('#openEmotesDir'),
  openLogsDir: $('#openLogsDir'),
  autoMods: $('#autoMods'),
  autoEmotes: $('#autoEmotes'),
  modsUrl: $('#modsUrl'),
  saveSettings: $('#saveSettings'),
  aboutVersion: $('#aboutVersion'),
  aboutModsHost: $('#aboutModsHost'),
  openConfigDir: $('#openConfigDir'),
  openCrashDir: $('#openCrashDir'),
  settingsAvatar: $('#settingsAvatar'),
  settingsAccountName: $('#settingsAccountName'),
  settingsAccountType: $('#settingsAccountType'),
  settingsAccountBtn: $('#settingsAccountBtn'),
  settingsLogout: $('#settingsLogout'),
  accountModal: $('#accountModal'),
  offlineForm: $('#offlineForm'),
  elyForm: $('#elyForm'),
  offlineNick: $('#offlineNick'),
  offlineSubmit: $('#offlineSubmit'),
  elyUser: $('#elyUser'),
  elyPass: $('#elyPass'),
  elyTotp: $('#elyTotp'),
  elyTotpWrap: $('#elyTotpWrap'),
  elyHint: $('#elyHint'),
  elySubmit: $('#elySubmit'),
  authError: $('#authError'),
  elySite: $('#elySite'),
  toasts: $('#toasts'),
};

const state = {
  data: null,
  busy: false,
  running: false,
  modsBusy: false,
  mods: null,
  emotesBusy: false,
  emotes: null,
  view: 'play',
  authTab: 'offline',
  logCount: 0,
};

/* ---------- helpers ---------- */

class ApiError extends Error {
  constructor(error) {
    super(error?.message || 'Неизвестная ошибка');
    this.code = error?.code || 'ERROR';
    this.details = error?.details || null;
  }
}

async function call(promise) {
  const result = await promise;
  if (!result || !result.ok) throw new ApiError(result?.error);
  return result.data;
}

function toast(message, type = 'info', timeout = 4800) {
  const node = document.createElement('div');
  node.className = `toast is-${type}`;
  node.textContent = message;
  el.toasts.appendChild(node);

  while (el.toasts.children.length > 4) {
    el.toasts.firstElementChild.remove();
  }

  setTimeout(() => {
    node.classList.add('is-out');
    setTimeout(() => node.remove(), 220);
  }, timeout);
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '—';
  if (bytes < 1024) return `${bytes} Б`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} КБ`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} ГБ`;
}

function formatGb(mb) {
  const value = Number(mb) / 1024;
  return `${Number.isInteger(value) ? value : value.toFixed(1)} ГБ`;
}

function timeString(ts) {
  const date = new Date(ts || Date.now());
  return date.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function setText(node, text) {
  if (node && node.textContent !== text) node.textContent = text;
}

function setDot(node, kind) {
  if (!node) return;
  node.classList.remove('is-ok', 'is-warn', 'is-bad');
  if (kind) node.classList.add(`is-${kind}`);
}

function initial(name) {
  const text = String(name || '?').trim();
  return text ? text[0] : '?';
}

function applyBusyUi() {
  el.playBtn.disabled = state.busy;
  if (state.running) {
    setText(el.playLabel, 'Игра запущена');
  } else if (state.busy) {
    setText(el.playLabel, 'Запуск…');
  } else {
    setText(el.playLabel, 'Играть');
  }
  el.modsRefresh.disabled = state.busy || state.modsBusy;
  el.modsSync.disabled = state.busy || state.modsBusy;
  el.emotesSync.disabled = state.busy || state.emotesBusy || state.modsBusy;
  el.saveSettings.disabled = state.busy;
  el.javaInstall.disabled = state.busy;
  el.javaDetect.disabled = state.busy;
}

/* ---------- rendering ---------- */

function renderAccount() {
  const account = state.data?.account;
  const label = account
    ? (account.type === 'elyby' ? 'Ely.by' : 'оффлайн')
    : 'аккаунт не выбран';

  setText(el.accountName, account ? account.name : 'Войти');
  setText(el.accountType, label);
  setText(el.accountAvatar, initial(account?.name));
  el.accountAvatar.classList.toggle('is-ely', account?.type === 'elyby');

  setText(el.settingsAvatar, initial(account?.name));
  el.settingsAvatar.classList.toggle('is-ely', account?.type === 'elyby');
  setText(el.settingsAccountName, account ? account.name : 'Аккаунт не выбран');
  setText(
    el.settingsAccountType,
    account
      ? `${account.type === 'elyby' ? 'Ely.by' : 'Оффлайн'} · UUID ${String(account.uuid).slice(0, 8)}…`
      : 'Войдите, чтобы играть',
  );
  el.settingsLogout.disabled = !account;

  if (!account) {
    setDot(el.dotAccount, 'bad');
    setText(el.statusAccount, 'не выбран');
    setText(el.playHint, 'Аккаунт не выбран — нажмите «Войти».');
  } else if (account.needsRelogin) {
    setDot(el.dotAccount, 'warn');
    setText(el.statusAccount, `${account.name} · нужен вход`);
    setText(el.playHint, 'Сессия Ely.by истекла — войдите заново.');
  } else {
    setDot(el.dotAccount, 'ok');
    setText(el.statusAccount, `${account.name} · ${label}`);
    setText(
      el.playHint,
      state.running
        ? 'Игра запущена. Лаунчер можно свернуть.'
        : `Вход: ${account.name} · ${label}`,
    );
  }
}

function renderMemory() {
  const memory = state.data?.config?.memory || { min: 1024, max: 4096 };
  if (document.activeElement !== el.memMin) el.memMin.value = memory.min;
  if (document.activeElement !== el.memMax) el.memMax.value = memory.max;
  if (document.activeElement !== el.memRange) {
    const rangeMax = Math.max(16384, Math.min(65536, memory.max));
    el.memRange.max = rangeMax;
    el.memRange.value = Math.min(memory.max, rangeMax);
  }
  setText(el.statRam, `${formatGb(memory.min)}–${formatGb(memory.max)}`);

  const ceiling = Number(memory.ceiling) || 0;
  const total = Number(memory.total) || 0;
  if (ceiling && Number(memory.max) > ceiling) {
    setText(
      el.ramHint,
      `Для этой машины это много (всего ${formatGb(total)} ОЗУ): систему может не хватить, ` +
      `и игру закроет OOM-killer. Безопасно до ${formatGb(ceiling)}.`,
    );
    el.ramHint.classList.add('is-warn');
  } else {
    setText(el.ramHint, 'Рекомендуется 4–8 ГБ для сборки с модами.');
    el.ramHint.classList.remove('is-warn');
  }
}

function renderJava() {
  const java = state.data?.java;
  const selected = java?.selected;
  const candidates = java?.candidates || [];

  el.javaInfo.replaceChildren();
  const dot = document.createElement('span');
  dot.className = 'status-dot';
  const text = document.createElement('div');
  const title = document.createElement('b');
  const subtitle = document.createElement('span');

  if (selected) {
    dot.classList.add(selected.recommended ? 'is-ok' : 'is-warn');
    title.textContent = `Java ${selected.majorVersion} · ${selected.path}`;
    subtitle.textContent = selected.recommended
      ? 'Рекомендуемая версия для Minecraft 1.21.1'
      : `Найдено версий: ${candidates.length}. Рекомендуется Java 21.`;
    setText(el.statJava, `Java ${selected.majorVersion}`);
  } else {
    dot.classList.add('is-warn');
    title.textContent = 'Java 21 не найдена';
    subtitle.textContent = 'Будет загружена автоматически при первом запуске';
    setText(el.statJava, 'авто');
  }

  text.append(title, subtitle);
  el.javaInfo.append(dot, text);
}

function renderGameInfo() {
  const game = state.data?.game || {};
  const modsSummary = state.data?.modsSummary || {};
  const count = Number(modsSummary.count) || 0;

  setText(el.navModsCount, String(count));
  setText(el.heroMods, `Моды: ${count}`);
  setText(el.statMods, String(count));

  const gameInstalled = Boolean(game.vanillaInstalled ?? game.installedVersionId);
  if (gameInstalled) {
    setDot(el.dotGame, 'ok');
    setText(el.statusGame, 'установлены');
  } else {
    setDot(el.dotGame, null);
    setText(el.statusGame, 'при запуске');
  }

  if (game.neoforgeInstalled) {
    setDot(el.dotNeo, 'ok');
    setText(el.statusNeo, 'установлен');
  } else {
    setDot(el.dotNeo, null);
    setText(el.statusNeo, 'при запуске');
  }

  if (count > 0) {
    setDot(el.dotMods, 'ok');
    setText(el.statusMods, `${count} файл(ов)`);
  } else {
    setDot(el.dotMods, 'warn');
    setText(el.statusMods, 'не загружены');
  }

  setText(el.gamePathText, state.data?.config?.gamePath || '—');
  setText(el.aboutVersion, state.data?.appVersion || '1.0.0');
  setText(el.titleVersion, state.data?.appVersion || '1.0.0');

  const modsUrl = state.data?.config?.modsBaseUrl || '';
  if (document.activeElement !== el.modsUrl) el.modsUrl.value = modsUrl;
  if (!state.mods) setText(el.modsSource, modsUrl);
  try {
    setText(el.aboutModsHost, new URL(modsUrl).host);
  } catch {
    setText(el.aboutModsHost, '—');
  }

  if (document.activeElement !== el.autoMods) {
    el.autoMods.checked = state.data?.config?.autoUpdateMods !== false;
  }
  if (document.activeElement !== el.autoEmotes) {
    el.autoEmotes.checked = state.data?.config?.autoUpdateEmotes !== false;
  }
}

function render() {
  if (!state.data) return;
  renderAccount();
  renderMemory();
  renderJava();
  renderGameInfo();
  renderEmotes();
  applyBusyUi();
}

/* ---------- progress ---------- */

const STAGE_LABELS = {
  auth: 'авторизация',
  java: 'java',
  game: 'файлы игры',
  mods: 'моды',
  emotes: 'эмоции',
  launch: 'запуск',
  error: 'ошибка',
  done: 'готово',
};

function renderProgress(payload) {
  const percent = Math.max(0, Math.min(100, Number(payload.percent) || 0));
  const shown = payload.stage === 'error' ? 100 : percent;
  el.progressCard.classList.toggle('is-error', payload.stage === 'error');
  el.progressBar.style.width = `${shown}%`;
  el.progressPercent.textContent = `${Math.round(shown)}%`;
  el.progressTitle.textContent = payload.title || 'Подготовка';
  el.progressDetail.textContent = payload.detail || '';
  el.progressStage.textContent = STAGE_LABELS[payload.stage] || payload.stage || 'ожидание';
}

function resetProgress() {
  el.progressCard.classList.remove('is-error');
  el.progressBar.style.width = '0%';
  el.progressPercent.textContent = '0%';
  el.progressTitle.textContent = 'Готов к запуску';
  el.progressDetail.textContent = 'Выберите аккаунт и нажмите «Играть».';
  el.progressStage.textContent = 'ожидание';
}

/* ---------- console ---------- */

const MAX_LOG_LINES = 800;

function appendLog(entry) {
  const node = document.createElement('div');
  const level = entry.level || 'info';
  node.className = `log-line${level === 'game' ? ' is-game' : ''}${level === 'warn' ? ' is-warn' : ''}${level === 'error' ? ' is-error' : ''}${level === 'system' ? ' is-system' : ''}`;

  const time = document.createElement('time');
  time.textContent = timeString(entry.time);
  const text = document.createElement('span');
  text.textContent = entry.message;

  node.append(time, text);

  const body = el.consoleBody;
  const nearBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 60;
  body.appendChild(node);

  while (body.children.length > MAX_LOG_LINES) {
    body.firstElementChild.remove();
  }

  state.logCount += 1;
  el.logCount.textContent = String(state.logCount);

  if (nearBottom) body.scrollTop = body.scrollHeight;
  if (level === 'error' && el.console.classList.contains('is-collapsed')) {
    el.console.classList.remove('is-collapsed');
    el.toggleLog.textContent = 'Свернуть';
  }
}

function systemLog(message) {
  appendLog({ level: 'system', message, time: Date.now() });
}

/* ---------- views ---------- */

function setView(name) {
  state.view = name;
  $$('.nav-item').forEach((button) => {
    button.classList.toggle('is-active', button.dataset.view === name);
  });
  $$('[data-view-panel]').forEach((panel) => {
    panel.classList.toggle('is-active', panel.dataset.viewPanel === name);
  });
  $('#content').scrollTop = 0;

  if (name === 'mods' && !state.mods) {
    refreshMods();
  }
  if (name === 'mods' && !state.emotes) {
    refreshEmotes();
  }
}

function renderMods(data) {
  state.mods = data;
  const counts = data.counts || {};
  el.modsTotal.textContent = String(counts.total || 0);
  el.modsOk.textContent = String(counts.ok || 0);
  el.modsUpdates.textContent = String(counts.update || 0);
  el.modsMissing.textContent = String(counts.new || 0);
  el.modsUser.textContent = String(counts.user || 0);
  setText(el.modsSource, data.source || state.data?.config?.modsBaseUrl || '—');

  if (data.error) {
    el.modsBanner.hidden = false;
    el.modsBanner.classList.add('is-bad');
    el.modsBanner.textContent = `Сервер модов недоступен: ${data.error}. Показаны сохранённые и локальные файлы.`;
  } else if (data.updatedAt) {
    el.modsBanner.hidden = false;
    el.modsBanner.classList.remove('is-bad');
    const updated = new Date(data.updatedAt).toLocaleString('ru-RU');
    el.modsBanner.textContent = `Сервер на связи. Последнее обновление: ${updated}.`;
  } else {
    el.modsBanner.hidden = true;
  }

  el.modsList.replaceChildren();

  if (!data.items || !data.items.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = data.error
      ? 'Локальных модов пока нет. Как только сервер станет доступен, нажмите «Обновить моды».'
      : 'Список модов пуст.';
    el.modsList.appendChild(empty);
    return;
  }

  const statuses = {
    ok: ['актуален', 'ok'],
    update: ['обновить', 'update'],
    new: ['не установлен', 'new'],
    user: ['вручную', 'user'],
  };

  const fragment = document.createDocumentFragment();
  for (const item of data.items) {
    const row = document.createElement('div');
    row.className = 'mod-row';

    const name = document.createElement('div');
    name.className = 'mod-name';
    const icon = document.createElement('span');
    icon.className = 'mod-icon';
    icon.textContent = 'J';
    const label = document.createElement('span');
    label.textContent = item.name;
    label.title = item.name;
    name.append(icon, label);

    const size = document.createElement('div');
    size.className = 'mod-size';
    size.textContent = formatBytes(item.size);

    const [text, kind] = statuses[item.status] || ['—', 'user'];
    const status = document.createElement('div');
    status.className = `mod-status is-${kind}`;
    status.textContent = text;

    row.append(name, size, status);
    fragment.appendChild(row);
  }
  el.modsList.appendChild(fragment);
}

/* ---------- эмоции ---------- */

function renderEmotes() {
  const summary = state.data?.emotesSummary || {};
  const inspect = state.emotes;
  const localCount = Number(summary.count) || 0;
  const listCount = inspect?.counts?.total;

  setText(el.emotesTotal, String(localCount));

  const parts = ['Emotecraft'];
  if (listCount != null) parts.push(`в списке ${listCount}`);
  if (summary.updatedAt) {
    parts.push(`обновлено ${new Date(summary.updatedAt).toLocaleString('ru-RU')}`);
  }
  if (state.data?.config?.autoUpdateEmotes === false) parts.push('автообновление выключено');
  if (state.emotesBusy || state.data?.emotesSyncing) parts.push('скачиваются…');
  else if (inspect?.error) parts.push('сервер недоступен');

  setText(el.emotesInfo, parts.join(' · '));
}

async function refreshEmotes() {
  if (state.emotesBusy) return;
  state.emotesBusy = true;
  applyBusyUi();
  renderEmotes();
  try {
    state.emotes = await call(api.inspectEmotes());
  } catch (error) {
    toast(error.message, 'error');
  } finally {
    state.emotesBusy = false;
    renderEmotes();
    applyBusyUi();
  }
}

async function syncEmotes() {
  if (state.emotesBusy) return;
  state.emotesBusy = true;
  el.emotesSync.textContent = 'Обновление…';
  applyBusyUi();
  renderEmotes();
  try {
    const result = await call(api.syncEmotes());
    toast(`Эмоции: загружено ${result.downloaded}, удалено ${result.removed.length}.`, 'info');
    state.emotes = await call(api.inspectEmotes()).catch(() => state.emotes);
  } catch (error) {
    toast(error.message, error.code === 'PARTIAL_SYNC' ? 'warn' : 'error');
    state.emotes = await call(api.inspectEmotes()).catch(() => state.emotes);
  } finally {
    state.emotesBusy = false;
    el.emotesSync.textContent = 'Обновить';
    await refreshState().catch(() => {});
    renderEmotes();
    applyBusyUi();
  }
}

async function refreshMods() {
  if (state.modsBusy || state.busy) return;
  state.modsBusy = true;
  applyBusyUi();
  el.modsRefresh.textContent = 'Проверка…';
  if (!state.mods) {
    el.modsList.replaceChildren();
    const loading = document.createElement('div');
    loading.className = 'empty-state';
    loading.textContent = 'Сверяем список с сервером…';
    el.modsList.appendChild(loading);
  }
  try {
    const data = await call(api.inspectMods());
    renderMods(data);
  } catch (error) {
    toast(error.message, 'error');
  } finally {
    state.modsBusy = false;
    el.modsRefresh.textContent = 'Проверить';
    applyBusyUi();
  }
}

async function syncMods() {
  if (state.modsBusy || state.busy) return;
  state.modsBusy = true;
  applyBusyUi();
  el.modsSync.textContent = 'Обновление…';

  try {
    const result = await call(api.syncMods());
    toast(
      `Моды обновлены: загружено ${result.downloaded}, удалено ${result.removed.length}.`,
      'info',
    );
    await refreshState();
    renderMods(await call(api.inspectMods()));
  } catch (error) {
    if (error.code === 'PARTIAL_SYNC') {
      toast(error.message, 'warn');
    } else {
      toast(error.message, 'error');
    }
    try {
      renderMods(await call(api.inspectMods()));
    } catch {
      // Список не обновился — оставляем предыдущий.
    }
  } finally {
    state.modsBusy = false;
    el.modsSync.textContent = 'Обновить моды';
    applyBusyUi();
  }
}

/* ---------- state ---------- */

async function refreshState() {
  state.data = await call(api.getState());
  state.busy = Boolean(state.data.running);
  state.running = Boolean(state.data.running);
  render();
}

/* ---------- account modal ---------- */

function showAuthError(message) {
  el.authError.hidden = !message;
  el.authError.textContent = message || '';
}

function switchAuthTab(tab) {
  state.authTab = tab;
  $$('.tab').forEach((button) => {
    button.classList.toggle('is-active', button.dataset.authTab === tab);
  });
  el.offlineForm.classList.toggle('is-active', tab === 'offline');
  el.elyForm.classList.toggle('is-active', tab === 'elyby');
  showAuthError('');
  if (tab === 'offline') {
    el.offlineNick.focus();
  } else {
    el.elyUser.focus();
  }
}

function openAccountModal(tab) {
  el.accountModal.hidden = false;
  showAuthError('');
  el.elyPass.value = '';
  el.elyTotp.value = '';
  el.elyTotpWrap.hidden = true;
  el.elyHint.textContent = 'Пароль не сохраняется — только токен сессии Ely.by.';

  const account = state.data?.account;
  if (!el.offlineNick.value && account?.name) el.offlineNick.value = account.name;

  switchAuthTab(tab || (account?.type === 'elyby' ? 'elyby' : 'offline'));
}

function closeAccountModal() {
  el.accountModal.hidden = true;
  showAuthError('');
}

async function submitOffline(event) {
  event.preventDefault();
  const nickname = el.offlineNick.value.trim();
  el.offlineSubmit.disabled = true;
  el.offlineSubmit.textContent = 'Вход…';
  showAuthError('');
  try {
    const result = await call(
      api.loginOffline(nickname),
    );
    state.data = result.state;
    render();
    closeAccountModal();
    toast(`Вы вошли как ${result.account.name} (оффлайн).`, 'info');
  } catch (error) {
    showAuthError(error.message);
  } finally {
    el.offlineSubmit.disabled = false;
    el.offlineSubmit.textContent = 'Играть оффлайн';
  }
}

async function submitEly(event) {
  event.preventDefault();
  const username = el.elyUser.value.trim();
  const password = el.elyPass.value;
  const totp = el.elyTotp.value.trim();

  if (!username || !password) {
    showAuthError('Укажите e-mail/логин и пароль Ely.by.');
    return;
  }

  el.elySubmit.disabled = true;
  el.elySubmit.textContent = 'Вход…';
  showAuthError('');

  try {
    const result = await call(api.loginEly({ username, password, totp }));
    state.data = result.state;
    render();
    closeAccountModal();
    el.elyPass.value = '';
    el.elyTotp.value = '';
    toast(`Ely.by: вы вошли как ${result.account.name}.`, 'info');
  } catch (error) {
    if (error.code === 'NEEDS_2FA') {
      el.elyTotpWrap.hidden = false;
      el.elyHint.textContent = 'Введите код из приложения-аутентификатора и повторите вход.';
      showAuthError(error.message);
      el.elyTotp.focus();
    } else {
      showAuthError(error.message);
    }
  } finally {
    el.elySubmit.disabled = false;
    el.elySubmit.textContent = 'Войти через Ely.by';
  }
}

async function logout() {
  try {
    await call(api.logout());
    state.data = await call(api.getState());
    render();
    toast('Вы вышли из аккаунта.', 'info');
  } catch (error) {
    toast(error.message, 'error');
  }
}

/* ---------- launch ---------- */

async function launch() {
  if (state.busy || state.running) {
    toast('Игра уже запускается.', 'warn');
    return;
  }
  const account = state.data?.account;
  if (!account) {
    openAccountModal('offline');
    toast('Сначала войдите в аккаунт.', 'warn');
    return;
  }
  if (account.needsRelogin) {
    openAccountModal('elyby');
    toast('Сессия Ely.by истекла — войдите заново.', 'warn');
    return;
  }

  state.busy = true;
  state.mods = null;
  applyBusyUi();
  renderProgress({ stage: 'auth', title: 'Подготовка', detail: 'Проверка аккаунта', percent: 0 });

  try {
    await call(api.launch());
  } catch (error) {
    toast(error.message, 'error');
    state.busy = false;
    state.running = false;
    applyBusyUi();
    await refreshState().catch(() => {});
  }
}

/* ---------- settings ---------- */

async function saveSettings() {
  const min = Number(el.memMin.value);
  const max = Number(el.memMax.value);
  const modsBaseUrl = el.modsUrl.value.trim();

  el.saveSettings.disabled = true;
  el.saveSettings.textContent = 'Сохранение…';

  try {
    const data = await call(api.updateSettings({
      memory: { min, max },
      autoUpdateMods: el.autoMods.checked,
      autoUpdateEmotes: el.autoEmotes.checked,
      modsBaseUrl,
    }));
    state.data = data;
    state.mods = null;
    render();
    toast('Настройки сохранены.', 'info');
  } catch (error) {
    toast(error.message, 'error');
  } finally {
    el.saveSettings.disabled = false;
    el.saveSettings.textContent = 'Сохранить';
  }
}

async function detectJava() {
  el.javaDetect.disabled = true;
  try {
    const result = await call(api.detectJava());
    state.data = { ...state.data, java: result };
    renderJava();
    toast(
      result.selected
        ? `Найдена Java ${result.selected.majorVersion}.`
        : 'Java 21+ не найдена — можно установить автоматически.',
      result.selected ? 'info' : 'warn',
    );
  } catch (error) {
    toast(error.message, 'error');
  } finally {
    el.javaDetect.disabled = false;
  }
}

async function installJava() {
  el.javaInstall.disabled = true;
  el.javaInstall.textContent = 'Установка…';
  renderProgress({ stage: 'java', title: 'Установка Java 21', detail: 'Подготовка', percent: 0 });

  try {
    const result = await call(api.installJava());
    state.data = result.state;
    render();
    toast(`Java ${result.java.majorVersion} установлена.`, 'info');
  } catch (error) {
    toast(error.message, 'error');
    renderProgress({ stage: 'error', title: 'Не удалось установить Java', detail: error.message, percent: 0 });
  } finally {
    el.javaInstall.disabled = false;
    el.javaInstall.textContent = 'Установить Java 21';
  }
}

async function pickJava() {
  try {
    const file = await call(api.pickJava());
    if (!file) return;
    const data = await call(api.updateSettings({ javaPath: file }));
    state.data = data;
    render();
    const detected = await call(api.detectJava()).catch(() => null);
    if (detected?.selected) {
      state.data.java = detected;
      renderJava();
      toast(`Java ${detected.selected.majorVersion}: ${detected.selected.path}`, 'info');
    } else {
      toast('Java по этому пути не найдена или версия ниже 21.', 'warn');
    }
  } catch (error) {
    toast(error.message, 'error');
  }
}

async function setJavaAuto() {
  try {
    const data = await call(api.updateSettings({ javaPath: null }));
    state.data = data;
    const detected = await call(api.detectJava()).catch(() => null);
    if (detected) {
      state.data.java = detected;
      render();
    }
    toast('Java будет определяться автоматически.', 'info');
  } catch (error) {
    toast(error.message, 'error');
  }
}

async function pickGameDir() {
  try {
    const dir = await call(api.pickGameDir());
    if (!dir) return;
    const data = await call(api.updateSettings({ gamePath: dir }));
    state.data = data;
    state.mods = null;
    render();
    toast('Папка игры изменена.', 'info');
  } catch (error) {
    toast(error.message, 'error');
  }
}

/* ---------- events ---------- */

function bindEvents() {
  el.winMin.addEventListener('click', () => api.windowMinimize());
  el.winMax.addEventListener('click', () => api.windowMaximize());
  el.winClose.addEventListener('click', () => api.windowClose());

  $$('.nav-item').forEach((button) => {
    button.addEventListener('click', () => setView(button.dataset.view));
  });
  el.checkFilesBtn.addEventListener('click', () => setView('mods'));

  el.playBtn.addEventListener('click', launch);
  el.accountCard.addEventListener('click', () => openAccountModal());
  el.settingsAccountBtn.addEventListener('click', () => openAccountModal());
  el.settingsLogout.addEventListener('click', logout);

  $$('[data-close-modal]').forEach((node) => {
    node.addEventListener('click', closeAccountModal);
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !el.accountModal.hidden) closeAccountModal();
  });

  $$('.tab').forEach((button) => {
    button.addEventListener('click', () => switchAuthTab(button.dataset.authTab));
  });
  el.offlineForm.addEventListener('submit', submitOffline);
  el.elyForm.addEventListener('submit', submitEly);
  el.elySite.addEventListener('click', () => api.openExternal('https://account.ely.by'));

  el.modsRefresh.addEventListener('click', refreshMods);
  el.modsSync.addEventListener('click', syncMods);
  el.emotesSync.addEventListener('click', syncEmotes);

  el.clearLog.addEventListener('click', () => {
    el.consoleBody.replaceChildren();
    state.logCount = 0;
    el.logCount.textContent = '0';
  });
  el.toggleLog.addEventListener('click', () => {
    const collapsed = el.console.classList.toggle('is-collapsed');
    el.toggleLog.textContent = collapsed ? 'Развернуть' : 'Свернуть';
  });

  el.saveSettings.addEventListener('click', saveSettings);
  el.memRange.addEventListener('input', () => {
    el.memMax.value = el.memRange.value;
  });
  el.memMax.addEventListener('input', () => {
    const value = Math.min(Number(el.memRange.max), Number(el.memMax.value) || 0);
    if (value >= Number(el.memRange.min)) el.memRange.value = value;
  });

  el.javaDetect.addEventListener('click', detectJava);
  el.javaInstall.addEventListener('click', installJava);
  el.javaPick.addEventListener('click', pickJava);
  el.javaAuto.addEventListener('click', setJavaAuto);

  el.pickGameDir.addEventListener('click', pickGameDir);
  el.openGameDir.addEventListener('click', () => api.openPath('game'));
  el.openModsDir.addEventListener('click', () => api.openPath('mods'));
  el.openEmotesDir.addEventListener('click', () => api.openPath('emotes'));
  el.openLogsDir.addEventListener('click', () => api.openPath('logs'));
  el.openConfigDir.addEventListener('click', () => api.openPath('config'));
  el.openCrashDir.addEventListener('click', () => api.openPath('crashReports'));

  api.onProgress(renderProgress);
  api.onLog(appendLog);
  api.onState((data) => {
    state.data = data;
    state.busy = Boolean(data.running);
    state.running = Boolean(data.running);
    render();
    if (state.mods && data.modsSummary) {
      setText(el.navModsCount, String(data.modsSummary.count ?? 0));
    }
  });
  api.onBusy(({ busy, stage }) => {
    state.busy = Boolean(busy);
    state.running = stage === 'running';
    if (!busy) {
      state.running = false;
    }
    applyBusyUi();
    renderAccount();
  });
  api.onGameExit((info) => {
    state.busy = false;
    state.running = false;
    applyBusyUi();
    renderAccount();
    if (info.code === 0) {
      toast('Minecraft завершился.', 'info');
      progressIdle('Игра завершена', 'Процесс закрыт с кодом 0.');
    } else {
      toast('Minecraft завершился с ошибкой. Подробности — в журнале.', 'error', 8000);
      el.console.classList.remove('is-collapsed');
      el.toggleLog.textContent = 'Свернуть';
      progressIdle('Игра завершилась с ошибкой', `Код ${info.code}${info.signal ? `, сигнал ${info.signal}` : ''}`);
    }
    refreshState().catch(() => {});
  });
}

function progressIdle(title, detail) {
  el.progressCard.classList.remove('is-error');
  el.progressBar.style.width = '100%';
  el.progressPercent.textContent = '100%';
  el.progressTitle.textContent = title;
  el.progressDetail.textContent = detail || '';
  el.progressStage.textContent = 'завершено';
}

async function init() {
  bindEvents();
  resetProgress();

  try {
    await refreshState();
  } catch (error) {
    toast(`Не удалось загрузить состояние: ${error.message}`, 'error', 8000);
  }

  try {
    const version = await call(api.getVersion());
    systemLog(`SarayLauncher ${version.version} · Electron ${version.electron} · Node ${version.node}`);
  } catch {
    systemLog('SarayLauncher');
  }
  systemLog(`Minecraft 1.21.1 · NeoForge 21.1.267 · ${state.data?.config?.gamePath || ''}`);
  systemLog('Готов к работе.');

  if (!state.data?.account) {
    setTimeout(() => {
      toast('Войдите в аккаунт: оффлайн или Ely.by.', 'info', 6000);
    }, 600);
  }
}

init();