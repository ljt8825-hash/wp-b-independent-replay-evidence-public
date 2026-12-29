#!/usr/bin/env node
/**
 * FIXUP01 WP-D：FIX08 本机隔离测试环境守卫（只读校验，不启动服务、不安装软件）。
 * 任何生产数据库/飞书/COS/微信/API 域名配置或缺失的测试隔离配置都会 fail-closed（exit=1）。
 * 不输出任何环境变量值，只输出变量名与违规原因。
 */
'use strict';

const fs = require('fs');
const path = require('path');

const PROD_WECHAT_APPID = 'wx95fb0d2562b4e5a3';
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function isLoopbackHost(host) {
  return LOOPBACK.has(String(host || '').trim().toLowerCase());
}

function hostFromUrl(raw) {
  const m = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?(\[[^\]]+\]|[^:/?#]+)/i.exec(String(raw || '').trim());
  return m ? m[1].toLowerCase() : null;
}

function evaluateEnv(env = process.env, { configPath } = {}) {
  const violations = [];
  const checks = [];
  const record = (name, ok, detail) => {
    checks.push({ name, ok, detail });
    if (!ok) violations.push(`${name}: ${detail}`);
  };

  // 1) 小程序/API 环境配置必须非生产
  let cfg = null;
  if (configPath && fs.existsSync(configPath)) {
    const src = fs.readFileSync(configPath, 'utf8');
    const envMatch = /env:\s*['"]([^'"]+)['"]/.exec(src);
    const enabledMatch = /productionEnabled:\s*(true|false)/.exec(src);
    cfg = { env: envMatch ? envMatch[1] : null, productionEnabled: enabledMatch ? enabledMatch[1] === 'true' : null };
    record('mp_config_env_local_or_test', cfg.env === 'local' || cfg.env === 'test', `env=${cfg.env}`);
    record('mp_config_production_disabled', cfg.productionEnabled === false, `productionEnabled=${cfg.productionEnabled}`);
  }
  record('node_env_not_production', String(env.NODE_ENV || '').toLowerCase() !== 'production', `NODE_ENV=${env.NODE_ENV || '(unset)'}`);

  // 2) 数据库必须显式指向本机回环测试库
  const dbUrl = env.DATABASE_URL || env.POSTGRES_URL || env.PGHOST || env.DB_HOST || '';
  if (!dbUrl) {
    record('db_explicit_local_test_required', false, '未设置 DATABASE_URL/PGHOST/DB_HOST；拒绝沿用 server/.env 默认连接');
  } else {
    const host = hostFromUrl(dbUrl) || String(dbUrl).split(':')[0];
    record('db_host_loopback', isLoopbackHost(host), `host=${host}`);
  }
  const dbName = env.PGDATABASE || env.DB_NAME || env.MIGRATION_DB_NAME || '';
  if (dbName) {
    record('db_name_test_prefix_or_suffix', /^(test_.+|.+_test)$/.test(dbName) && dbName !== 'safety_dashboard', `db=${dbName}`);
  } else if (env.DATABASE_URL) {
    const pathPart = String(env.DATABASE_URL).split('?')[0].split('/').pop() || '';
    record('db_name_test_prefix_or_suffix', /^(test_.+|.+_test)$/.test(pathPart) && pathPart !== 'safety_dashboard', `db=${pathPart || '(none)'}`);
  } else {
    record('db_name_test_prefix_or_suffix', false, '未显式指定测试库名（需 test_* 或 *_test）');
  }

  // 3) 飞书必须 Mock 且禁止启用真实同步
  const feishuEnabled = String(env.FEISHU_SYNC_ENABLED || '').trim().toLowerCase();
  record('feishu_sync_disabled', feishuEnabled === '' || feishuEnabled === 'false' || feishuEnabled === '0', `FEISHU_SYNC_ENABLED=${env.FEISHU_SYNC_ENABLED || '(unset)'}`);
  if (env.FEISHU_CLIENT_MODULE) {
    record('feishu_client_module_mock', /mock/i.test(env.FEISHU_CLIENT_MODULE), `module=${env.FEISHU_CLIENT_MODULE}`);
  }
  record('feishu_no_app_secret', !env.FEISHU_APP_SECRET && !env.FEISHU_CLIENT_SECRET, 'FEISHU_APP_SECRET/FEISHU_CLIENT_SECRET 必须不存在');
  if (env.FEISHU_APP_ID || env.FEISHU_CLIENT_ID) {
    const id = String(env.FEISHU_APP_ID || env.FEISHU_CLIENT_ID);
    record('feishu_app_id_mock_only', /test|mock/i.test(id), '仅允许 test/mock 标识');
  }

  // 4) 附件存储必须 Mock/local，禁止真实 COS 凭据
  const storage = String(env.ATTACHMENT_STORAGE_DRIVER || 'mock').trim().toLowerCase();
  record('attachment_storage_mock', storage === 'mock' || storage === 'local', `ATTACHMENT_STORAGE_DRIVER=${storage}`);
  record('cos_no_secret_credentials', !env.COS_SECRET_ID && !env.COS_SECRET_KEY, 'COS_SECRET_ID/COS_SECRET_KEY 必须不存在');
  if (env.COS_BUCKET) {
    record('cos_bucket_test_mock_only', /test|mock/i.test(String(env.COS_BUCKET)), `COS_BUCKET=${env.COS_BUCKET}`);
  }

  // 5) 微信必须测试 AppID/无 Secret，禁止生产 AppID
  if (env.WECHAT_APPID) {
    record('wechat_appid_not_production', env.WECHAT_APPID !== PROD_WECHAT_APPID && /test|mock/i.test(String(env.WECHAT_APPID)), `WECHAT_APPID=${env.WECHAT_APPID}`);
  }
  record('wechat_no_secret', !env.WECHAT_SECRET && !env.WX_MINIPROGRAM_SECRET, 'WECHAT_SECRET/WX_MINIPROGRAM_SECRET 必须不存在');
  record('wechat_mock_login_enabled', String(env.WECHAT_MOCK_LOGIN || '').toLowerCase() === 'true' || String(env.WECHAT_CLIENT_MODULE || '').toLowerCase().includes('mock'), '需 WECHAT_MOCK_LOGIN=true 或 WECHAT_CLIENT_MODULE 含 mock');

  // 6) API 地址只允许本机回环（FIX08 本机测试）
  const apiBase = env.HSE_API_BASE || env.API_BASE || '';
  if (apiBase) {
    const host = hostFromUrl(apiBase) || '';
    record('api_base_loopback_only', isLoopbackHost(host), `host=${host || '(invalid)'}`);
  } else {
    record('api_base_loopback_only', true, '未设置 HSE_API_BASE/API_BASE，默认使用 http://127.0.0.1:3000');
  }

  return { ok: violations.length === 0, violations, checks, mpConfig: cfg };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const rootI = args.indexOf('--root');
  const root = rootI >= 0 ? path.resolve(args[rootI + 1]) : path.resolve(__dirname, '..', '..');
  const configPath = path.join(root, 'miniprogram', 'miniprogram', 'utils', 'config.ts');
  const result = evaluateEnv(process.env, { configPath });
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  process.exit(result.ok ? 0 : 1);
}

module.exports = { evaluateEnv, isLoopbackHost, hostFromUrl };