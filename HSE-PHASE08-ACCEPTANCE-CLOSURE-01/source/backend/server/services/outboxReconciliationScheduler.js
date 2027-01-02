'use strict';

/**
 * 对账调度器工厂（PKG-3 独占）。
 *
 * 生命周期与运维安全（GBD-04 BUSINESS_DECISION_REQUIRED）：
 * - 纯工厂：require 或 createOutboxReconciliationScheduler() 默认绝不自动启动定时器，也不接入 app.js。
 * - start() 幂等防重入（重复调用返回 false）；stop() 清理定时器并等待在途扫描 Promise 完成后再 resolve。
 * - 防并发重叠：上一次执行未完成时，手动 trigger() 返回 { skipped:true, reason:'already_running' } 且不并发执行；
 *   周期调度采用“上一次完成后才排下一次 setTimeout”的链式方式，从机制上杜绝 setInterval 重入重叠。
 * - 启用与否及生产运行形态由 GBD-04 裁决；对账扫描本身只读，补发默认关闭。
 */

const { sanitizeErrorMessage } = require('./feishuSyncClient');

function createOutboxReconciliationScheduler(options = {}) {
  const {
    service,
    intervalMs: intervalOption = 5 * 60 * 1000,
    runFn,
    scanOptions = {},
    logger = null,
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout,
    runImmediately = false,
  } = options;

  const executeScan =
    typeof runFn === 'function'
      ? runFn
      : service && typeof service.scanReconciliationDiffs === 'function'
        ? (opts) => service.scanReconciliationDiffs(opts)
        : null;

  if (!executeScan) {
    throw new TypeError('createOutboxReconciliationScheduler 需要 service.scanReconciliationDiffs 或 runFn');
  }

  const intervalMs = Number(intervalOption);
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    throw new TypeError('intervalMs 必须为正数毫秒');
  }

  let started = false;
  let stopped = true;
  let timer = null;
  let inFlight = null;
  let runCount = 0;
  let skippedCount = 0;
  let lastResult = null;
  let lastError = null;

  async function trigger(overrideOptions) {
    if (inFlight) {
      skippedCount += 1;
      return { skipped: true, reason: 'already_running' };
    }
    const task = (async () => {
      runCount += 1;
      try {
        const merged =
          overrideOptions && typeof overrideOptions === 'object'
            ? { ...scanOptions, ...overrideOptions }
            : scanOptions;
        const result = await executeScan(merged);
        lastResult = result;
        lastError = null;
        return result;
      } catch (err) {
        lastError = err;
        const safeMessage = sanitizeErrorMessage((err && err.message) || String(err));
        if (logger && typeof logger.error === 'function') {
          logger.error(`[OutboxReconciliationScheduler] 扫描异常: ${safeMessage}`);
        }
        return { ok: false, code: 'RECONCILIATION_RUN_ERROR', message: safeMessage, error: safeMessage };
      }
    })();

    inFlight = task;
    try {
      return await task;
    } finally {
      if (inFlight === task) inFlight = null;
    }
  }

  function scheduleNext() {
    if (!started || stopped) return;
    timer = setTimeoutFn(() => {
      timer = null;
      if (!started || stopped) return;
      trigger().then(() => {
        scheduleNext();
      });
    }, intervalMs);
    if (timer && typeof timer.unref === 'function') {
      timer.unref();
    }
  }

  function start() {
    if (started && !stopped) return false;
    started = true;
    stopped = false;
    if (runImmediately) {
      trigger().then(() => {
        scheduleNext();
      });
    } else {
      scheduleNext();
    }
    return true;
  }

  async function stop() {
    stopped = true;
    started = false;
    if (timer !== null) {
      try {
        clearTimeoutFn(timer);
      } catch (_) {
        // 忽略清理异常
      }
      timer = null;
    }
    const pending = inFlight;
    if (pending) {
      await pending.catch(() => {});
    }
  }

  return {
    start,
    stop,
    runOnce: trigger,
    trigger,
    isRunning: () => Boolean(started && !stopped),
    isBusy: () => Boolean(inFlight),
    getState: () => ({
      started,
      stopped,
      inFlight: Boolean(inFlight),
      timerActive: timer !== null,
      runCount,
      skippedCount,
      lastResult,
      lastError: lastError ? sanitizeErrorMessage(lastError.message || String(lastError)) : null,
    }),
  };
}

module.exports = {
  createOutboxReconciliationScheduler,
};
