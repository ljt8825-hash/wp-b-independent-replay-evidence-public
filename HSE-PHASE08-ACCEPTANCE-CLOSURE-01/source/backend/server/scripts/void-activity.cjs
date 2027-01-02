#!/usr/bin/env node
'use strict';

/**
 * FIXUP03 WP-B：PC 管理端最小可用的培训活动作废入口（受控 CLI）。
 * 仅通过 Express 正式 API 操作：POST /api/auth/login -> POST /api/training/activities/:id/void，
 * 不直连 PostgreSQL、不绕过角色/权限/事务/Outbox/审计。
 *
 * 目标地址安全边界（fail-closed）：
 * - HSE_ADMIN_API_BASE 必须显式设置，且只能是纯 origin（无凭据/query/hash/非根路径）；
 * - HSE_ADMIN_ENV 必须显式设置为 local / test / production；
 * - local/test 仅允许 loopback（127.0.0.1 / localhost / [::1]）；
 * - production 必须同时满足：HSE_ADMIN_ENV=production、HTTPS、
 *   hostname 精确命中 HSE_ADMIN_API_ALLOWED_HOSTS（禁止通配符/IP 段）、显式 --confirm-production；
 * - 请求禁止跟随重定向，统一设置超时；输出不包含密码、token、Authorization。
 *
 * 用法（PowerShell，本机/测试示例）：
 *   $env:HSE_ADMIN_API_BASE='http://127.0.0.1:3000'
 *   $env:HSE_ADMIN_ENV='local'
 *   $env:HSE_ADMIN_USERNAME='<hse_manager 或 admin 账号>'
 *   $env:HSE_ADMIN_PASSWORD='<密码，仅通过环境变量传入>'
 *   node scripts/void-activity.cjs --id <activityId> --reason '<作废原因>'
 */
const REQUEST_TIMEOUT_MS = 15000;
const ALLOWED_ENVS = new Set(['local', 'test', 'production']);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

function configError(message) {
  const err = new Error(message);
  err.code = 'CLI_CONFIG_ERROR';
  return err;
}

function parseArgs(argv) {
  const out = { confirmProduction: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--id') out.id = argv[++i];
    else if (argv[i] === '--reason') out.reason = argv[++i];
    else if (argv[i] === '--confirm-production') out.confirmProduction = true;
    else if (argv[i] === '--help' || argv[i] === '-h') out.help = true;
  }
  return out;
}

function normalizeHostname(hostname) {
  const h = String(hostname || '').trim().toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) return h.slice(1, -1);
  return h;
}

