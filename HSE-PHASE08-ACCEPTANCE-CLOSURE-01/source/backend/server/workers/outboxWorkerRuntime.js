'use strict';

/**
 * Outbox Worker 运行时托管器（生命周期、防重入、防重叠、异常退避、可中断停机与租约归还）。
 *
 * 边界与安全约定：
 * - 纯工厂模块：require 时不加载 dotenv、不读 .env、不启动定时器、不执行 runCli；
 * - 生产开启语义归属 GBD-04（BUSINESS_DECISION_REQUIRED）：
 *   本模块本身不决定是否允许内嵌启动；app.js 内嵌模式必须同时满足
 *   FEISHU_SYNC_ENABLED === 'true' 与 OUTBOX_IN_PROCESS_WORKER_ENABLED === 'true' 才会创建并 start。
 * - 不关闭不属于运行时自有的外部 pg Pool（仅 ownsDbPool === true 时关闭 options.dbPool）。
 */

const {
  sanitizeErrorMessage,
  assertFeishuTargetAllowed,
} = require('../services/feishuSyncClient');
const { createFeishuOutboxWorker } = require('./feishuOutboxWorker');
const { buildOutboxMappingResolver } = require('../services/outboxMappingAssembly');

const MIN_POLL_MS = 500;
const DEFAULT_POLL_MS = 3000;
const DEFAULT_STOP_TIMEOUT_MS = 15000;

function resolvePollMs(raw, defaultMs = DEFAULT_POLL_MS) {
  const fallback = Number.isFinite(Number(defaultMs)) && Number(defaultMs) >= MIN_POLL_MS
    ? Math.round(Number(defaultMs))
    : DEFAULT_POLL_MS;
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < MIN_POLL_MS) return MIN_POLL_MS;
  return Math.round(n);
}

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function parsePositiveInt(raw, fallback, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) return fallback;
  return n;
}

function parseAllowedTargets(raw) {
  if (raw == null) return [];
  const text = String(raw).trim();
  if (!text) return [];
  if (text.startsWith('[')) {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed.map((v) => String(v).trim()).filter(Boolean) : [];
  }
  return text.split(',').map((v) => v.trim()).filter(Boolean);
}

function parseTargetMapJson(raw) {
  if (raw == null || String(raw).trim() === '') return {};
  const parsed = JSON.parse(String(raw));
  if (!isPlainObject(parsed)) {
    throw new Error('FEISHU_OUTBOX_TARGET_MAP 必须是 JSON 对象');
  }
  return parsed;
}

/**
 * 从显式 env 对象解析受控配置（fail-closed）。不读取 .env 文件，不修改 process.env。
 */
