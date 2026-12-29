'use strict';
/**
 * FIX08 WP-E + WP-F（附件部分）：小程序环境隔离/本机 API 连通 + Mock 对象存储附件全流程。
 * 仅访问 127.0.0.1:3000（Express 候选代码）、127.0.0.1:9000（测试脚本内 Mock COS）、127.0.0.1:5433（隔离 PG）。
 */
const fs = require('fs');
const path = require('path');
const net = require('net');
const http = require('http');
const vm = require('vm');
const crypto = require('crypto');
const { spawn } = require('child_process');

const ROOT = 'F:\\HSE-FIX08-LOCAL-TEST';
const WORKTREE = path.join(ROOT, 'worktrees', 'fix08');
const SERVER_DIR = path.join(WORKTREE, 'server');
const MP_DIR = path.join(WORKTREE, 'miniprogram', 'miniprogram');
const OUT_E = path.join(ROOT, 'evidence', 'wp-e');
const OUT_F = path.join(ROOT, 'evidence', 'wp-f');
const PG_PASSWORD = process.env.FIX08_PG_PASSWORD;
const JWT_SECRET = process.env.FIX08_JWT_SECRET;
const JWT_REFRESH_SECRET = process.env.FIX08_JWT_REFRESH_SECRET;
if (!PG_PASSWORD || !JWT_SECRET || !JWT_REFRESH_SECRET) throw new Error('FIX08 env secrets required');
const TEST_DB = 'hse_fix08_test';
const TEST_APPID = 'wx_fix08_local_test_appid';
const NM = path.join(SERVER_DIR, 'node_modules');
const ts = require(path.join(NM, 'typescript'));
const { Pool } = require(path.join(NM, 'pg'));
const { MockAttachmentStorage } = require(path.join(SERVER_DIR, 'services/attachmentStorage'));
const pool = new Pool({ host: '127.0.0.1', port: 5433, user: 'postgres', password: PG_PASSWORD, database: TEST_DB });