function parseAllowedHosts(raw) {
  if (!raw || !String(raw).trim()) throw configError('production 必须设置 HSE_ADMIN_API_ALLOWED_HOSTS（hostname 精确白名单）');
  const hosts = String(raw).split(',').map((item) => item.trim().toLowerCase()).filter(Boolean);
  if (hosts.length === 0) throw configError('HSE_ADMIN_API_ALLOWED_HOSTS 不能为空');
  const validHostname = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
  for (const host of hosts) {
    // 禁止通配符、CIDR/IP 段、协议、端口、路径、空白和 IP 字面量；只接受精确 DNS hostname。
    if (/[*\/\\:?#@\s]/.test(host) || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || !validHostname.test(host)) {
      throw configError(`HSE_ADMIN_API_ALLOWED_HOSTS 含非法或不受支持的条目: ${host}`);
    }
  }
  return new Set(hosts);
}

function resolveTargetConfig({ baseRaw, envRaw, allowedHostsRaw, confirmProduction }) {
  if (!baseRaw || !String(baseRaw).trim()) throw configError('必须显式设置 HSE_ADMIN_API_BASE，禁止默认连接任何环境');
  const env = String(envRaw || '').trim().toLowerCase();
  if (!ALLOWED_ENVS.has(env)) throw configError('必须显式设置 HSE_ADMIN_ENV 为 local / test / production');

  const raw = String(baseRaw).trim();
  if (/[?#]/.test(raw)) throw configError('HSE_ADMIN_API_BASE 不得包含 query 或 hash');
  let url;
  try { url = new URL(raw); } catch (_) { throw configError('HSE_ADMIN_API_BASE 不是合法 URL'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw configError('HSE_ADMIN_API_BASE 仅支持 http/https');
  if (url.username || url.password) throw configError('HSE_ADMIN_API_BASE 不得包含用户名或密码');
  if (url.pathname !== '/') throw configError('HSE_ADMIN_API_BASE 只接受纯 origin，不得包含非根路径');

  const hostname = normalizeHostname(url.hostname);
  const isLoopback = LOOPBACK_HOSTS.has(hostname);
  if (env === 'local' || env === 'test') {
    if (!isLoopback) throw configError(`${env} 环境仅允许 loopback 目标（127.0.0.1 / localhost / [::1]），拒绝 ${hostname}`);
    return { env, hostname, origin: url.origin, isLoopback: true };
  }

  // production：HTTPS + 显式确认 + 精确 hostname 白名单；任何一项缺失/不匹配都 fail-closed。
  if (confirmProduction !== true) throw configError('production 目标必须显式传入 --confirm-production');
  if (url.protocol !== 'https:') throw configError('production 目标必须使用 HTTPS');
  const allowedHosts = parseAllowedHosts(allowedHostsRaw);
  if (!allowedHosts.has(hostname)) throw configError(`production 目标未登记在 HSE_ADMIN_API_ALLOWED_HOSTS: ${hostname}`);
  return { env, hostname, origin: url.origin, isLoopback };
}

async function requestJson(url, options) {
  const res = await fetch(url, {
    ...options,
    redirect: 'error',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  let body = null;
  try { body = await res.json(); } catch (_) {}
  return { status: res.status, body };
}

function safeErrorMessage(err) {
  if (err && err.code === 'CLI_CONFIG_ERROR') return err.message;
  if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) return '请求超时，已终止';
  if (err && (err.message === 'redirect' || (err.cause && /redirect/i.test(String(err.cause.message || ''))))) {
    return '目标响应发生重定向，已拒绝跟随';
  }
  return '网络请求失败或响应非法';
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('node scripts/void-activity.cjs --id <id> [--reason <reason>] [--confirm-production]');
    console.log('env: HSE_ADMIN_API_BASE, HSE_ADMIN_ENV=local|test|production, HSE_ADMIN_USERNAME, HSE_ADMIN_PASSWORD, HSE_ADMIN_API_ALLOWED_HOSTS(production必填)');
    return;
  }
  if (!args.id || !/^[1-9]\d*$/.test(String(args.id))) {
    console.error('必须提供正整数 --id');
    process.exit(1);
  }
  let target;
  try {
    target = resolveTargetConfig({
      baseRaw: process.env.HSE_ADMIN_API_BASE,
      envRaw: process.env.HSE_ADMIN_ENV,
      allowedHostsRaw: process.env.HSE_ADMIN_API_ALLOWED_HOSTS,
      confirmProduction: args.confirmProduction,
    });
  } catch (err) {
    console.error(safeErrorMessage(err));
    process.exit(1);
  }
  const username = process.env.HSE_ADMIN_USERNAME;
  const password = process.env.HSE_ADMIN_PASSWORD;
  if (!username || !password) {
    console.error('必须通过环境变量提供 HSE_ADMIN_USERNAME 与 HSE_ADMIN_PASSWORD');
    process.exit(1);
  }

  try {
    const login = await requestJson(`${target.origin}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    const token = login.body && login.body.data && (login.body.data.token || login.body.data.accessToken);
    if (login.status !== 200 || !token) {
      console.error(`登录失败（HTTP ${login.status}），不输出凭据或令牌`);
      process.exit(1);
    }
    const reason = args.reason ? String(args.reason).trim().slice(0, 200) : undefined;
    const voidRes = await requestJson(`${target.origin}/api/training/activities/${args.id}/void`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(reason ? { voidReason: reason } : {}),
    });
    const sanitized = {
      target: { env: target.env, host: target.hostname },
      httpStatus: voidRes.status,
      code: voidRes.body && voidRes.body.code,
      message: voidRes.body && voidRes.body.message,
      errorCode: voidRes.body && voidRes.body.errorCode,
      data: voidRes.body && voidRes.body.data ? {
        id: voidRes.body.data.id, recordStatus: voidRes.body.data.row && voidRes.body.data.row.record_status,
        syncRevision: voidRes.body.data.syncRevision, outbox: voidRes.body.data.outbox,
      } : undefined,
    };
    console.log(JSON.stringify(sanitized, null, 2));
    process.exit(voidRes.status >= 200 && voidRes.status < 300 ? 0 : 1);
  } catch (err) {
    console.error(`执行失败：${safeErrorMessage(err)}`);
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  REQUEST_TIMEOUT_MS,
  parseArgs,
  parseAllowedHosts,
  resolveTargetConfig,
  safeErrorMessage,
};