#!/usr/bin/env node
/**
 * PHASE08 WP01 下载认证安全测试。
 * 使用 TypeScript 转译真实 contracts.ts / request.ts 并在 Node vm 注入最小 wx。
 * 用法：node phase08-security.test.cjs <repoRoot> <outJson>
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const ts = require('typescript');

const repo = process.argv[2];
const outJson = process.argv[3];
if (!repo || !outJson) { console.error('usage: node phase08-security.test.cjs <repoRoot> <outJson>'); process.exit(2); }
const results = [];
let seq = 0;
function check(id, name, ok, detail) {
  seq += 1;
  results.push({ id, name, pass: !!ok, detail: detail === undefined ? '' : String(detail) });
  console.log((ok ? 'PASS ' : 'FAIL ') + id + ' ' + name + (detail !== undefined ? ' — ' + detail : ''));
}
function transpile(rel) {
  const src = fs.readFileSync(path.join(repo, rel), 'utf8');
  return ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
}
function loadModule(rel, mocks) {
  const js = transpile(rel);
  const mod = { exports: {} };
  const fn = vm.runInThisContext('(function(exports, require, module, __filename, __dirname){' + js + '\n})', { filename: rel });
  fn(mod.exports, (id) => {
    if (Object.prototype.hasOwnProperty.call(mocks, id)) return mocks[id];
    throw new Error('unmocked require: ' + id);
  }, mod, rel, path.dirname(rel));
  return mod.exports;
}
const contracts = loadModule('miniprogram/utils/contracts.ts', {});
function loadRequest(wx, session) {
  return loadModule('miniprogram/utils/request.ts', {
    './config': { API_BASE: 'https://api.test.invalid' },
    './session': { getSession: () => session, clearSession: () => { session.cleared = true; } },
    './contracts': contracts,
  });
}
function makeWx({ requestImpl, downloadImpl, uploadImpl }) {
  const calls = { request: [], download: [], upload: [], reLaunch: [] };
  const wx = {
    request: (o) => { calls.request.push(o); (requestImpl || ((x) => x.success({ statusCode: 500, data: {} })))(o); },
    downloadFile: (o) => { calls.download.push(o); (downloadImpl || ((x) => x.fail({ errMsg: 'downloadFile:fail' })))(o); },
    uploadFile: (o) => { calls.upload.push(o); (uploadImpl || ((x) => x.fail({ errMsg: 'uploadFile:fail' })))(o); },
    reLaunch: (o) => { calls.reLaunch.push(o); o.complete && o.complete(); },
  };
  global.wx = wx;
  return { wx, calls };
}
async function expectReject(fn) {
  try { await fn(); return { rejected: false, message: '' }; }
  catch (e) { return { rejected: true, message: e && e.message ? e.message : String(e) }; }
}
async function main() {
  const baseSession = () => ({ token: 'HSE-SESSION-SECRET', cleared: false });
  global.getCurrentPages = () => [{ route: 'pages/check/check' }];

  // ---- 纯函数 URL 校验 ----
  const u = contracts.normalizePresignedDownloadUrl;
  check('DL-U01', '合法 https 预签名地址通过', u('https://cos.example.com/bucket/a.png?sign=abc&t=1') === 'https://cos.example.com/bucket/a.png?sign=abc&t=1');
  check('DL-U02', 'https + 非默认端口 + 大写主机通过', u('https://COS.Example.COM:8443/obj') === 'https://COS.Example.COM:8443/obj');
  const badUrls = [
    ['DL-U03', 'http 明文地址拒绝', 'http://cos.example.com/a.png'],
    ['DL-U04', '协议相对地址拒绝', '//cos.example.com/a.png'],
    ['DL-U05', 'javascript 伪协议拒绝', 'javascript:alert(1)'],
    ['DL-U06', 'data 伪协议拒绝', 'data:image/png;base64,AAAA'],
    ['DL-U07', '带 userinfo 的地址拒绝', 'https://user:pass@cos.example.com/a.png'],
    ['DL-U08', '含空白/换行控制字符拒绝', 'https://cos.example.com/a\n.png'],
    ['DL-U09', '含反斜杠地址拒绝', 'https://cos.example.com\\@evil.example/a.png'],
    ['DL-U10', '相对路径拒绝', '/api/mobile/photo?ft=1'],
    ['DL-U11', '空值/null/非字符串拒绝', ''],
  ];
  for (const [id, name, raw] of badUrls) check(id, name, u(raw) === '', 'result=' + u(raw));
  check('DL-U12', 'null/undefined/数字/对象返回空', u(null) === '' && u(undefined) === '' && u(123) === '' && u({}) === '');
  check('DL-U13', '超长地址（>4096）拒绝', u('https://cos.example.com/' + 'a'.repeat(4100)) === '');
  check('DL-U14', '非法端口/空主机/连续点拒绝', u('https://cos.example.com:abc/a') === '' && u('https:///a') === '' && u('https://cos..example.com/a') === '');

  // ---- 数字附件：HSE API 带 Token；预签名下载不带任何 HSE Authorization ----
  {
    const sess = baseSession();
    const { calls } = makeWx({
      requestImpl: (o) => o.success({ statusCode: 200, data: { success: true, data: { url: 'https://cos.example.com/bucket/a.png?sign=abc' } } }),
      downloadImpl: (o) => o.success({ statusCode: 200, tempFilePath: '/tmp/a.png' }),
    });
    const req = loadRequest(global.wx, sess);
    const p = await req.downloadPhoto('301');
    const urlReq = calls.request[0], dl = calls.download[0];
    check('DL-U15', 'v1 取地址请求仍带 HSE Authorization', urlReq && urlReq.url === 'https://api.test.invalid/api/mobile/v1/attachments/301/url' && urlReq.header.Authorization === 'Bearer HSE-SESSION-SECRET', urlReq && urlReq.url);
    check('DL-U16', '预签名 URL 下载成功且不携带 Authorization（header 不含该键）', p === '/tmp/a.png' && dl && dl.url === 'https://cos.example.com/bucket/a.png?sign=abc' && !('Authorization' in (dl.header || {})) && !(dl.header && dl.header.authorization), JSON.stringify(dl && dl.header));
  }
  // response URL at top-level fallback still safe
  {
    const sess = baseSession();
    const { calls } = makeWx({
      requestImpl: (o) => o.success({ statusCode: 200, data: { success: true, url: 'https://cos.example.com/top.png' } }),
      downloadImpl: (o) => o.success({ statusCode: 200, tempFilePath: '/tmp/top.png' }),
    });
    const req = loadRequest(global.wx, sess);
    const p = await req.downloadPhoto('302');
    check('DL-U17', '顶层 url 兜底同样不携带 Authorization', p === '/tmp/top.png' && calls.download[0].url === 'https://cos.example.com/top.png' && !calls.download[0].header, JSON.stringify(calls.download[0].header));
  }
  // session token must not be in URL of download either
  {
    const sess = baseSession();
    const { calls } = makeWx({
      requestImpl: (o) => o.success({ statusCode: 200, data: { success: true, data: { url: 'https://cos.example.com/a.png?token=presigned-only' } } }),
      downloadImpl: (o) => o.success({ statusCode: 200, tempFilePath: '/tmp/a.png' }),
    });
    const req = loadRequest(global.wx, sess);
    await req.downloadPhoto('303');
    check('DL-U18', '预签名下载 URL 与 header 均不含 HSE Session Token', !JSON.stringify(calls.download[0]).includes('HSE-SESSION-SECRET'), JSON.stringify(calls.download[0]));
  }

  // ---- 历史 file_token：优先 legacy v1 统一鉴权；仅 404 回退旧同源 /api/mobile/photo?ft= ----
  {
    const sess = baseSession();
    const { calls } = makeWx({
      requestImpl: (o) => o.success({ statusCode: 200, data: { success: true, data: { url: 'https://cos.example.com/legacy-migrated.png?sign=x' } } }),
      downloadImpl: (o) => o.success({ statusCode: 200, tempFilePath: '/tmp/legacy-migrated.png' }),
    });
    const req = loadRequest(global.wx, sess);
    const p = await req.downloadPhoto('legacy-ft-9');
    const req0 = calls.request[0], dl = calls.download[0];
    check('DL-U19', '历史 token 已迁移：legacy v1 查询带 Bearer，预签名下载不带 Authorization', p === '/tmp/legacy-migrated.png' && req0.url === 'https://api.test.invalid/api/mobile/v1/attachments/legacy/legacy-ft-9/url' && req0.header.Authorization === 'Bearer HSE-SESSION-SECRET' && dl.url === 'https://cos.example.com/legacy-migrated.png?sign=x' && !dl.header, JSON.stringify({ req: req0.url, dlHeader: dl.header }));
  }
  {
    const sess = baseSession();
    const { calls } = makeWx({
      requestImpl: (o) => o.success({ statusCode: 404, data: { success: false, errorCode: 'LEGACY_ATTACHMENT_NOT_MIGRATED', message: '历史附件尚未迁移' } }),
      downloadImpl: (o) => o.success({ statusCode: 200, tempFilePath: '/tmp/legacy.png' }),
    });
    const req = loadRequest(global.wx, sess);
    const p = await req.downloadPhoto('legacy-ft-10');
    const dl = calls.download[0];
    check('DL-U20', '历史 token 未迁移（legacy 查询 404）回退旧 /api/mobile/photo?ft= 并维持同源 Bearer', p === '/tmp/legacy.png' && calls.request.length === 1 && dl.url === 'https://api.test.invalid/api/mobile/photo?ft=legacy-ft-10' && dl.header && dl.header.Authorization === 'Bearer HSE-SESSION-SECRET', dl && dl.url);
  }
  {
    const sess = baseSession();
    const { calls } = makeWx({
      requestImpl: (o) => o.success({ statusCode: 404, data: { success: false } }),
      downloadImpl: (o) => o.success({ statusCode: 200, tempFilePath: '/tmp/l.png' }),
    });
    const req = loadRequest(global.wx, sess);
    await req.downloadPhoto('legacy ft/特殊?&');
    check('DL-U21', '历史 token 特殊字符仍按原逻辑编码', calls.download[0].url === 'https://api.test.invalid/api/mobile/photo?ft=' + encodeURIComponent('legacy ft/特殊?&'), calls.download[0].url);
  }
  {
    const sess = null;
    const { calls } = makeWx({
      requestImpl: (o) => o.success({ statusCode: 404, data: { success: false } }),
      downloadImpl: (o) => o.success({ statusCode: 200, tempFilePath: '/tmp/l.png' }),
    });
    const req = loadRequest(global.wx, sess);
    await req.downloadPhoto('legacy-9');
    check('DL-U22', '历史回退下载无 session 时不伪造 Authorization', calls.download[0].header && !('Authorization' in calls.download[0].header));
  }
  // 历史兼容安全边界：401/403/异常响应/非法 URL 不得降级回退旧接口
  {
    const sess = baseSession();
    const { calls } = makeWx({ requestImpl: (o) => o.success({ statusCode: 401, data: { success: false, message: '未登录' } }), downloadImpl: (o) => o.success({ statusCode: 200, tempFilePath: '/tmp/x' }) });
    const req = loadRequest(global.wx, sess);
    const r = await expectReject(() => req.downloadPhoto('legacy-401'));
    check('DL-U40', '历史 legacy 查询 401 清会话并 reLaunch，不回退旧接口', r.rejected && sess.cleared === true && calls.reLaunch.length === 1 && calls.download.length === 0, 'err=' + r.message);
  }
  {
    const sess = baseSession();
    const { calls } = makeWx({ requestImpl: (o) => o.success({ statusCode: 403, data: { success: false, message: '无权查看该历史附件' } }), downloadImpl: (o) => o.success({ statusCode: 200, tempFilePath: '/tmp/x' }) });
    const req = loadRequest(global.wx, sess);
    const r = await expectReject(() => req.downloadPhoto('legacy-403'));
    check('DL-U41', '历史 legacy 查询 403 拒绝且不回退旧接口（防权限绕过）', r.rejected && calls.download.length === 0, 'err=' + r.message);
  }
  for (const [id, name, resp] of [
    ['DL-U42', '历史 legacy 返回 http 地址拒绝且不回退', { statusCode: 200, data: { success: true, data: { url: 'http://cos.example.com/legacy.png' } } }],
    ['DL-U43', '历史 legacy 返回 javascript 伪协议拒绝且不回退', { statusCode: 200, data: { success: true, data: { url: 'javascript:alert(1)' } } }],
    ['DL-U44', '历史 legacy 500 拒绝且不回退', { statusCode: 500, data: null }],
    ['DL-U45', '历史 legacy 200 success=false 拒绝且不回退', { statusCode: 200, data: { success: false, message: '失败' } }],
  ]) {
    const sess = baseSession();
    const { calls } = makeWx({ requestImpl: (o) => o.success(resp), downloadImpl: (o) => o.success({ statusCode: 200, tempFilePath: '/tmp/x' }) });
    const req = loadRequest(global.wx, sess);
    const r = await expectReject(() => req.downloadPhoto('legacy-bad'));
    check(id, name, r.rejected && calls.download.length === 0, 'err=' + r.message);
  }
  {
    const sess = baseSession();
    const { calls } = makeWx({
      requestImpl: (o) => o.success({ statusCode: 404, data: { success: false } }),
      downloadImpl: (o) => o.success({ statusCode: 200, tempFilePath: '/tmp/l.png' }),
    });
    const req = loadRequest(global.wx, sess);
    await req.downloadPhoto('0');
    check('DL-U46', '编号 0 不按 v1 数字附件处理，走 legacy 兼容链路', calls.request[0].url.includes('/attachments/legacy/0/url') && calls.download[0].url.includes('/api/mobile/photo?ft=0'), calls.request[0].url);
  }

  // ---- 异常响应：不得信任异常 URL，不得发起下载 ----
  for (const [id, name, resp] of [
    ['DL-U23', 'v1 返回 http 地址拒绝', { statusCode: 200, data: { success: true, data: { url: 'http://cos.example.com/a.png' } } }],
    ['DL-U24', 'v1 返回 javascript 伪协议拒绝', { statusCode: 200, data: { success: true, data: { url: 'javascript:alert(1)' } } }],
    ['DL-U25', 'v1 返回含 userinfo 地址拒绝', { statusCode: 200, data: { success: true, data: { url: 'https://x:y@cos.example.com/a.png' } } }],
    ['DL-U26', 'v1 返回含控制字符地址拒绝', { statusCode: 200, data: { success: true, data: { url: 'https://cos.example.com/a\n.png' } } }],
    ['DL-U27', 'success=false 即使带 URL 也拒绝', { statusCode: 200, data: { success: false, message: '失败', data: { url: 'https://cos.example.com/a.png' } } }],
    ['DL-U28', 'HTTP 500 + 空 data 拒绝', { statusCode: 500, data: null }],
    ['DL-U29', 'HTTP 200 success=true 但无 url 拒绝', { statusCode: 200, data: { success: true, data: {} } }],
    ['DL-U30', '非对象畸形响应拒绝', { statusCode: 200, data: 'oops' }],
  ]) {
    const sess = baseSession();
    const { calls } = makeWx({ requestImpl: (o) => o.success(resp), downloadImpl: (o) => o.success({ statusCode: 200, tempFilePath: '/tmp/bad.png' }) });
    const req = loadRequest(global.wx, sess);
    const r = await expectReject(() => req.downloadPhoto('401'));
    check(id, name, r.rejected && calls.download.length === 0, 'err=' + r.message + ' downloads=' + calls.download.length);
  }

  // ---- 401 会话清理与 401/403/超时/网络失败 ----
  {
    const sess = baseSession();
    const { calls } = makeWx({ requestImpl: (o) => o.success({ statusCode: 401, data: { success: false, message: '未登录' } }), downloadImpl: (o) => o.success({ statusCode: 200, tempFilePath: '/tmp/x' }) });
    const req = loadRequest(global.wx, sess);
    const r = await expectReject(() => req.downloadPhoto('501'));
    check('DL-U31', '取地址 401 清会话并 reLaunch，且不下载', sess.cleared === true && calls.reLaunch.length === 1 && calls.reLaunch[0].url === '/pages/login/login' && calls.download.length === 0 && r.rejected, 'err=' + r.message);
  }
  {
    const sess = baseSession();
    const { calls } = makeWx({
      requestImpl: (o) => o.success({ statusCode: 200, data: { success: true, data: { url: 'https://cos.example.com/expired.png' } } }),
      downloadImpl: (o) => o.success({ statusCode: 403, tempFilePath: '' }),
    });
    const req = loadRequest(global.wx, sess);
    const r = await expectReject(() => req.downloadPhoto('502'));
    check('DL-U32', '预签名 URL 过期/403 下载拒绝（不返回无效临时文件）', r.rejected && r.message.indexOf('图片加载失败') >= 0 && calls.download.length === 1 && !calls.download[0].header, 'err=' + r.message);
  }
  {
    const sess = baseSession();
    const { calls } = makeWx({
      requestImpl: (o) => o.success({ statusCode: 200, data: { success: true, data: { url: 'https://cos.example.com/timeout.png' } } }),
      downloadImpl: (o) => o.fail({ errMsg: 'downloadFile:fail timeout' }),
    });
    const req = loadRequest(global.wx, sess);
    const r = await expectReject(() => req.downloadPhoto('503'));
    check('DL-U33', '预签名下载网络超时受控拒绝且不带认证头', r.rejected && r.message === '图片加载失败' && calls.download.length === 1 && !('Authorization' in (calls.download[0].header || {})), 'err=' + r.message);
  }
  {
    const sess = baseSession();
    const { calls } = makeWx({ requestImpl: (o) => o.fail({ errMsg: 'request:fail timeout' }), downloadImpl: (o) => o.success({ statusCode: 200, tempFilePath: '/tmp/x' }) });
    const req = loadRequest(global.wx, sess);
    const r = await expectReject(() => req.downloadPhoto('504'));
    check('DL-U34', '取地址网络失败拒绝且不下载', r.rejected && calls.download.length === 0, 'err=' + r.message);
  }

  // ---- 其它认证头泄漏静态检查 ----
  const allFiles = [];
  (function walk(d) { for (const n of fs.readdirSync(d)) { const p = path.join(d, n); const st = fs.statSync(p); if (st.isDirectory()) walk(p); else if (/\.(ts|js|wxml)$/.test(n)) allFiles.push(p); } })(path.join(repo, 'miniprogram'));
  const requestPath = path.join(repo, 'miniprogram', 'utils', 'request.ts');
  const downloadFiles = allFiles.filter((f) => fs.readFileSync(f, 'utf8').includes('downloadFile('));
  check('DL-U35', '全仓仅 request.ts 发起 wx.downloadFile', downloadFiles.length === 1 && path.resolve(downloadFiles[0]) === path.resolve(requestPath), downloadFiles.join(','));
  const uploadFiles = allFiles.filter((f) => fs.readFileSync(f, 'utf8').includes('uploadFile('));
  check('DL-U36', '全仓仅 request.ts 发起 wx.uploadFile', uploadFiles.length === 1 && path.resolve(uploadFiles[0]) === path.resolve(requestPath), uploadFiles.join(','));
  const reqSrc = fs.readFileSync(requestPath, 'utf8');
  check('DL-U37', '预签名下载调用未传入 headers 变量', /cacheDownloadedFile\(url\)/.test(reqSrc) && !/cacheDownloadedFile\(url,\s*headers\)/.test(reqSrc));
  check('DL-U38', 'Authorization 仅由 request/uploadPhoto/历史同源下载三处显式设置', (reqSrc.match(/Authorization(?:\s*:|\s*=)/g) || []).length === 3, 'count=' + (reqSrc.match(/Authorization(?:\s*:|\s*=)/g) || []).length);
  const apiBaseCount = (reqSrc.match(/API_BASE\s*\+/g) || []).length;
  check('DL-U39', 'wx.request、wx.uploadFile 与历史下载目标均固定 API_BASE 前缀', apiBaseCount === 3, 'API_BASE + count=' + apiBaseCount);

  const passed = results.filter((r) => r.pass).length;
  const failed = results.length - passed;
  fs.writeFileSync(outJson, JSON.stringify({ total: results.length, passed, failed, results }, null, 2) + '\n');
  console.log('SUMMARY total=' + results.length + ' passed=' + passed + ' failed=' + failed);
  process.exit(failed === 0 ? 0 : 1);
}
main().catch((e) => { console.error('FATAL', e && e.stack || e); process.exit(2); });
