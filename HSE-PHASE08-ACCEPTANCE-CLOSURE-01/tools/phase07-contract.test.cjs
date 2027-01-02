#!/usr/bin/env node
/**
 * PHASE07 HFM-06 / UPL-02 / UPL-03 契约单元测试（不修改项目源码）。
 * 使用 TypeScript 转译真实 contracts.ts / request.ts / hazard/form/form.ts 并在 Node vm 内注入最小 wx/运行时。
 * 用法：node phase07-contract.test.cjs <repoRoot> <outJson>
 */
'use strict'
const fs = require('fs')
const path = require('path')
const vm = require('vm')
const ts = require('typescript')

const repo = process.argv[2]
const outJson = process.argv[3]
if (!repo || !outJson) { console.error('usage: node phase07-contract.test.cjs <repoRoot> <outJson>'); process.exit(2) }

const results = []
let seq = 0
function check(id, name, ok, detail) {
  seq += 1
  results.push({ id, name, pass: !!ok, detail: detail === undefined ? '' : String(detail) })
  console.log((ok ? 'PASS ' : 'FAIL ') + id + ' ' + name + (detail !== undefined ? ' — ' + detail : ''))
}
function transpile(rel) {
  const src = fs.readFileSync(path.join(repo, rel), 'utf8')
  return ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText
}
function loadModule(rel, mocks) {
  const js = transpile(rel)
  const mod = { exports: {} }
  const fn = vm.runInThisContext('(function(exports, require, module, __filename, __dirname){' + js + '\n})', { filename: rel })
  fn(mod.exports, (id) => {
    if (Object.prototype.hasOwnProperty.call(mocks, id)) return mocks[id]
    throw new Error('unmocked require: ' + id)
  }, mod, rel, path.dirname(rel))
  return mod.exports
}

// ---------- 1) contracts.ts 纯函数 ----------
const contracts = loadModule('miniprogram/utils/contracts.ts', {})
{
  const n = contracts.normalizeHazardRecordId
  check('HFM-U01', 'recordIds[0] 历史字段归一化', n({ success: true, recordIds: ['101'] }) === '101', n({ recordIds: ['101'] }))
  check('HFM-U02', '顶层 record_id 归一化', n({ success: true, record_id: '102', hazardId: '102' }) === '102', n({ record_id: '102' }))
  check('HFM-U03', '顶层 hazardId 归一化（无 record_id 时）', n({ success: true, hazardId: '103' }) === '103', n({ hazardId: '103' }))
  check('HFM-U04', 'data 嵌套 record_id / hazardId 归一化', n({ success: true, data: { hazardId: 104, record_id: 104 } }) === '104', n({ data: { hazardId: 104 } }))
  check('HFM-U05', 'data.recordIds[0] 历史嵌套归一化', n({ success: true, data: { recordIds: ['105'] } }) === '105', n({ data: { recordIds: ['105'] } }))
  check('HFM-U06', 'item.recordId / data.item.recordId 兜底归一化', n({ success: true, item: { recordId: '106' } }) === '106' && n({ success: true, data: { item: { recordId: '107' } } }) === '107')
  check('HFM-U07', '空响应/空数组/null/undefined/0 返回空，不伪造编号', n({}) === '' && n({ recordIds: [] }) === '' && n({ recordIds: [''] }) === '' && n({ hazardId: null }) === '' && n({ hazardId: '0' }) === '' && n(null) === '')
  check('HFM-U08', '数字类型编号转为字符串', n({ record_id: 108 }) === '108' && n({ hazardId: 109 }) === '109')

  const t = contracts.extractUploadToken
  check('UPL-U01', 'v1 data.attachmentId 提取', t({ success: true, data: { attachmentId: '201' } }) === '201')
  check('UPL-U02', '兼容顶层 file_token 提取', t({ success: true, file_token: 'legacy-ft-202' }) === 'legacy-ft-202')
  check('UPL-U03', '兼容 data.file_token 提取', t({ success: true, data: { file_token: 'legacy-ft-203' } }) === 'legacy-ft-203')
  check('UPL-U04', '空/无效 token 返回空，不生成虚假 token', t({ success: true }) === '' && t({ data: { attachmentId: '' } }) === '' && t({ data: { attachmentId: 'null' } }) === '' && t({ data: { attachmentId: 0 } }) === '' && t(null) === '')
}

