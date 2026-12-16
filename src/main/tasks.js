'use strict';

const { createFork } = require('@xmcl/task');

/**
 * Запускает задачу @xmcl/task, транслируя прогресс наружу.
 * Проценты считаются по корневой задаче (сумма дочерних загрузок).
 */
async function runTask(task, onUpdate) {
  let lastEmit = 0;

  const percentOf = (child) => {
    if (child && Number.isFinite(child.total) && child.total > 0
      && Number.isFinite(child.progress) && child.progress >= 0) {
      return Math.max(0, Math.min(100, (child.progress / child.total) * 100));
    }
    if (Number.isFinite(task.total) && task.total > 0
      && Number.isFinite(task.progress) && task.progress >= 0) {
      return Math.max(0, Math.min(100, (task.progress / task.total) * 100));
    }
    return 0;
  };

  const emit = (child, force) => {
    if (!onUpdate) return;
    const now = Date.now();
    if (!force && now - lastEmit < 120) return;
    lastEmit = now;
    onUpdate({
      name: child?.name || task.name,
      path: child?.path || task.path || '',
      progress: task.progress,
      total: task.total,
      childProgress: child?.progress || 0,
      childTotal: child?.total || 0,
      percent: percentOf(child),
    });
  };

  const result = await task.startAndWait({
    fork: createFork(),
    onStart: (child) => emit(child, true),
    onUpdate: (child) => emit(child, false),
    onSucceed: (child) => emit(child, true),
    onFailed: (child) => emit(child, true),
  });
  emit(task, true);
  return result;
}

module.exports = { runTask };