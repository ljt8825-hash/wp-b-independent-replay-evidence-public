'use strict';

/**
 * 生产部署配置解析（纯函数，便于单元测试）。
 * FIX05 WP-B：不改变既有默认行为，仅让部署模板中的 HOST / DB 连接池 / DB SSL / 调度器开关生效。
 */
const fs = require('fs');
const path = require('path');

function resolveListenHost(env = process.env) {
  const host = env && typeof env.HOST === 'string' ? env.HOST.trim() : '';
  // 保持历史默认监听行为（未设置 HOST 时为所有网卡）；生产 systemd 模板必须显式 HOST=127.0.0.1。
  return host || '0.0.0.0';
}

function readPositiveInt(value, fallback) {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  const parsed = Number.parseInt(String(value).trim(), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return parsed;
}

function buildPoolConfig(env = process.env) {
  return {
    max: readPositiveInt(env.DB_POOL_MAX, 30),
    idleTimeoutMillis: readPositiveInt(env.DB_POOL_IDLE_TIMEOUT_MS, 30000),
    connectionTimeoutMillis: readPositiveInt(env.DB_POOL_CONNECTION_TIMEOUT_MS, 5000),
  };
}

/**
 * DB_SSL:
 *   - 未设置/false/0/disable -> 不启用 SSL（兼容本机测试）
 *   - true/1/require/verify-full -> 启用 SSL；默认校验证书（rejectUnauthorized=true）
 *   - DB_SSL_CA_PATH 可指定 CA 证书路径；未指定则使用 Node 系统 CA
 *   - DB_SSL_REJECT_UNAUTHORIZED=false 仅允许显式配置，用于临时诊断，不推荐生产长期使用
 */
function buildSslConfig(env = process.env, readFile = fs.readFileSync) {
  const mode = String((env && env.DB_SSL) || '').trim().toLowerCase();
  if (!['true', '1', 'require', 'verify-full', 'verify-ca'].includes(mode)) return undefined;
  const rejectUnauthorized = String((env && env.DB_SSL_REJECT_UNAUTHORIZED) || '').trim().toLowerCase() !== 'false';
  const ssl = { rejectUnauthorized };
  const caPath = env && typeof env.DB_SSL_CA_PATH === 'string' ? env.DB_SSL_CA_PATH.trim() : '';
  if (caPath) ssl.ca = readFile(caPath, 'utf8');
  return ssl;
}

function isHealthCheckSchedulerEnabled(env = process.env) {
  // 历史默认启用；新增显式关闭开关，便于生产低峰/审批灰度时关闭该后台巡检。
  return !env || env.HEALTH_CHECK_ENABLED !== 'false';
}

/**
 * FIX06：生产代码目录由 root 持有且运行账号只读，运行日志不得写回应用代码目录。
 * 未设置 LOG_DIR 时保持历史行为（server/logs）；生产模板显式指向 /var/lib/hse-production/logs。
 */
function resolveLogDir(env = process.env, fallbackDir) {
  const raw = env && typeof env.LOG_DIR === 'string' ? env.LOG_DIR.trim() : '';
  if (!raw) return fallbackDir;
  return path.resolve(raw);
}

module.exports = {
  resolveListenHost,
  readPositiveInt,
  buildPoolConfig,
  buildSslConfig,
  isHealthCheckSchedulerEnabled,
  resolveLogDir,
};