// ---------- 2) request.ts 上传/下载契约 ----------
function loadRequest(wx, session) {
  const contractsMod = loadModule('miniprogram/utils/contracts.ts', {})
  return loadModule('miniprogram/utils/request.ts', {
    './config': { API_BASE: 'https://api.test.invalid' },
    './session': { getSession: () => session, clearSession: () => { session.cleared = true } },
    './contracts': contractsMod,
  })
}
async function runRequestTests() {
  const baseSession = () => ({ token: 'TKN-1', cleared: false, reLaunch: [] })
  const makeWx = (uploadImpl, downloadImpl, requestImpl) => {
    const calls = { upload: [], download: [], request: [], toast: [], reLaunch: [] }
    const wx = {
      uploadFile: (o) => { calls.upload.push(o); uploadImpl(o) },
      downloadFile: (o) => { calls.download.push(o); downloadImpl(o) },
      request: (o) => { calls.request.push(o); requestImpl(o) },
      reLaunch: (o) => { calls.reLaunch.push(o); o.complete && o.complete() },
    }
    global.wx = wx
    return { wx, calls }
  }
  const session = baseSession()
  try { global.getCurrentPages = () => [] } catch (_) {}

  // 201 + success + data.attachmentId
  {
    const { wx, calls } = makeWx((o) => o.success({ statusCode: 201, data: JSON.stringify({ code: 0, success: true, message: '上传成功', data: { attachmentId: '301', status: 'staging' } }) }), () => {}, () => {})
    const req = loadRequest(wx, baseSession())
    const token = await req.uploadPhoto('/tmp/a.png')
    const call = calls.upload[0]
    check('UPL-U05', 'uploadPhoto 调用 v1 attachments + multipart 字段 file + Bearer', call.url === 'https://api.test.invalid/api/mobile/v1/attachments' && call.name === 'file' && call.header.Authorization === 'Bearer TKN-1', call.url + ' name=' + call.name)
    check('UPL-U06', 'HTTP 201 + data.attachmentId 返回有效附件编号', token === '301', token)
  }
  // 200 + top-level file_token legacy compatibility
  {
    const { wx } = makeWx((o) => o.success({ statusCode: 200, data: JSON.stringify({ success: true, file_token: 'legacy-401' }) }), () => {}, () => {})
    const req = loadRequest(wx, baseSession())
    const token = await req.uploadPhoto('/tmp/b.png')
    check('UPL-U07', 'HTTP 200 + 顶层 file_token 兼容仍成功', token === 'legacy-401', token)
  }
  // 201 missing token must reject
  {
    const { wx } = makeWx((o) => o.success({ statusCode: 201, data: JSON.stringify({ success: true, data: { status: 'staging' } }) }), () => {}, () => {})
    const req = loadRequest(wx, baseSession())
    let err = ''
    try { await req.uploadPhoto('/tmp/c.png') } catch (e) { err = e.message }
    check('UPL-U08', 'HTTP 201 但缺少附件编号必须 reject（不返回虚假成功）', err.indexOf('缺少附件编号') >= 0, err)
  }
  // 200 + invalid JSON / no success must reject
  {
    const { wx } = makeWx((o) => o.success({ statusCode: 200, data: 'not-json' }), () => {}, () => {})
    const req = loadRequest(wx, baseSession())
    let err = ''
    try { await req.uploadPhoto('/tmp/d.png') } catch (e) { err = e.message }
    check('UPL-U09', 'HTTP 200 非 JSON 响应必须 reject', !!err, err)
  }
  // status errors
  const statusCases = [
    [400, '照片格式或参数不正确'], [403, '无权上传照片'], [404, '上传接口不存在'], [413, '图片大小不能超过 5MB'], [500, '服务器异常，照片上传失败'],
  ]
  for (const [status, expected] of statusCases) {
    const { wx } = makeWx((o) => o.success({ statusCode: status, data: JSON.stringify({ success: false, message: '' }) }), () => {}, () => {})
    const req = loadRequest(wx, baseSession())
    let err = ''
    try { await req.uploadPhoto('/tmp/e.png') } catch (e) { err = e.message }
    check('UPL-U10-' + status, 'HTTP ' + status + ' 映射受控失败文案', err.indexOf(expected) >= 0, err)
  }
  // 401 clears session + reLaunch
  {
    const sess = baseSession()
    const { wx, calls } = makeWx((o) => o.success({ statusCode: 401, data: JSON.stringify({ success: false, message: '未登录' }) }), () => {}, () => {})
    global.getCurrentPages = () => [{ route: 'pages/check/check' }]
    const req = loadRequest(wx, sess)
    let err = ''
    try { await req.uploadPhoto('/tmp/f.png') } catch (e) { err = e.message }
    check('UPL-U11', 'HTTP 401 清会话并 reLaunch 登录页且 reject', sess.cleared === true && calls.reLaunch.length === 1 && calls.reLaunch[0].url === '/pages/login/login' && err.indexOf('登录态') >= 0, err)
  }
  // network fail
  {
    const { wx } = makeWx((o) => o.fail({ errMsg: 'uploadFile:fail timeout' }), () => {}, () => {})
    const req = loadRequest(wx, baseSession())
    let err = ''
    try { await req.uploadPhoto('/tmp/g.png') } catch (e) { err = e.message }
    check('UPL-U12', 'wx.uploadFile 网络失败 reject 受控提示', err.indexOf('请检查网络') >= 0, err)
  }
  // downloadPhoto numeric -> v1 url -> download file
  {
    const { wx, calls } = makeWx(() => {}, (o) => o.success({ statusCode: 200, tempFilePath: '/tmp/downloaded.png' }), (o) => o.success({ statusCode: 200, data: { success: true, data: { url: 'https://signed.example/obj?x=1' } } }))
    const req = loadRequest(wx, baseSession())
    const p = await req.downloadPhoto('301')
    check('UPL-U13', 'downloadPhoto 数字附件编号 -> v1 /attachments/:id/url -> 下载预签名 URL', p === '/tmp/downloaded.png' && calls.request.length === 1 && calls.request[0].url === 'https://api.test.invalid/api/mobile/v1/attachments/301/url' && calls.download[0].url === 'https://signed.example/obj?x=1', calls.request[0] && calls.request[0].url)
  }
  // downloadPhoto numeric failure -> reject
  {
    const { wx } = makeWx(() => {}, () => {}, (o) => o.success({ statusCode: 403, data: { success: false, message: '无权访问该附件' } }))
    const req = loadRequest(wx, baseSession())
    let err = ''
    try { await req.downloadPhoto('301') } catch (e) { err = e.message }
    check('UPL-U14', 'downloadPhoto v1 取地址失败 reject（不返回无效文件）', err.indexOf('无权访问') >= 0, err)
  }
  // downloadPhoto legacy nonnumeric -> old path unchanged
  {
    // PHASE08 起历史非数字 token 先查 v1 /attachments/legacy/:token/url；mock 返回 404 以模拟未迁移历史 token 并验证回退旧路径
    const { wx, calls } = makeWx(() => {}, (o) => o.success({ statusCode: 200, tempFilePath: '/tmp/legacy.png' }), (o) => o.success({ statusCode: 404, data: JSON.stringify({ success: false, code: 'LEGACY_ATTACHMENT_NOT_MIGRATED', message: '历史附件未迁移' }) }))
    const req = loadRequest(wx, baseSession())
    const p = await req.downloadPhoto('legacy-token-9')
    check('UPL-U15', 'downloadPhoto 历史 file_token 保持旧 /api/mobile/photo?ft= 路径', p === '/tmp/legacy.png' && calls.download[0].url === 'https://api.test.invalid/api/mobile/photo?ft=legacy-token-9', calls.download[0].url)
  }
}

