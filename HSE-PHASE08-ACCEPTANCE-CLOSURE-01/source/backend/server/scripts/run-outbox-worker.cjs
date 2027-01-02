'use strict';
// 独立 Outbox Worker 进程入口：仅本脚本加载 dotenv（Worker 与 Runtime 模块本身绝不加载 dotenv）。
// 支持 DOTENV_CONFIG_PATH 指向独立 env 文件，与后端主 .env 解耦；缺省按 dotenv 默认规则读当前目录 .env。
require('dotenv').config(
  process.env.DOTENV_CONFIG_PATH ? { path: process.env.DOTENV_CONFIG_PATH } : undefined
);

/**
 * 独立 Outbox Worker 运行入口（生产部署运行形态归属 GBD-04 BUSINESS_DECISION_REQUIRED）。
 *
 * 用法：
 *   node scripts/run-outbox-worker.cjs              # 常驻轮询（须 FEISHU_SYNC_ENABLED=true 等完整受控配置）
 *   node scripts/run-outbox-worker.cjs --once       # 只跑一轮 runOnce 后关闭自有 Pool 退出（供验证/运维脚本）
 *   node scripts/run-outbox-worker.cjs --timeout-ms 15000
 *
 * 安全边界：
 * - fail-closed 校验 FEISHU_SYNC_ENABLED=true、DB_NAME、FEISHU_SYNC_ALLOWED_TARGETS、
 *   FEISHU_OUTBOX_TARGET_MAP（或显式 resolver 模块）、FEISHU_CLIENT_MODULE，缺失任一拒绝启动退出码 1；
 * - 只创建并关闭本进程自有的 pg Pool，绝不触碰 HSE 后端全局 Pool、5876 端口或 HSE-Backend 任务；
 * - SIGTERM/SIGINT 走 runtime.stop（中断退避 sleep、等待在途、超时兜底、归还租约）后关闭自有 Pool 以 0 退出；
 *   第二次信号立即强制退出（码 1），超时兜底 timer unref 防止无限挂起。
 */

const { Pool } = require('pg');
const {
  createOutboxWorkerRuntime,
  createConfiguredOutboxWorker,
} = require('../workers/outboxWorkerRuntime');
const { sanitizeErrorMessage } = require('../services/feishuSyncClient');
const { validateProductionSecrets } = require('../utils/productionEnvGuard');
const { buildSslConfig } = require('../utils/deployConfig');

function parseArgs(argv = []) {
  const out = { once: false, help: false, timeoutMs: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--once') out.once = true;
    else if (arg === '--help' || arg === '-h') out.help = true;
    else if (arg === '--timeout-ms') {
      out.timeoutMs = Number(argv[i + 1]);
      i += 1;
    } else if (arg && arg.startsWith('--timeout-ms=')) {
      out.timeoutMs = Number(arg.slice('--timeout-ms='.length));
    }
  }
  return out;
}

function printUsage(log = console.log) {
  log('用法: node scripts/run-outbox-worker.cjs [--once] [--timeout-ms <毫秒>]');
  log('必需环境变量: FEISHU_SYNC_ENABLED=true, DB_NAME, FEISHU_SYNC_ALLOWED_TARGETS, FEISHU_OUTBOX_TARGET_MAP(或 FEISHU_TARGET_RESOLVER_MODULE), FEISHU_CLIENT_MODULE');
  log('字段映射（GAP-1 未配置时 fail-closed 进入配置退避，绝不裸字段拼装）: OUTBOX_FIELD_RESOLVER_MODULE（优先）或 OUTBOX_FIELD_SCHEMA_MODULE 或 FEISHU_SYNC_SCHEMA_JSON');
  log('可选环境变量: DOTENV_CONFIG_PATH, FEISHU_SYNC_ENV(test|prod，默认 test), OUTBOX_POLL_MS(默认3000，最小500), OUTBOX_BATCH_SIZE(默认5), OUTBOX_LEASE_MS(默认300000), OUTBOX_HEARTBEAT_INTERVAL_MS, OUTBOX_FIELD_RESOLVER_MODULE, OUTBOX_FIELD_SCHEMA_MODULE');
}

function createOwnPool(env) {
  const cfg = {
    host: env.DB_HOST || '127.0.0.1',
    port: Number(env.DB_PORT || 5432),
    user: env.DB_USER || 'postgres',
    database: env.DB_NAME,
    max: 5,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 30000,
  };
  // FIX05: Worker 自有 Pool 与主服务保持相同的 DB_SSL 配置口径（腾讯云 PG 如需 TLS）。
  const sslConfig = buildSslConfig(env);
  if (sslConfig) cfg.ssl = sslConfig;
  // 本地 trust 认证时严禁传非空占位密码
  if (env.DB_PASSWORD && String(env.DB_PASSWORD).length > 0) {
    cfg.password = env.DB_PASSWORD;
  }
  return new Pool(cfg);
}

/**
 * 运行独立 Worker。
 * @param {Object} injected 测试/嵌入可注入 { argv, env, dbPool, feishuClient, workerOverrides, exitFn, registerSignals, log, errorLog }
 */