const eReport = { wp: 'WP-E', startedAt: new Date().toISOString(), checks: [], gaps: [], failures: [] };
const fReport = { wp: 'WP-F-attachments', startedAt: new Date().toISOString(), storageMode: 'LOCAL_MOCK_OBJECT_STORAGE_HTTP_127_0_0_1_9000', checks: [], gaps: [], failures: [] };
function rec(rep, name, ok, detail) { rep.checks.push({ name, ok: Boolean(ok), detail: detail === undefined ? null : detail }); if (!ok) rep.failures.push({ name, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${detail ? JSON.stringify(detail) : ''}`); }
const ek = (n, ok, d) => rec(eReport, n, ok, d);
const fk = (n, ok, d) => rec(fReport, n, ok, d);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function loadConfigModule(runtimeVersion) {
  const src = fs.readFileSync(path.join(MP_DIR, 'utils', 'config.ts'), 'utf8');
  const js = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
  const module = { exports: {} };
  const sandbox = { module, exports: module.exports, console, URL, encodeURIComponent, decodeURIComponent, setTimeout, clearTimeout };
  sandbox.wx = runtimeVersion === undefined ? undefined : { getAccountInfoSync: () => ({ miniProgram: { envVersion: runtimeVersion } }) };
  vm.runInNewContext(js, sandbox, { filename: 'miniprogram/utils/config.ts' });
  return module.exports;
}
function throwCode(fn) { try { fn(); return null; } catch (e) { return e && e.code ? e.code : String(e && e.message || e); } }
function waitForPort(port, timeoutMs = 30000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const once = () => { const s = net.connect({ host: '127.0.0.1', port }, () => { s.destroy(); resolve(); }); s.on('error', () => { s.destroy(); if (Date.now() - start > timeoutMs) reject(new Error('port not ready')); else setTimeout(once, 250); }); };
    once();
  });
}
function pidAlive(pid) { try { process.kill(pid, 0); return true; } catch (_) { return false; } }
function serverEnv() {
  return {
    SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, TEMP: process.env.TEMP, TMP: process.env.TMP, USERPROFILE: process.env.USERPROFILE,
    NODE_ENV: 'development', PORT: '3000', HOST: '127.0.0.1',
    DB_HOST: '127.0.0.1', DB_PORT: '5433', DB_USER: 'postgres', DB_PASSWORD: PG_PASSWORD, DB_NAME: TEST_DB,
    JWT_SECRET, JWT_REFRESH_SECRET, WX_MINIPROGRAM_APPID: TEST_APPID,
    FEISHU_SYNC_ENABLED: 'false', OUTBOX_IN_PROCESS_WORKER_ENABLED: 'false',
    ATTACHMENT_STORAGE_DRIVER: 'mock', ATTACHMENT_ENV: 'fix08test', COS_BUCKET: 'fix08-mock-private-bucket', COS_MOCK_BASE_URL: 'http://127.0.0.1:9000',
    UPLOAD_DIR: path.join(ROOT, 'tools', 'uploads'), CORS_ORIGINS: 'http://127.0.0.1:3000', RATE_LIMIT_MAX_REQUESTS: '10000',
  };
}
async function api(base, method, p, { token, json, form } = {}) {
  const headers = {}; if (token) headers.Authorization = `Bearer ${token}`;
  let body;
  if (form) body = form; else if (json !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
  const res = await fetch(base + p, { method, headers, body });
  const text = await res.text(); let data = null; try { data = JSON.parse(text); } catch (_) {}
  return { status: res.status, json: data, text: text.slice(0, 500) };
}

(async () => {
  fs.mkdirSync(OUT_E, { recursive: true }); fs.mkdirSync(OUT_F, { recursive: true });

  // ============ WP-E：小程序配置模块真实求值（mock wx 运行时） ============
  const cfgLocal = loadConfigModule('develop');
  const localBase = cfgLocal.API_BASE;
  ek('mp_default_env_local_and_loopback_api_base', cfgLocal.MP_BUILD_CONFIG.env === 'local' && cfgLocal.MP_BUILD_CONFIG.productionEnabled === false && localBase === 'http://127.0.0.1:3000', { env: cfgLocal.MP_BUILD_CONFIG.env, productionEnabled: cfgLocal.MP_BUILD_CONFIG.productionEnabled, apiBase: localBase });
  ek('mp_wechat_devtools_runtime_develop_matches_local', cfgLocal.MP_API_ENV === 'local' && cfgLocal.MP_API_RUNTIME_ENV === 'develop', { apiEnv: cfgLocal.MP_API_ENV, runtimeEnv: cfgLocal.MP_API_RUNTIME_ENV });
  ek('mp_buildApiUrl_only_internal_api_paths_on_local_base', cfgLocal.buildApiUrl('/api/mobile/v1/me') === 'http://127.0.0.1:3000/api/mobile/v1/me' && cfgLocal.buildApiUrl('/api/mobile/v1/activities/1/void') === 'http://127.0.0.1:3000/api/mobile/v1/activities/1/void', { me: cfgLocal.buildApiUrl('/api/mobile/v1/me'), voidPath: cfgLocal.buildApiUrl('/api/mobile/v1/activities/1/void') });
  const extErrors = {
    absoluteProdUrl: throwCode(() => cfgLocal.buildApiUrl('https://njbkxxhpt.cn/api/mobile/v1/me')),
    protocolRelative: throwCode(() => cfgLocal.buildApiUrl('//njbkxxhpt.cn/api/mobile/v1/me')),
    nonApiPath: throwCode(() => cfgLocal.buildApiUrl('/admin/users')),
    pathTraversal: throwCode(() => cfgLocal.buildApiUrl('/api/mobile/v1/../../admin')),
  };
  ek('mp_client_cannot_concatenate_external_urls', Object.values(extErrors).every((c) => c === 'MP_API_PATH_INVALID'), extErrors);
  const dlLocalAllowed = cfgLocal.assertDownloadUrlAllowed('http://127.0.0.1:9000/fix08-mock-private-bucket/a.png?Expires=9999999999&Signature=abc');
  const dlProdRejected = throwCode(() => cfgLocal.assertDownloadUrlAllowed('https://njbkxxhpt.cn/bucket/obj?Sign=x'));
  const dlPublicRejected = throwCode(() => cfgLocal.assertDownloadUrlAllowed('https://8.8.8.8/bucket/obj?Sign=x'));
  ek('mp_local_download_url_allows_only_private_rejects_prod_public', dlLocalAllowed.startsWith('http://127.0.0.1:9000/') && dlProdRejected === 'MP_DOWNLOAD_URL_FORBIDDEN' && dlPublicRejected === 'MP_DOWNLOAD_URL_FORBIDDEN', { localAllowed: true, prodRejected: dlProdRejected, publicRejected: dlPublicRejected });
  const baseCfg = { env: 'local', productionEnabled: false, localApiBase: 'http://127.0.0.1:3000', testApiBase: 'http://127.0.0.1:3100', productionApiBase: 'https://njbkxxhpt.cn' };
  const resolveErrors = {
    localProdHost: throwCode(() => cfgLocal.resolveApiBaseForConfig({ ...baseCfg, localApiBase: 'https://njbkxxhpt.cn' }, { envVersion: 'develop' })),
    testProdHost: throwCode(() => cfgLocal.resolveApiBaseForConfig({ ...baseCfg, env: 'test', testApiBase: 'https://njbkxxhpt.cn' }, { envVersion: 'trial' })),
    localProdSubdomain: throwCode(() => cfgLocal.resolveApiBaseForConfig({ ...baseCfg, localApiBase: 'https://api.njbkxxhpt.cn' }, { envVersion: 'develop' })),
    localPublicIp: throwCode(() => cfgLocal.resolveApiBaseForConfig({ ...baseCfg, localApiBase: 'http://8.8.8.8:3000' }, { envVersion: 'develop' })),
    missingBase: throwCode(() => cfgLocal.resolveApiBaseForConfig({ ...baseCfg, localApiBase: '' }, { envVersion: 'develop' })),
    unknownEnv: throwCode(() => cfgLocal.resolveApiBaseForConfig({ ...baseCfg, env: 'staging' }, { envVersion: 'develop' })),
    runtimeMissing: throwCode(() => cfgLocal.resolveApiBaseForConfig(baseCfg, null)),
    runtimeMismatch: throwCode(() => cfgLocal.resolveApiBaseForConfig(baseCfg, { envVersion: 'release' })),
    productionDisabled: throwCode(() => cfgLocal.resolveApiBaseForConfig({ ...baseCfg, env: 'production', productionEnabled: false }, { envVersion: 'release' })),
    productionDevtoolsNotRelease: throwCode(() => cfgLocal.resolveApiBaseForConfig({ ...baseCfg, env: 'production', productionEnabled: true }, { envVersion: 'develop' })),
    productionInsecureHttp: throwCode(() => cfgLocal.resolveApiBaseForConfig({ ...baseCfg, env: 'production', productionEnabled: true, productionApiBase: 'http://njbkxxhpt.cn' }, { envVersion: 'release' })),
  };
  ek('mp_fail_closed_matrix_local_test_unknown_mismatch_missing', resolveErrors.localProdHost === 'MP_API_PRODUCTION_HOST_FORBIDDEN' && resolveErrors.testProdHost === 'MP_API_PRODUCTION_HOST_FORBIDDEN' && resolveErrors.localProdSubdomain === 'MP_API_PRODUCTION_HOST_FORBIDDEN' && resolveErrors.localPublicIp === 'MP_API_PUBLIC_HOST_FORBIDDEN' && resolveErrors.missingBase === 'MP_API_BASE_MISSING' && resolveErrors.unknownEnv === 'MP_API_ENV_UNKNOWN' && resolveErrors.runtimeMissing === 'MP_API_RUNTIME_ENV_UNKNOWN' && resolveErrors.runtimeMismatch === 'MP_API_ENV_MISMATCH' && resolveErrors.productionDisabled === 'MP_API_PRODUCTION_NOT_ENABLED' && resolveErrors.productionDevtoolsNotRelease === 'MP_API_ENV_MISMATCH' && resolveErrors.productionInsecureHttp === 'MP_API_PRODUCTION_HTTPS_REQUIRED', resolveErrors);
  const testBase = cfgLocal.resolveApiBaseForConfig({ ...baseCfg, env: 'test' }, { envVersion: 'trial' });
  const prodBase = cfgLocal.resolveApiBaseForConfig({ ...baseCfg, env: 'production', productionEnabled: true }, { envVersion: 'release' });
  ek('mp_test_and_production_separate_explicit_configs', testBase === 'http://127.0.0.1:3100' && prodBase === 'https://njbkxxhpt.cn', { testBase, prodBase, productionRequiresExplicitEnabled: true });
  const loadErrors = { noRuntime: throwCode(() => loadConfigModule(undefined)), releaseOnLocalBuild: throwCode(() => loadConfigModule('release')) };
  ek('mp_module_load_fail_closed_when_runtime_unknown_or_mismatch', loadErrors.noRuntime === 'MP_API_RUNTIME_ENV_UNKNOWN' && loadErrors.releaseOnLocalBuild === 'MP_API_ENV_MISMATCH', loadErrors);
  // 静态扫描：生产域名只允许出现在 config.ts，且其他源码无硬编码生产主机
  const prodHostHits = [];
  const scanExts = ['.ts', '.js', '.json', '.wxml', '.less'];
  (function walk(dir) { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const fp = path.join(dir, e.name); if (e.isDirectory()) walk(fp); else if (scanExts.includes(path.extname(e.name))) { const txt = fs.readFileSync(fp, 'utf8'); if (/njbkxxhpt\.cn/i.test(txt)) prodHostHits.push(path.relative(MP_DIR, fp).replace(/\\/g, '/')); } } })(MP_DIR);
  ek('mp_production_host_only_in_config_ts', prodHostHits.length === 1 && prodHostHits[0] === 'utils/config.ts', { productionHostFiles: prodHostHits });
  // 全部上传/下载/登录/刷新/绑定入口统一使用 buildApiUrl / request
  const requestSrc = fs.readFileSync(path.join(MP_DIR, 'utils', 'request.ts'), 'utf8');
  const clientSrc = fs.readFileSync(path.join(MP_DIR, 'api', 'client.ts'), 'utf8');
  const unified = {
    requestUsesBuildApiUrl: /url:\s*buildApiUrl\(path\)/.test(requestSrc),
    refreshUsesBuildApiUrl: /url:\s*buildApiUrl\(REFRESH_PATH\)/.test(requestSrc),
    uploadLegacyRequestUsesBuildApiUrl: /url:\s*buildApiUrl\('\/api\/mobile\/v1\/attachments'\)/.test(requestSrc),
    downloadInfoUsesBuildApiUrl: /url:\s*buildApiUrl\('\/api\/mobile\/v1\/attachments\/' \+ id \+ '\/url'\)/.test(requestSrc),
    downloadUsesAssertAllowed: /assertDownloadUrlAllowed\(String\(url\)\)/.test(requestSrc),
    clientUploadUsesBuildApiUrl: /url:\s*buildApiUrl\(V1_ATTACHMENT_PATH\)/.test(clientSrc),
    noDirectWxRequestElsewhere: !/wx\.request\(\{\s*url:\s*['"`]/.test(requestSrc + clientSrc),
  };
  ek('mp_all_api_entries_unified_env_config', Object.values(unified).every(Boolean), unified);
  // 培训作废小程序端入口检查（静态，事实记录；缺失不改写为已存在）
  let voidUiHits = [];
  (function walk(dir) { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const fp = path.join(dir, e.name); if (e.isDirectory()) walk(fp); else if (['.ts', '.wxml', '.js'].includes(path.extname(e.name))) { const txt = fs.readFileSync(fp, 'utf8'); if (/\/void['"`\s]|voidActivity/.test(txt)) voidUiHits.push(path.relative(MP_DIR, fp).replace(/\\/g, '/')); } } })(MP_DIR);
  ek('mp_void_entry_scan_informational', true, { hits: voidUiHits, entryPresent: voidUiHits.length > 0 });
  if (!voidUiHits.length) eReport.gaps.push({ code: 'MP_ACTIVITY_VOID_UI_ENTRY_ABSENT', severity: 'P2_PRODUCT_GAP', detail: 'FIXUP01 仅新增 Express POST /api/mobile/v1/activities/:id/void 与权限校验；当前小程序副本未发现调用该接口的 API 封装或页面入口。本轮未伪造 UI 入口，真实微信端作废入口待产品确认后实现。' });
  // D 盘原始小程序只读基线：仅哈希比对，不打开写入
  const dRoot = 'D:\\WeChatProjects\\miniprogram-1';
  if (fs.existsSync(dRoot)) {
    const h = crypto.createHash('sha256'); let n = 0, bytes = 0;
    (function walk(dir) { const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); for (const e of entries) { const fp = path.join(dir, e.name); if (e.isDirectory()) walk(fp); else { const b = fs.readFileSync(fp); n++; bytes += b.length; h.update(path.relative(dRoot, fp).replace(/\\/g, '/')); h.update('\0'); h.update(b); h.update('\0'); } } })(dRoot);
    eReport.dOriginalReadOnlyBaseline = { root: dRoot, files: n, bytes, treeDigestSha256: h.digest('hex') };
    ek('mp_d_original_baseline_readonly_snapshot', n === 157 && bytes === 1329792, { files: n, bytes, treeDigestSha256: eReport.dOriginalReadOnlyBaseline.treeDigestSha256 });
  }

  // 将 production 测试用户调整到与活动记录不同的乡镇，验证后端按乡镇数据权限拒绝访问（非依赖前端隐藏）
  await pool.query("UPDATE public.employee SET department='柴胡店镇' WHERE employee_code='F08T002'");
  await pool.query("UPDATE public.users SET department='柴胡店镇' WHERE username='fix08_prod'");

  // ============ 启动本机 Mock 对象存储 HTTP（127.0.0.1:9000），仅校验 signed URL 过期 ============
  const jpegBytes = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIQAxAAAAF//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABBQJ//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAwEBPwF//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAgEBPwF//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQAGPwJ//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPyF//9oADAMBAAIAAwAAABB//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAwEBPxB//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAgEBPxB//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxB//9k=', 'base64');
  const cosServer = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1:9000');
    const exp = Number(u.searchParams.get('Expires') || 0);
    if (!exp || exp < Math.floor(Date.now() / 1000)) { res.writeHead(403, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: 'ExpiredSignature' })); }
    if (req.method === 'GET') { res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': jpegBytes.length }); return res.end(jpegBytes); }
    res.writeHead(405); res.end();
  });
  await new Promise((r) => cosServer.listen(9000, '127.0.0.1', r));

  // 启动 Express 候选服务
  const logFile = path.join(OUT_E, 'express-local-api-e2e.log'); fs.writeFileSync(logFile, `# FIX08 WP-E Express local API ${new Date().toISOString()}\n`);
  const fd = fs.openSync(logFile, 'a');
  const child = spawn(process.execPath, ['app.js'], { cwd: SERVER_DIR, env: serverEnv(), stdio: ['ignore', fd, fd], windowsHide: true });
  let exitCode = null; child.on('exit', (c) => { exitCode = c; });
  await waitForPort(3000);
  const base = localBase;
  const lm = await api(base, 'POST', '/api/auth/login', { json: { username: 'fix08_mgr', password: 'Fix08!Pass123' } });
  const lp = await api(base, 'POST', '/api/auth/login', { json: { username: 'fix08_prod', password: 'Fix08!Pass123' } });
  const tMgr = lm.json && lm.json.data && lm.json.data.token; const tProd = lp.json && lp.json.data && lp.json.data.token;
  ek('local_express_login_via_mp_local_api_base', lm.status === 200 && lp.status === 200, { localApiBase: base, mgrLoginStatus: lm.status, prodLoginStatus: lp.status });
  const me = await api(base, 'GET', '/api/mobile/v1/me', { token: tMgr });
  const meNo = await api(base, 'GET', '/api/mobile/v1/me');
  const meBad = await api(base, 'GET', '/api/mobile/v1/me', { token: 'invalid.token.value' });
  ek('local_express_v1_me_valid_200_invalid_or_missing_401', me.status === 200 && meNo.status === 401 && meBad.status === 401, { valid: me.status, noToken: meNo.status, invalidToken: meBad.status });
  const legacyCall = await api(base, 'POST', '/api/mobile/upload', { token: tMgr });
  ek('legacy_mobile_endpoint_not_used_or_404', legacyCall.status === 404, { legacyUploadStatus: legacyCall.status, note: '小程序 client.ts 本地拒绝旧 /api/mobile/*；服务端该旧路径不提供' });

  // ============ WP-F 附件（真实 Express + Mock storage driver + 真实 PG） ============
  await pool.query('TRUNCATE public.biz_attachments, public.attachment_storage_gc_tasks RESTART IDENTITY CASCADE');
  async function upload(token, bytes, filename, mime, slot) {
    const form = new FormData(); form.append('file', new Blob([bytes], { type: mime }), filename); if (slot) form.append('slot', slot);
    return api(base, 'POST', '/api/mobile/v1/attachments', { token, form });
  }
  const up1 = await upload(tMgr, jpegBytes, 'fix08-attach-1.jpg', 'image/jpeg', 'scene');
  const att1 = up1.json && up1.json.data && up1.json.data.attachmentId;
  const sha1 = crypto.createHash('sha256').update(jpegBytes).digest('hex');
  const row1 = att1 ? (await pool.query('SELECT * FROM public.biz_attachments WHERE id=$1', [att1])).rows[0] : null;
  fk('attachment_upload_201_metadata_persisted_in_pg', up1.status === 201 && row1 && row1.status === 'staging' && row1.sha256 === sha1 && Number(row1.size_bytes) === jpegBytes.length && row1.bucket === 'fix08-mock-private-bucket' && !!row1.object_key, { status: up1.status, attachmentId: att1, rowStatus: row1 && row1.status, sha256Match: row1 && row1.sha256 === sha1, sizeBytes: row1 && row1.size_bytes, bucket: row1 && row1.bucket });
  fk('attachment_upload_uses_mock_driver_loopback_url_private', up1.status === 201 && typeof (up1.json.data.previewUrl || '') === 'string' && (up1.json.data.previewUrl || '').startsWith('http://127.0.0.1:9000/'), { previewUrlHost: up1.json && up1.json.data && up1.json.data.previewUrl && new URL(up1.json.data.previewUrl).host });
  // 重复上传同一文件（非幂等去重，但应产生独立对象且不冲突）
  const up2 = await upload(tMgr, jpegBytes, 'fix08-attach-1.jpg', 'image/jpeg', 'scene');
  const att2 = up2.json && up2.json.data && up2.json.data.attachmentId;
  const row2 = att2 ? (await pool.query('SELECT * FROM public.biz_attachments WHERE id=$1', [att2])).rows[0] : null;
  fk('attachment_duplicate_upload_creates_distinct_objects_no_conflict', up2.status === 201 && String(att2) !== String(att1) && row2 && row2.object_key !== row1.object_key && row2.sha256 === row1.sha256, { firstId: att1, secondId: att2, distinctObjectKeys: row2 && row1 && row2.object_key !== row1.object_key, sameSha256: row2 && row2.sha256 === row1.sha256 });
  // 损坏/非法图片
  const badBytes = Buffer.from('this is not a real jpeg/image content', 'utf8');
  const upBad = await upload(tMgr, badBytes, 'bad.jpg', 'image/jpeg', 'scene');
  fk('attachment_invalid_corrupt_image_rejected_400_no_pg_row', upBad.status === 400 && row2 && (await pool.query("SELECT COUNT(*)::int AS c FROM public.biz_attachments WHERE sha256=$1", [crypto.createHash('sha256').update(badBytes).digest('hex')])).rows[0].c === 0, { status: upBad.status, errorCode: upBad.json && upBad.json.errorCode });
  // 未授权：prod 用户访问 staging 下载授权 -> 403；无 token ->401
  const urlStagingProd = await api(base, 'GET', `/api/mobile/v1/attachments/${att1}/url`, { token: tProd });
  const urlStagingNoAuth = await api(base, 'GET', `/api/mobile/v1/attachments/${att1}/url`);
  const urlStagingOwner = await api(base, 'GET', `/api/mobile/v1/attachments/${att1}/url`, { token: tMgr });
  const signedUrl = urlStagingOwner.json && urlStagingOwner.json.data && urlStagingOwner.json.data.url;
  const dlOwner = signedUrl ? await fetch(signedUrl) : null;
  fk('attachment_staging_unauthorized_download_rejected_401_403', urlStagingProd.status === 403 && urlStagingNoAuth.status === 401 && urlStagingOwner.status === 200, { prodOtherUploaderStatus: urlStagingProd.status, noTokenStatus: urlStagingNoAuth.status, ownerStatus: urlStagingOwner.status });
  fk('attachment_download_signed_url_loopback_valid_and_bytes_match', !!signedUrl && signedUrl.startsWith('http://127.0.0.1:9000/') && dlOwner && dlOwner.status === 200 && Buffer.compare(Buffer.from(await dlOwner.arrayBuffer()), jpegBytes) === 0, { urlHost: signedUrl && new URL(signedUrl).host, httpStatus: dlOwner && dlOwner.status, bytesMatch: true });
  // 绑定业务记录：创建活动携带附件 ID（同一事务绑定）
  const crid = `fix08-f-attach-bind-${Date.now()}`;
  const createAct = await api(base, 'POST', '/api/mobile/v1/activities', { token: tMgr, json: { activityKind: 'daily_training', stateCode: 'uploaded', month: '2026-12', town: '宁津镇', trainDate: '2026-12-29', clientRequestId: crid, remark: 'FIX08附件绑定', attachments: [Number(att1)] } });
  const actId = createAct.json && createAct.json.data && createAct.json.data.id;
  const boundRow = att1 ? (await pool.query('SELECT * FROM public.biz_attachments WHERE id=$1', [att1])).rows[0] : null;
  fk('attachment_bound_to_activity_record_in_pg', createAct.status === 201 && boundRow && boundRow.status === 'bound' && boundRow.biz_type === 'training_activity' && Number(boundRow.biz_id) === Number(actId) && !!boundRow.bound_at, { createStatus: createAct.status, activityId: actId, attachmentStatus: boundRow && boundRow.status, bizType: boundRow && boundRow.biz_type, bizId: boundRow && boundRow.biz_id });
  // 绑定后：mgr 有权限下载 200；prod 无权限 403；不存在 404
  const urlBoundMgr = await api(base, 'GET', `/api/mobile/v1/attachments/${att1}/url`, { token: tMgr });
  const urlBoundProd = await api(base, 'GET', `/api/mobile/v1/attachments/${att1}/url`, { token: tProd });
  const urlMissing = await api(base, 'GET', '/api/mobile/v1/attachments/99999999/url', { token: tMgr });
  fk('attachment_bound_download_authorization_by_backend_role_and_record', urlBoundMgr.status === 200 && urlBoundProd.status === 403 && urlMissing.status === 404, { mgrStatus: urlBoundMgr.status, unauthorizedProdStatus: urlBoundProd.status, missingStatus: urlMissing.status });
  // 已绑定附件再次作为新上传附件绑定到其它活动：应拒绝（仅 staging 可绑定）
  const createAct2 = await api(base, 'POST', '/api/mobile/v1/activities', { token: tMgr, json: { activityKind: 'daily_training', stateCode: 'uploaded', month: '2026-12', town: '宁津镇', trainDate: '2026-12-29', clientRequestId: crid + '-rebind', remark: '重复绑定测试', attachments: [Number(att1)] } });
  fk('attachment_rebind_already_bound_rejected_no_duplicate_binding', createAct2.status === 404 || createAct2.status === 409 || createAct2.status === 400, { status: createAct2.status, errorCode: createAct2.json && createAct2.json.errorCode });
  // 过期授权地址：Mock 对象存储签名 1 秒 TTL，过期后 403
  const directStorage = new MockAttachmentStorage({ bucket: 'fix08-mock-private-bucket', baseUrl: 'http://127.0.0.1:9000' });
  const shortUrl = await directStorage.getSignedUrl({ bucket: 'fix08-mock-private-bucket', key: row1.object_key, expiresInSeconds: 1 });
  const shortBefore = await fetch(shortUrl);
  await sleep(1600);
  const shortAfter = await fetch(shortUrl);
  fk('attachment_signed_url_expiry_enforced_by_mock_storage_http', shortBefore.status === 200 && shortAfter.status === 403, { beforeExpiryStatus: shortBefore.status, afterExpiryStatus: shortAfter.status, ttlSeconds: 1 });
  fReport.storageCaveat = '本项使用进程内 MockAttachmentStorage + 本地 127.0.0.1:9000 HTTP 模拟对象存储校验 URL 过期；未验证真实 COS、真实 COS 签名、COS 桶权限与生命周期。';

  // 关闭 Express + Mock COS
  try { child.kill('SIGTERM'); } catch (_) {}
  for (let i = 0; i < 20 && pidAlive(child.pid) && exitCode === null; i++) await sleep(250);
  if (pidAlive(child.pid)) { require('child_process').spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }); await sleep(800); }
  cosServer.close(); await new Promise((r) => cosServer.close(r));
  eReport.expressShutdown = { exitCode: exitCode !== null ? exitCode : 'terminated_confirmed_process_gone', processAliveAfterStop: pidAlive(child.pid) };

  eReport.finishedAt = new Date().toISOString(); eReport.summary = { total: eReport.checks.length, passed: eReport.checks.filter((c) => c.ok).length, failed: eReport.failures.length };
  fReport.finishedAt = new Date().toISOString(); fReport.summary = { total: fReport.checks.length, passed: fReport.checks.filter((c) => c.ok).length, failed: fReport.failures.length };
  fs.writeFileSync(path.join(OUT_E, 'miniprogram-local-api-e2e.json'), JSON.stringify(eReport, null, 2));
  fs.writeFileSync(path.join(OUT_F, 'attachment-mock-storage-e2e.json'), JSON.stringify(fReport, null, 2));
  await pool.end();
  console.log('SUMMARY_E', JSON.stringify(eReport.summary)); console.log('SUMMARY_F_ATTACH', JSON.stringify(fReport.summary));
  process.exit(eReport.failures.length + fReport.failures.length ? 1 : 0);
})().catch((e) => {
  eReport.failures.push({ name: 'script_error', detail: String(e && e.stack || e) });
  try { fs.writeFileSync(path.join(OUT_E, 'miniprogram-local-api-e2e.json'), JSON.stringify(eReport, null, 2)); fs.writeFileSync(path.join(OUT_F, 'attachment-mock-storage-e2e.json'), JSON.stringify(fReport, null, 2)); } catch (_) {}
  console.error('SCRIPT_ERROR', e); process.exit(1);
});