function buildWorkerConfigFromEnv(env = process.env, { requireInProcessSwitch = false, hasInjectedClient = false } = {}) {
  if (!env || env.FEISHU_SYNC_ENABLED !== 'true') {
    const err = new Error('FEISHU_SYNC_ENABLED 未显式设为 true，拒绝启动 Outbox Worker');
    err.code = 'FEISHU_SYNC_DISABLED';
    throw err;
  }
  if (requireInProcessSwitch && env.OUTBOX_IN_PROCESS_WORKER_ENABLED !== 'true') {
    const err = new Error('OUTBOX_IN_PROCESS_WORKER_ENABLED 未显式设为 true，拒绝启动内嵌 Outbox Worker');
    err.code = 'OUTBOX_IN_PROCESS_DISABLED';
    throw err;
  }

  const envMode = env.FEISHU_SYNC_ENV || 'test';
  const allowedTargets = parseAllowedTargets(env.FEISHU_SYNC_ALLOWED_TARGETS);
  if (allowedTargets.length === 0) {
    const err = new Error('FEISHU_SYNC_ALLOWED_TARGETS 白名单为空（fail-closed）');
    err.code = 'OUTBOX_ALLOWED_TARGETS_EMPTY';
    throw err;
  }
  for (const key of allowedTargets) {
    const sep = key.indexOf(':');
    const appToken = sep > 0 ? key.slice(0, sep) : '';
    const tableId = sep > 0 ? key.slice(sep + 1) : '';
    assertFeishuTargetAllowed({ appToken, tableId, envMode, allowedTargets });
  }

  const targetMap = parseTargetMapJson(env.FEISHU_OUTBOX_TARGET_MAP);
  const hasCustomResolverModule = Boolean(env.FEISHU_TARGET_RESOLVER_MODULE);
  if (!hasCustomResolverModule && Object.keys(targetMap).length === 0) {
    const err = new Error('未配置 FEISHU_OUTBOX_TARGET_MAP 受控目标映射（fail-closed）');
    err.code = 'FEISHU_TARGET_NOT_CONFIGURED';
    throw err;
  }
  for (const [mapKey, entry] of Object.entries(targetMap)) {
    if (!isPlainObject(entry) || !entry.appToken || !entry.tableId) {
      const err = new Error(`FEISHU_OUTBOX_TARGET_MAP 映射键 ${mapKey} 缺少 appToken/tableId`);
      err.code = 'INVALID_FEISHU_TARGET';
      throw err;
    }
    assertFeishuTargetAllowed({
      appToken: String(entry.appToken).trim(),
      tableId: String(entry.tableId).trim(),
      envMode,
      allowedTargets,
    });
  }

  if (!env.DB_NAME || !String(env.DB_NAME).trim()) {
    const err = new Error('必须显式配置 DB_NAME');
    err.code = 'OUTBOX_DB_NAME_REQUIRED';
    throw err;
  }
  if (!hasInjectedClient && !env.FEISHU_CLIENT_MODULE) {
    const err = new Error('未配置 FEISHU_CLIENT_MODULE，拒绝启动（fail-closed）');
    err.code = 'FEISHU_CLIENT_MODULE_MISSING';
    throw err;
  }

  const leaseMs = parsePositiveInt(env.OUTBOX_LEASE_MS, 5 * 60 * 1000, { min: 1000, max: 24 * 60 * 60 * 1000 });
  const batchSize = parsePositiveInt(env.OUTBOX_BATCH_SIZE, 5, { min: 1, max: 100 });
  const maxAttempts = parsePositiveInt(env.OUTBOX_MAX_ATTEMPTS, 20, { min: 1, max: 10000 });
  const pollMs = resolvePollMs(env.OUTBOX_POLL_MS || env.FEISHU_SYNC_POLL_MS, DEFAULT_POLL_MS);
  const defaultHeartbeat = Math.max(1000, Math.min(30000, Math.floor(leaseMs / 3)));
  const heartbeatIntervalMs =
    env.OUTBOX_HEARTBEAT_INTERVAL_MS === '0'
      ? 0
      : parsePositiveInt(env.OUTBOX_HEARTBEAT_INTERVAL_MS, defaultHeartbeat, { min: 500, max: leaseMs });

  return {
    envMode,
    allowedTargets,
    targetMap,
    leaseMs,
    batchSize,
    maxAttempts,
    pollMs,
    heartbeatIntervalMs,
    configRetryDelayMs: parsePositiveInt(env.OUTBOX_CONFIG_RETRY_DELAY_MS, 30000, { min: 1000, max: 24 * 60 * 60 * 1000 }),
    lockBusyRetryMs: parsePositiveInt(env.OUTBOX_LOCK_BUSY_RETRY_MS, 2000, { min: 0, max: 60000 }),
  };
}

/**
 * 按 FEISHU_CLIENT_MODULE 加载飞书客户端实例（支持导出实例或 createFeishuClient 工厂）。
 */
async function loadFeishuClientFromEnv(env = process.env) {
  if (!env.FEISHU_CLIENT_MODULE) {
    throw new Error('未配置 FEISHU_CLIENT_MODULE');
  }
  // 动态受控模块路径（由运维环境变量显式指定）
  const clientModule = require(env.FEISHU_CLIENT_MODULE);
  const feishuClient =
    typeof clientModule.createFeishuClient === 'function'
      ? await clientModule.createFeishuClient()
      : clientModule.feishuClient || clientModule.default || clientModule;

  if (
    !feishuClient ||
    typeof feishuClient.searchRecords !== 'function' ||
    typeof feishuClient.createRecord !== 'function' ||
    typeof feishuClient.updateRecord !== 'function'
  ) {
    throw new Error('FEISHU_CLIENT_MODULE 导出的客户端缺少 searchRecords/createRecord/updateRecord 方法');
  }
  return feishuClient;
}

/**
 * 统一按环境配置构造 Worker（独立脚本与 app.js 内嵌模式共用；不自动连接/启动定时器）。
 */
