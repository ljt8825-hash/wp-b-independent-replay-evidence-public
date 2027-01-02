'use strict';
/**
 * 生产强制密钥校验（Sprint-07-FIX01 WP-C）
 *
 * 目的：
 *   - 环境变量未设置 / 空字符串 / 示例占位符 / 常见默认弱口令 / 过短值 → 拒绝启动；
 *   - POSTGRES_PASSWORD 与 DB_PASSWORD 同时存在但值不一致 → 拒绝启动（compose 已统一为同一来源，此处兜底）；
 *   - 不记录、不输出真实密钥值（错误信息只包含变量名与原因码）。
 *
 * 边界说明：本模块拒绝缺失、空值、已知占位/示例值、常见默认弱口令和过短值；
 * 不计算熵、不评分、不声称已验证强随机性，强随机密钥仍由生成与分发流程保证。
 */

const REQUIRED_SECRET_ENV_VARS = ['JWT_SECRET', 'JWT_REFRESH_SECRET', 'DB_PASSWORD'];
const OPTIONAL_PASSWORD_ENV_VAR = 'POSTGRES_PASSWORD';
const PLACEHOLDER_MARKER = '__REQUIRED_';
const MIN_SECRET_LENGTH = 12;
const PLACEHOLDER_MARKERS = Object.freeze([
  '__REQUIRED_',
  'CHANGE_ME',
  'CHANGEME',
  'CHANGE-ME',
  'REPLACE_ME',
  'REPLACEME',
  'REPLACE-ME',
  'YOUR_SECRET',
  'YOUR-SECRET',
  'EXAMPLE',
  'SAMPLE',
]);
const WEAK_DEFAULT_VALUES = new Set([
  'password', 'passw0rd', 'p@ssword', 'admin', 'administrator', 'root',
  'postgres', 'postgresql', '123456', '12345678', '123456789', '000000',
  'secret', 'jwt_secret', 'jwtsecret', 'your-secret-key', 'your_jwt_secret',
  'hse_app', 'safety_dashboard', 'changeme', 'change_me', 'change-me',
  'default', 'test', 'dev', 'development', 'example', 'sample', 'placeholder',
]);

function classifySecretValue(value) {
  if (value === undefined || value === null) return 'missing';
  const text = String(value);
  if (text.length === 0 || text.trim().length === 0) return 'empty';
  const upper = text.toUpperCase();
  if (PLACEHOLDER_MARKERS.some((marker) => upper.includes(marker))) return 'placeholder';
  if (text.trim().startsWith('<') && text.trim().endsWith('>')) return 'placeholder';
  if (WEAK_DEFAULT_VALUES.has(text.trim().toLowerCase())) return 'weak_default';
  if (text.trim().length < MIN_SECRET_LENGTH) return 'too_short';
  return 'ok';
}

function messageFor(key, state) {
  if (state === 'missing') return `${key} 未设置`;
  if (state === 'empty') return `${key} 为空字符串`;
  if (state === 'placeholder') return `${key} 仍为示例占位符，必须替换为强随机值`;
  if (state === 'weak_default') return `${key} 使用了已知默认弱口令或示例值，必须替换为强随机值`;
  if (state === 'too_short') return `${key} 长度不足最小要求，必须替换为强随机值`;
  return null;
}

function validateProductionSecrets(env = process.env) {
  const source = env || {};
  const errors = [];

  for (const key of REQUIRED_SECRET_ENV_VARS) {
    const state = classifySecretValue(source[key]);
    if (state !== 'ok') errors.push({ key, code: state.toUpperCase(), message: messageFor(key, state) });
  }

  if (source[OPTIONAL_PASSWORD_ENV_VAR] !== undefined && source[OPTIONAL_PASSWORD_ENV_VAR] !== null) {
    const pgState = classifySecretValue(source[OPTIONAL_PASSWORD_ENV_VAR]);
    if (pgState !== 'ok') {
      errors.push({ key: OPTIONAL_PASSWORD_ENV_VAR, code: pgState.toUpperCase(), message: messageFor(OPTIONAL_PASSWORD_ENV_VAR, pgState) });
    }
  }

  const dbState = classifySecretValue(source.DB_PASSWORD);
  const pgState = classifySecretValue(source[OPTIONAL_PASSWORD_ENV_VAR]);
  if (dbState === 'ok' && pgState === 'ok' && String(source.DB_PASSWORD) !== String(source[OPTIONAL_PASSWORD_ENV_VAR])) {
    errors.push({ key: 'POSTGRES_PASSWORD/DB_PASSWORD', code: 'PASSWORD_MISMATCH', message: 'POSTGRES_PASSWORD 与 DB_PASSWORD 不一致（必须使用同一来源）' });
  }

  return { ok: errors.length === 0, errors };
}

module.exports = {
  REQUIRED_SECRET_ENV_VARS,
  OPTIONAL_PASSWORD_ENV_VAR,
  PLACEHOLDER_MARKER,
  classifySecretValue,
  validateProductionSecrets,
};