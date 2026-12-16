'use strict';

const crypto = require('node:crypto');
const { YggdrasilClient, YggdrasilError, getOfflineUUID } = require('@xmcl/user');

const ELY_AUTH_URL = 'https://authserver.ely.by/auth';
const ELY_TIMEOUT = 20_000;

class AuthError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'AuthError';
    this.code = code;
    this.details = details;
  }
}

function normalizeNickname(name) {
  return String(name || '').trim();
}

function validateNickname(name) {
  if (!/^[A-Za-z0-9_]{3,16}$/.test(name)) {
    throw new AuthError(
      'INVALID_NICKNAME',
      'Никнейм: 3–16 символов, только латиница, цифры и «_».',
    );
  }
  return name;
}

function summary(account) {
  if (!account) return null;
  return {
    type: account.type,
    name: account.name,
    uuid: account.uuid,
    needsRelogin: Boolean(account.needsRelogin),
    lastLogin: account.lastLogin || null,
  };
}

function clientTokenFor(store) {
  let token = store.get('clientToken');
  if (!token) {
    token = crypto.randomUUID();
    store.set('clientToken', token);
  }
  return token;
}

function offlineLogin(store, nickname) {
  const name = validateNickname(normalizeNickname(nickname));
  const uuid = getOfflineUUID(name).replace(/-/g, '');
  const account = {
    type: 'offline',
    name,
    uuid,
    accessToken: crypto.randomUUID().replace(/-/g, ''),
    lastLogin: Date.now(),
  };
  store.set('account', account);
  return summary(account);
}

function extractElyMessage(error) {
  if (error instanceof YggdrasilError) {
    return error.errorMessage || error.message;
  }
  return error && error.message ? error.message : 'Неизвестная ошибка Ely.by';
}

async function elyLogin(store, credentials) {
  const username = String(credentials?.username || '').trim();
  const password = String(credentials?.password || '');
  const totp = String(credentials?.totp || '').trim();

  if (!username || !password) {
    throw new AuthError('INVALID_INPUT', 'Укажите e-mail/логин и пароль Ely.by.');
  }

  const clientToken = clientTokenFor(store);
  const client = new YggdrasilClient(ELY_AUTH_URL);
  const passwordField = totp ? `${password}:${totp}` : password;

  let auth;
  try {
    auth = await client.login({
      username,
      password: passwordField,
      clientToken,
      requestUser: true,
    }, AbortSignal.timeout(ELY_TIMEOUT));
  } catch (error) {
    const message = extractElyMessage(error);
    if (/two[\s-]?factor/i.test(message)) {
      throw new AuthError(
        'NEEDS_2FA',
        'Аккаунт защищён двухфакторной аутентификацией. Введите код из приложения.',
      );
    }
    if (error instanceof YggdrasilError && (error.statusCode === 401 || error.statusCode === 403)) {
      throw new AuthError('INVALID_CREDENTIALS', 'Неверный логин или пароль Ely.by.');
    }
    if (error instanceof YggdrasilError) {
      throw new AuthError('ELY_ERROR', message);
    }
    throw new AuthError('NETWORK', `Не удалось связаться с Ely.by: ${message}`);
  }

  const profile = auth.selectedProfile
    || (Array.isArray(auth.availableProfiles) ? auth.availableProfiles[0] : null);

  if (!profile || !profile.id || !profile.name) {
    throw new AuthError(
      'NO_PROFILE',
      'У аккаунта Ely.by нет игрового профиля. Создайте его на account.ely.by.',
    );
  }

  const account = {
    type: 'elyby',
    name: profile.name,
    uuid: String(profile.id).replace(/-/g, ''),
    accessToken: auth.accessToken,
    clientToken,
    username,
    properties: Array.isArray(auth.user?.properties) ? auth.user.properties : [],
    needsRelogin: false,
    lastLogin: Date.now(),
  };
  store.set('account', account);
  return summary(account);
}