async function createConfiguredOutboxWorker({
  env = process.env,
  dbPool,
  feishuClient: feishuClientOption,
  overrides = {},
  requireInProcessSwitch = false,
} = {}) {
  const cfg = buildWorkerConfigFromEnv(env, {
    requireInProcessSwitch,
    hasInjectedClient: Boolean(feishuClientOption),
  });
  const feishuClient = feishuClientOption || (await loadFeishuClientFromEnv(env));

  const targetResolver = env.FEISHU_TARGET_RESOLVER_MODULE
    ? require(env.FEISHU_TARGET_RESOLVER_MODULE).targetResolver
    : overrides.targetResolver;
  // GAP-1：显式 DI > OUTBOX_FIELD_RESOLVER_MODULE（动态重载）> schema/registry 注入或
  // OUTBOX_FIELD_SCHEMA_MODULE / FEISHU_SYNC_SCHEMA_JSON > undefined（Worker 内 fail-closed 配置退避）
  const resolveOutboxFields = buildOutboxMappingResolver({ env, overrides });

  const worker = createFeishuOutboxWorker({
    dbPool,
    feishuClient,
    envMode: cfg.envMode,
    allowedTargets: cfg.allowedTargets,
    targetMap: cfg.targetMap,
    targetResolver,
    leaseMs: cfg.leaseMs,
    batchSize: cfg.batchSize,
    maxAttempts: cfg.maxAttempts,
    heartbeatIntervalMs: cfg.heartbeatIntervalMs,
    configRetryDelayMs: cfg.configRetryDelayMs,
    lockBusyRetryMs: cfg.lockBusyRetryMs,
    advisoryLock: 'try',
    ...overrides,
    resolveOutboxFields,
  });

  return { worker, config: cfg };
}