async function main(injected = {}) {
  const env = injected.env || process.env;
  const args = parseArgs(injected.argv || process.argv.slice(2));
  const log = injected.log || ((msg) => console.log(msg));
  const errorLog = injected.errorLog || ((msg) => console.error(msg));
  const exitFn = injected.exitFn || ((code) => process.exit(code));

  if (args.help) {
    printUsage(log);
    return { exitCode: 0, handled: true };
  }

  // Sprint-07-FIX01 WP-C：生产环境拒绝缺失/空字符串/__REQUIRED_ 占位符/数据库密码不一致的配置
  // （错误信息只输出变量名与原因码，不输出任何密钥值；Test/dev 本地 trust 场景保持原有行为）
  if (env.NODE_ENV === 'production') {
    const secretCheck = validateProductionSecrets(env);
    if (!secretCheck.ok) {
      errorLog(`[run-outbox-worker] 生产强制密钥校验失败，拒绝启动: ${secretCheck.errors.map((e) => `${e.key}:${e.code}`).join(', ')}`);
      exitFn(1);
      return { exitCode: 1, error: secretCheck.errors };
    }
  }

  const envTimeout = Number(env.OUTBOX_SHUTDOWN_TIMEOUT_MS);
  const timeoutMs =
    Number.isFinite(args.timeoutMs) && args.timeoutMs >= 0
      ? args.timeoutMs
      : Number.isFinite(envTimeout) && envTimeout > 0
        ? envTimeout
        : 15000;

  const ownsPool = !injected.dbPool;
  let dbPool = injected.dbPool || null;
  let worker = null;

  const cleanupPool = async () => {
    if (ownsPool && dbPool && typeof dbPool.end === 'function') {
      const p = dbPool;
      dbPool = null;
      await p.end().catch((err) => {
        errorLog(`[run-outbox-worker] 关闭 Pool 异常: ${sanitizeErrorMessage(err && err.message)}`);
      });
    }
  };

  try {
    if (!dbPool) dbPool = createOwnPool(env);
    const built = await createConfiguredOutboxWorker({
      env,
      dbPool,
      feishuClient: injected.feishuClient,
      overrides: injected.workerOverrides || {},
    });
    worker = built.worker;

    log(
      `[run-outbox-worker] 配置校验通过 ${JSON.stringify({
        mode: args.once ? 'once' : 'loop',
        dbName: env.DB_NAME,
        envMode: built.config.envMode,
        pollMs: built.config.pollMs,
        batchSize: built.config.batchSize,
        leaseMs: built.config.leaseMs,
        heartbeatIntervalMs: built.config.heartbeatIntervalMs,
        targetCount: Object.keys(built.config.targetMap || {}).length,
        workerId: worker.workerId,
      })}`
    );

    if (args.once) {
      const summary = await worker.runOnce({
        signal: injected.signal || undefined,
      });
      // --once 输出单行标准 JSON 供脚本解析
      log(`[run-outbox-worker] ONCE_SUMMARY ${JSON.stringify(summary)}`);
      await cleanupPool();
      exitFn(0);
      return { exitCode: 0, summary };
    }

    const runtime = createOutboxWorkerRuntime({
      worker,
      dbPool,
      pollMs: built.config.pollMs,
      stopTimeoutMs: timeoutMs,
      ownsDbPool: false,
    });

    let shuttingDown = false;
    const removeSignalListeners = () => {
      if (typeof process.removeListener === 'function') {
        process.removeListener('SIGTERM', onSignal);
        process.removeListener('SIGINT', onSignal);
      }
    };

    const closeGracefully = async ({ exitProcess = true } = {}) => {
      if (shuttingDown) {
        return runtime.stop({ timeoutMs });
      }
      shuttingDown = true;
      let forceTimer = null;
      try {
        if (exitProcess) {
          forceTimer = setTimeout(() => {
            errorLog('[run-outbox-worker] 优雅停机超时兜底，强制退出(1)');
            exitFn(1);
          }, timeoutMs + 5000);
          if (forceTimer && typeof forceTimer.unref === 'function') forceTimer.unref();
        }
        const result = await runtime.stop({ timeoutMs });
        await cleanupPool();
        removeSignalListeners();
        if (forceTimer) clearTimeout(forceTimer);
        if (exitProcess) exitFn(0);
        return { exitCode: 0, result };
      } catch (err) {
        if (forceTimer) clearTimeout(forceTimer);
        errorLog(`[run-outbox-worker] 优雅停机异常: ${sanitizeErrorMessage(err && err.message)}`);
        if (exitProcess) exitFn(1);
        return { exitCode: 1, error: err };
      }
    };

    function onSignal(signal) {
      if (shuttingDown) {
        errorLog(`[run-outbox-worker] 收到第二次退出信号 ${signal}，立即强制退出`);
        exitFn(1);
        return;
      }
      log(`[run-outbox-worker] 收到 ${signal}，开始优雅停机（timeoutMs=${timeoutMs}）`);
      void closeGracefully({ exitProcess: true });
    }

    if (injected.registerSignals !== false) {
      process.on('SIGTERM', onSignal);
      process.on('SIGINT', onSignal);
    }

    runtime.start();

    return {
      exitCode: null,
      runtime,
      worker,
      stop: (opts) => closeGracefully({ exitProcess: false, ...opts }),
    };
  } catch (err) {
    errorLog(`[run-outbox-worker] 启动或运行失败: ${sanitizeErrorMessage(err && err.message)}`);
    await cleanupPool();
    exitFn(1);
    return { exitCode: 1, error: err };
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`[run-outbox-worker] 未捕获启动异常: ${sanitizeErrorMessage(err && err.message)}`);
    process.exit(1);
  });
}

module.exports = { main, parseArgs };