// ---------- 3) hazard/form/form.ts submit 集成 ----------
function loadForm(apiPostImpl) {
  const contractsMod = loadModule('miniprogram/utils/contracts.ts', {})
  let pageDef = null
  const prevPage = global.Page
  global.Page = (d) => { pageDef = d }
  const wxState = { toasts: [], redirects: [], loading: 0, hide: 0 }
  global.wx = {
    showToast: (o) => wxState.toasts.push(o.title),
    showLoading: () => { wxState.loading += 1 },
    hideLoading: () => { wxState.hide += 1 },
    redirectTo: (o) => wxState.redirects.push(o.url),
    getFileSystemManager: () => ({ readFile: () => {} }),
  }
  try {
    loadModule('miniprogram/pages/hazard/form/form.ts', {
      '../../../utils/api': { apiPost: apiPostImpl },
      '../../../utils/session': { requireSession: () => ({ ok: true }) },
      '../../../utils/format': { newClientRequestId: () => 'REQ-P07-1', nowInspectionTime: () => '2027-01-02 17:00:00' },
      '../../../utils/contracts': contractsMod,
    })
  } finally { global.Page = prevPage }
  const instance = Object.assign({}, pageDef, {
    data: Object.assign({}, pageDef.data, {
      category: '消防安全', level: '一般隐患', description: '测试隐患描述', photos: [], step: 'form',
    }),
    setData(patch) { Object.assign(this.data, patch) },
  })
  return { instance, wxState, pageDef }
}
async function runFormTests() {
  // Backend new contract: top-level record_id + hazardId
  {
    const { instance, wxState } = loadForm(async () => ({ ok: true, status: 200, message: '操作成功', body: { code: 0, success: true, idempotent: false, record_id: '501', hazardId: '501', item: { recordId: '501' }, data: { record_id: '501', hazardId: '501', item: { recordId: '501' } } } }))
    await instance.submit()
    check('HFM-U09', '真实 form.ts 提交：顶层 record_id/hazardId 归一化并跳转 done 页携带正确 id', wxState.redirects.length === 1 && wxState.redirects[0].indexOf('id=501') >= 0, wxState.redirects[0])
  }
  // Legacy recordIds[0]
  {
    const { instance, wxState } = loadForm(async () => ({ ok: true, status: 200, message: '', body: { code: 0, success: true, recordIds: ['502'] } }))
    await instance.submit()
    check('HFM-U10', '真实 form.ts 提交：历史 recordIds[0] 仍兼容', wxState.redirects.length === 1 && wxState.redirects[0].indexOf('id=502') >= 0, wxState.redirects[0])
  }
  // Nested data
  {
    const { instance, wxState } = loadForm(async () => ({ ok: true, status: 200, message: '', body: { code: 0, success: true, data: { hazardId: 503 } } }))
    await instance.submit()
    check('HFM-U11', '真实 form.ts 提交：data.hazardId 归一化并跳转', wxState.redirects.length === 1 && wxState.redirects[0].indexOf('id=503') >= 0, wxState.redirects[0])
  }
  // Empty success response: no fake id navigation
  {
    const { instance, wxState } = loadForm(async () => ({ ok: true, status: 200, message: '', body: { code: 0, success: true } }))
    await instance.submit()
    check('HFM-U12', '真实 form.ts 提交：空响应不跳转空 id，给出提示', wxState.redirects.length === 0 && wxState.toasts.some((t) => t.indexOf('未返回记录编号') >= 0), wxState.toasts.join('|'))
  }
  // Failure retry: API failure toast and submitting reset; then retry success
  {
    let n = 0
    const { instance, wxState } = loadForm(async () => {
      n += 1
      if (n === 1) return { ok: false, status: 500, message: '服务器异常', body: {} }
      return { ok: true, status: 200, message: '', body: { success: true, record_id: '504' } }
    })
    await instance.submit()
    const afterFail = { submitting: instance.data.submitting, redirects: wxState.redirects.length, toast: wxState.toasts.slice() }
    await instance.submit()
    check('HFM-U13', '真实 form.ts 失败提示并复位 submitting，重试成功跳转正确 id（无重复提交锁死）', afterFail.submitting === false && afterFail.redirects === 0 && afterFail.toast.some((t) => t.indexOf('服务器异常') >= 0) && wxState.redirects.length === 1 && wxState.redirects[0].indexOf('id=504') >= 0, wxState.redirects[0])
  }
  // Duplicate success responses deterministic id
  {
    const resp = { ok: true, status: 200, message: '', body: { success: true, idempotent: true, record_id: '505', hazardId: '505' } }
    const { instance, wxState } = loadForm(async () => resp)
    await instance.submit()
    check('HFM-U14', '真实 form.ts 幂等重复响应返回同一 id 并跳转（不拼接重复 id）', wxState.redirects.length === 1 && wxState.redirects[0].indexOf('id=505') >= 0 && wxState.redirects[0].split('id=').length === 2, wxState.redirects[0])
  }
}

;(async () => {
  try {
    await runRequestTests()
    await runFormTests()
  } catch (e) {
    check('HARNESS', '测试执行未抛异常', false, e && e.stack ? e.stack : String(e))
  }
  const passed = results.filter((r) => r.pass).length
  const summary = { total: results.length, passed, failed: results.length - passed, results }
  fs.mkdirSync(path.dirname(outJson), { recursive: true })
  fs.writeFileSync(outJson, JSON.stringify(summary, null, 2) + '\n')
  console.log(`SUMMARY total=${summary.total} passed=${passed} failed=${summary.failed}`)
  process.exit(summary.failed ? 1 : 0)
})()