function withTimeout(promise, timeoutMs, onTimeout) {
  let timer = null;
  const ms = Math.max(0, Number(timeoutMs) || 0);
  const guard = new Promise((resolve) => {
    timer = setTimeout(() => {
      if (typeof onTimeout === 'function') onTimeout();
      resolve(undefined);
    }, ms);
  });
  return Promise.race([promise, guard]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

/**
 * 创建 Outbox 运行时托管器。
 *
 * 接口契约：
 *   createOutboxWorkerRuntime(options) -> { start, stop, getState }
 *   - options.worker | options.createWorker：Worker 实例或工厂（Worker 需实现 runOnce({ signal, shouldStop })，
 *     可选实现 releaseUnprocessed()）；
 *   - options.pollMs：轮询间隔毫秒（默认 3000，任何 <500 或非数字强制夹紧到 500）；
 *   - options.sleep(ms, signal)：可选自定义可中断 sleep；默认使用 setTimeoutFn/clearTimeoutFn + AbortSignal 中断；
 *   - options.setTimeoutFn / clearTimeoutFn / clock：可注入定时器与时钟便于离线测试；
 *   - options.signal：外部 AbortSignal，触发时等价调用 stop()；
 *   - options.onError(err, info)：异常回调（内部异常已被隔离，不会使回调异常逃逸）；
 *   - options.errorBackoffMs / maxPollIntervalMs：连续异常退避基数（默认 3000）与上限（默认 60000）；
 *   - options.ownsDbPool + options.dbPool：仅 ownsDbPool === true 时 stop 才结束该 Pool，否则绝不关闭外部 Pool。
 *
 *   start() -> api（同步返回、非阻塞；幂等，重复调用不会重复开循环/定时器；stop 完成后可再次 start）；
 *   stop({ timeoutMs } | timeoutMs) -> Promise<{ stopped, timedOut, releasedCount, runsCompleted }>
 *     （幂等且并发安全：立即停止领取新任务并中断退避 sleep；等待在途 runOnce settle 或 timeoutMs 上限兜底；
 *       随后调用 worker.releaseUnprocessed() 归还本实例持有但未完成的租约）；
 *   getState() -> { status, running, stopping, started, inFlight, pollMs, consecutiveErrors,
 *                  runsCompleted, lastRunAt, lastSuccessAt, lastError, lastSummary, workerId }。
 */
function createOutboxWorkerRuntime(options = {}) {
  const pollMs = resolvePollMs(options.pollMs, DEFAULT_POLL_MS);
  const errorBackoffMs =
    Number.isFinite(Number(options.errorBackoffMs)) && Number(options.errorBackoffMs) >= 100
      ? Number(options.errorBackoffMs)
      : 3000;
  const maxErrorBackoffMs =
    Number.isFinite(Number(options.maxPollIntervalMs)) && Number(options.maxPollIntervalMs) >= errorBackoffMs
      ? Number(options.maxPollIntervalMs)
      : Math.max(60000, errorBackoffMs);
  const defaultStopTimeoutMs =
    Number.isFinite(Number(options.stopTimeoutMs)) && Number(options.stopTimeoutMs) >= 0
      ? Number(options.stopTimeoutMs)
      : DEFAULT_STOP_TIMEOUT_MS;
  const setTimeoutFn = typeof options.setTimeoutFn === 'function' ? options.setTimeoutFn : setTimeout;
  const clearTimeoutFn = typeof options.clearTimeoutFn === 'function' ? options.clearTimeoutFn : clearTimeout;
  const clock = typeof options.clock === 'function' ? options.clock : () => Date.now();
  const customSleep = typeof options.sleep === 'function' ? options.sleep : null;
  const releaseOnStop = options.releaseOnStop !== false;
  const ownsDbPool = options.ownsDbPool === true;
  const dbPool = options.dbPool || null;
  const externalSignal = options.signal || null;

  let status = 'idle';
  let stopping = false;
  let started = false;
  let inFlight = false;
  let consecutiveErrors = 0;
  let runsCompleted = 0;
  let lastError = null;
  let lastRunAt = null;
  let lastSuccessAt = null;
  let lastSummary = null;

  let activeWorker = options.worker || null;
  let workerInitPromise = null;
  let internalAbort = null;
  let loopPromise = null;
  let stopPromise = null;
  let externalAbortHandler = null;

  function defaultSleep(ms, signal) {
    return new Promise((resolve) => {
      if (signal && signal.aborted) {
        resolve();
        return;
      }
      let timer = null;
      let settled = false;
      const cleanup = () => {
        if (signal && typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', onAbort);
        }
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        if (timer !== null) {
          try {
            clearTimeoutFn(timer);
          } catch (_) {
            // 忽略清理异常
          }
          timer = null;
        }
        cleanup();
        resolve();
      };
      if (signal && typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', onAbort, { once: true });
      }
      timer = setTimeoutFn(() => {
        if (settled) return;
        settled = true;
        timer = null;
        cleanup();
        resolve();
      }, Math.max(0, ms));
      if (settled && timer !== null) {
        try {
          clearTimeoutFn(timer);
        } catch (_) {
          // 忽略
        }
        timer = null;
      }
      if (signal && signal.aborted) onAbort();
    });
  }

  function sleepInterruptible(ms, signal) {
    if (signal && signal.aborted) return Promise.resolve();
    if (!customSleep) return defaultSleep(ms, signal);

    return new Promise((resolve) => {
      let settled = false;
      let onAbort = null;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (onAbort && signal && typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', onAbort);
        }
        resolve();
      };
      onAbort = finish;
      if (signal && typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', onAbort, { once: true });
      }
      Promise.resolve()
        .then(() => customSleep(ms, signal))
        .catch(() => undefined)
        .then(finish, finish);
      if (signal && signal.aborted) finish();
    });
  }

  async function resolveWorker() {
    if (activeWorker) return activeWorker;
    if (!workerInitPromise) {
      workerInitPromise = Promise.resolve()
        .then(() => (typeof options.createWorker === 'function' ? options.createWorker() : activeWorker))
        .then((w) => {
          if (!w || typeof w.runOnce !== 'function') {
            throw new Error('Outbox runtime worker 无效：必须提供 runOnce() 方法');
          }
          activeWorker = w;
          return w;
        });
    }
    return workerInitPromise;
  }

  async function loop() {
    while (!stopping) {
      let delayMs = pollMs;
      try {
        const w = await resolveWorker();
        if (stopping) break;
        inFlight = true;
        lastRunAt = clock();
        const runPromise = Promise.resolve().then(() =>
          w.runOnce({
            signal: internalAbort.signal,
            shouldStop: () => stopping,
          })
        );
        // 兜底捕获：即使 stop 超时返回后 runOnce 才 reject，也绝不产生 unhandledRejection
        runPromise.catch((err) => {
          if (!stopping) {
            console.error(
              `[OutboxWorkerRuntime] runOnce 延迟异常: ${sanitizeErrorMessage(err && err.message)}`
            );
          }
        });
        const summary = await runPromise;
        runsCompleted += 1;
        lastSuccessAt = clock();
        lastSummary = summary || null;
        lastError = null;
        consecutiveErrors = 0;
      } catch (err) {
        consecutiveErrors += 1;
        lastError =
          sanitizeErrorMessage((err && (err.safeMessage || err.message)) || String(err)) || '未知异常';
        if (!stopping) {
          console.error(
            `[OutboxWorkerRuntime] runOnce 异常（连续第 ${consecutiveErrors} 次）: ${lastError}`
          );
          if (typeof options.onError === 'function') {
            try {
              options.onError(err, { consecutiveErrors, state: api.getState() });
            } catch (cbErr) {
              console.error(
                `[OutboxWorkerRuntime] onError 回调异常: ${sanitizeErrorMessage(cbErr && cbErr.message)}`
              );
            }
          }
        }
        delayMs = Math.min(
          errorBackoffMs * Math.pow(2, Math.max(0, consecutiveErrors - 1)),
          maxErrorBackoffMs
        );
      } finally {
        inFlight = false;
      }

      if (stopping) break;
      await sleepInterruptible(delayMs, internalAbort.signal);
    }
  }

  function getState() {
    const w = activeWorker || options.worker || null;
    return {
      status,
      running: status === 'running',
      stopping,
      started,
      inFlight,
      pollMs,
      consecutiveErrors,
      runsCompleted,
      lastRunAt,
      lastSuccessAt,
      lastError,
      lastSummary,
      workerId: w && w.workerId ? w.workerId : null,
    };
  }

  function start() {
    if (status === 'running' || status === 'stopping') return api;
    stopping = false;
    stopPromise = null;
    consecutiveErrors = 0;
    internalAbort = new AbortController();
    status = 'running';
    started = true;

    if (externalSignal && typeof externalSignal.addEventListener === 'function') {
      externalAbortHandler = () => {
        void stop({ timeoutMs: defaultStopTimeoutMs });
      };
      externalSignal.addEventListener('abort', externalAbortHandler, { once: true });
    }

    loopPromise = loop()
      .catch((err) => {
        console.error(`[OutboxWorkerRuntime] 循环意外终止: ${sanitizeErrorMessage(err && err.message)}`);
      })
      .then(() => {
        if (status !== 'stopping') {
          status = 'stopped';
          started = false;
        }
      });

    if (externalSignal && externalSignal.aborted) {
      void stop({ timeoutMs: defaultStopTimeoutMs });
    }
    return api;
  }

  function stop(arg) {
    if (stopPromise) return stopPromise;

    let timeoutMs = defaultStopTimeoutMs;
    if (typeof arg === 'number') timeoutMs = arg;
    else if (arg && typeof arg === 'object' && arg.timeoutMs !== undefined) timeoutMs = Number(arg.timeoutMs);
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0) timeoutMs = defaultStopTimeoutMs;
    timeoutMs = Math.round(timeoutMs);

    stopPromise = (async () => {
      stopping = true;
      if (status === 'running') status = 'stopping';
      if (internalAbort) internalAbort.abort();

      if (externalSignal && externalAbortHandler && typeof externalSignal.removeEventListener === 'function') {
        externalSignal.removeEventListener('abort', externalAbortHandler);
        externalAbortHandler = null;
      }

      let timedOut = false;
      if (loopPromise) {
        await withTimeout(loopPromise, timeoutMs, () => {
          timedOut = true;
        });
      }

      let releasedCount = 0;
      const w = activeWorker || options.worker || null;
      if (releaseOnStop && w && typeof w.releaseUnprocessed === 'function') {
        const releaseBudget = Math.min(5000, Math.max(200, timeoutMs));
        const releaseResult = await withTimeout(
          Promise.resolve()
            .then(() => w.releaseUnprocessed(undefined, { reason: 'runtime_stop', delayMs: 0 }))
            .catch((err) => {
              console.error(
                `[OutboxWorkerRuntime] 停机归还租约异常: ${sanitizeErrorMessage(err && err.message)}`
              );
              return null;
            }),
          releaseBudget
        );
        if (releaseResult && Number.isFinite(Number(releaseResult.released))) {
          releasedCount = Number(releaseResult.released);
        }
      }

      if (ownsDbPool && dbPool && typeof dbPool.end === 'function') {
        await withTimeout(
          Promise.resolve()
            .then(() => dbPool.end())
            .catch((err) => {
              console.error(`[OutboxWorkerRuntime] 关闭自有 Pool 异常: ${sanitizeErrorMessage(err && err.message)}`);
            }),
          Math.max(1000, timeoutMs)
        );
      }

      status = 'stopped';
      started = false;
      return { stopped: true, timedOut, releasedCount, runsCompleted };
    })();

    return stopPromise;
  }

  const api = { start, stop, getState };
  return api;
}

module.exports = {
  createOutboxWorkerRuntime,
  createConfiguredOutboxWorker,
  buildWorkerConfigFromEnv,
  loadFeishuClientFromEnv,
  resolvePollMs,
  MIN_POLL_MS,
  DEFAULT_POLL_MS,
};
