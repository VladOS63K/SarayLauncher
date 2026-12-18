'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const invoke = (channel, ...args) => ipcRenderer.invoke(channel, ...args);

function subscribe(channel, callback) {
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('saray', {
  getState: () => invoke('app:state'),
  getVersion: () => invoke('app:version'),

  windowMinimize: () => invoke('window:minimize'),
  windowMaximize: () => invoke('window:maximize'),
  windowClose: () => invoke('window:close'),

  loginOffline: (nickname) => invoke('auth:offline', { nickname }),
  loginEly: (credentials) => invoke('auth:ely', credentials),
  logout: () => invoke('auth:logout'),
  refreshAccount: () => invoke('auth:refresh'),

  updateSettings: (patch) => invoke('settings:update', patch),
  detectJava: () => invoke('settings:detectJava'),
  installJava: () => invoke('settings:installJava'),
  pickGameDir: () => invoke('dialog:pickGameDir'),
  pickJava: () => invoke('dialog:pickJava'),

  openPath: (which) => invoke('system:openPath', which),
  openExternal: (url) => invoke('system:openExternal', url),

  inspectMods: () => invoke('mods:inspect'),
  syncMods: () => invoke('mods:sync'),
  inspectEmotes: () => invoke('emotes:inspect'),
  syncEmotes: () => invoke('emotes:sync'),

  launch: () => invoke('game:launch'),
  isGameRunning: () => invoke('game:isRunning'),

  onProgress: (callback) => subscribe('launcher:progress', callback),
  onLog: (callback) => subscribe('launcher:log', callback),
  onBusy: (callback) => subscribe('launcher:busy', callback),
  onGameExit: (callback) => subscribe('launcher:game-exit', callback),
  onState: (callback) => subscribe('launcher:state', callback),
  onMaximized: (callback) => subscribe('window:maximized', callback),
});