/**
 * Обновляет ely.by-токен, если он истёк. Сетевые ошибки не сбрасывают аккаунт:
 * токен может оставаться рабочим, а Ely.by — временно недоступен.
 */
async function refreshElyAccount(store, { force = false } = {}) {
  const account = store.get('account');
  if (!account || account.type !== 'elyby') return { account: summary(account), warning: null };

  if (!force && account.lastRefresh && Date.now() - account.lastRefresh < 5 * 60_000) {
    return { account: summary(account), warning: null };
  }

  const client = new YggdrasilClient(ELY_AUTH_URL);
  const clientToken = account.clientToken || clientTokenFor(store);

  try {
    const valid = await client.validate(account.accessToken, clientToken, AbortSignal.timeout(ELY_TIMEOUT));
    if (valid) {
      account.lastRefresh = Date.now();
      store.set('account', account);
      return { account: summary(account), warning: null };
    }
  } catch (error) {
    if (error instanceof YggdrasilError && (error.statusCode === 401 || error.statusCode === 403)) {
      // Токен недействителен — пробуем refresh.
    } else {
      return {
        account: summary(account),
        warning: 'Ely.by сейчас недоступен, используется сохранённый токен.',
      };
    }
  }

  try {
    const refreshed = await client.refresh({
      accessToken: account.accessToken,
      clientToken,
      requestUser: true,
    }, AbortSignal.timeout(ELY_TIMEOUT));

    const profile = refreshed.selectedProfile;
    if (profile) {
      account.uuid = String(profile.id).replace(/-/g, '');
      account.name = profile.name;
    }
    account.accessToken = refreshed.accessToken;
    account.properties = Array.isArray(refreshed.user?.properties)
      ? refreshed.user.properties
      : account.properties || [];
    account.needsRelogin = false;
    account.lastRefresh = Date.now();
    store.set('account', account);
    return { account: summary(account), warning: null };
  } catch (error) {
    if (error instanceof YggdrasilError && (error.statusCode === 401 || error.statusCode === 403)) {
      account.needsRelogin = true;
      store.set('account', account);
      return {
        account: summary(account),
        warning: 'Сессия Ely.by истекла — войдите заново.',
      };
    }
    return {
      account: summary(account),
      warning: 'Ely.by сейчас недоступен, используется сохранённый токен.',
    };
  }
}

async function logout(store) {
  const account = store.get('account');
  if (account?.type === 'elyby' && account.accessToken) {
    try {
      const client = new YggdrasilClient(ELY_AUTH_URL);
      await client.invalidate(
        account.accessToken,
        account.clientToken || clientTokenFor(store),
        AbortSignal.timeout(8_000),
      );
    } catch {
      // Локальный выход не должен зависеть от доступности Ely.by.
    }
  }
  store.set('account', null);
}

async function getLaunchAuth(store) {
  let account = store.get('account');
  if (!account) throw new AuthError('NOT_LOGGED_IN', 'Сначала войдите в аккаунт.');

  let warning = null;
  if (account.type === 'elyby') {
    const result = await refreshElyAccount(store);
    warning = result.warning;
    account = store.get('account');
    if (account?.needsRelogin) {
      throw new AuthError('NEEDS_RELOGIN', 'Сессия Ely.by истекла. Войдите заново.');
    }
  }

  return {
    account,
    warning,
    launch: {
      accessToken: account.accessToken || crypto.randomUUID().replace(/-/g, ''),
      gameProfile: { name: account.name, id: String(account.uuid).replace(/-/g, '') },
      userType: 'mojang',
      properties: account.type === 'elyby' ? (account.properties || []) : [],
    },
  };
}

module.exports = {
  AuthError,
  ELY_AUTH_URL,
  offlineLogin,
  elyLogin,
  refreshElyAccount,
  logout,
  getLaunchAuth,
  summary,
  validateNickname,
};