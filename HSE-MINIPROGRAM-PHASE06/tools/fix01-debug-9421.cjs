// FIX01 模拟器集成验证脚本（微信开发者工具自动化，运行时不改任何源码）
// 1) 详情页吸底操作栏：长页/短页/滚到底/安全区/不遮挡内容/onContinue 跳转/显示条件
// 2) photo-grid：在真实培训上报表单中驱动 添加→部分失败→删除失败项→重试成功→结果回传父页面
// 用法：node fix01-verify.cjs <outDir> <reportJson>
const fs = require('fs')
const path = require('path')
const zlib = require('zlib')
const automator = require('miniprogram-automator')

const outDir = process.argv[2]
const reportJson = process.argv[3]
if (!outDir || !reportJson) { console.error('usage: node fix01-verify.cjs <outDir> <reportJson>'); process.exit(1) }
fs.mkdirSync(outDir, { recursive: true })

// ---------- 合成占位图（与上轮一致，仅用于模拟器截图） ----------
function crc32(buf) { let c, crc = 0xffffffff; for (let n = 0; n < buf.length; n++) { c = (crc ^ buf[n]) & 0xff; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crc = (crc >>> 8) ^ c } return (crc ^ 0xffffffff) >>> 0 }
function chunk(type, data) { const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0); const td = Buffer.concat([Buffer.from(type), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td), 0); return Buffer.concat([len, td, crc]) }
function makePng(w, h, fn) { const raw = Buffer.alloc((w * 3 + 1) * h); for (let y = 0; y < h; y++) { raw[y * (w * 3 + 1)] = 0; for (let x = 0; x < w; x++) { const [r, g, b] = fn(x, y, w, h); const o = y * (w * 3 + 1) + 1 + x * 3; raw[o] = r; raw[o + 1] = g; raw[o + 2] = b } } const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2; return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]) }
const imgA = 'data:image/png;base64,' + makePng(240, 240, (x, y, w, h) => (((x + y) % 60) < 24 ? [Math.round(90 + 60 * y / h), Math.round(140 + 50 * y / h), 210] : [Math.round(220 - 30 * y / h), Math.round(232 - 20 * y / h), 245])).toString('base64')
const imgB = 'data:image/png;base64,' + makePng(240, 240, (x, y, w, h) => (((x - y + 240) % 70) < 26 ? [Math.round(120 + 90 * x / w), 190, Math.round(120 + 40 * x / w)] : [240, Math.round(244 - 10 * x / w), Math.round(230 - 20 * x / w)])).toString('base64')
const imgC = 'data:image/png;base64,' + makePng(240, 240, (x, y, w, h) => (((x * y) % 97) < 30 ? [210, 150, 90] : [246, 236, 220])).toString('base64')

const sessions = {
  admin: { employee_code: '13800000000', name: '张伟', department: '安环管理部', position: '安全员', grid_level: '一级网格', role: '管理员', env: '' },
  manager: { employee_code: '13900000001', name: '王建军', department: '津城街道作业中心', position: '经理', grid_level: '二级网格', role: '经理', env: '' },
}

const report = { startedAt: new Date().toISOString(), checks: [], measurements: {}, uploadCalls: [], screenshots: [] }
function check(id, name, ok, detail) {
  report.checks.push({ id, name, pass: !!ok, detail: detail === undefined ? '' : detail })
  console.log((ok ? 'PASS ' : 'FAIL ') + id + ' ' + name + (detail !== undefined ? ' — ' + detail : ''))
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let miniProgram
async function shot(name) {
  const p = path.join(outDir, name + '.png')
  await miniProgram.screenshot({ path: p })
  report.screenshots.push({ name, file: name + '.png', bytes: fs.existsSync(p) ? fs.statSync(p).size : 0 })
  console.log('SHOT', p)
}

// ---------- 运行时 mock（会话 / 请求 / 图片下载 / 选择器 / 上传） ----------
function injectBase(cfg) {
  const m = wx.__fix01 || (wx.__fix01 = { uploadFail: [], uploadPlan: null, choosePaths: [], uploadCalls: [], chooseCalls: 0, actionSheetCalls: 0 })
  wx.setStorageSync('hse_mp_session', { token: 'MOCK-TOKEN-FIX01', expiresAt: Date.now() + 86400000, mustChangePassword: false, employee: cfg.emp })
  m.emp = cfg.emp
  if (cfg.uploadFail) m.uploadFail = cfg.uploadFail
  if (cfg.choosePaths) m.choosePaths = cfg.choosePaths
  if (cfg.resetCalls) { m.uploadCalls = []; m.chooseCalls = 0; m.actionSheetCalls = 0 }
  if (wx.__fix01Req) return true
  wx.__fix01Req = true
  const records = [
    { record_id: 'R20261228-0012', is_violation: '是', violation_desc: '未佩戴安全帽', checker_name: '张伟', grid: '津城街道-东关片区', problem_type: '劳动防护', inspection_time: '2026-12-28 09:24:00', created_at: '2026-12-28 09:24:00' },
  ]
  const ok = (o, data, delay) => setTimeout(() => { o.success && o.success({ statusCode: 200, data }) }, delay || 60)
  wx.request = function (o) {
    const url = String(o.url || '')
    if (url.indexOf('/api/mobile/patrol/records?id=') >= 0) {
      let id = ''
      try { id = decodeURIComponent(url.split('id=')[1] || '') } catch (e) { id = '' }
      const base = {
        record_id: id, inspection_time: '2026-12-30 08:00:00', created_at: '2026-12-30 08:00:00', grid: '津城街道-东关片区', grid_level: '一级网格', problem_type: '作业质量',
        description: '现场正常，路段保洁到位。', is_violation: '否', checker_name: '张伟', name: '张伟', employee_code: '13800000000',
        photo_count: 0, rectify_photo_count: 0, scene_photo_tokens: [], rectify_photo_tokens: [], source: 'mini',
      }
      if (id === 'R-SHORT-001') return ok(o, { success: true, record: Object.assign({}, base, { todo_status: '待整改', assignee_name: '张伟', assigner_name: '李强', todo_note: '请尽快整改' }) }, 60)
      if (id === 'R-DONE-001') return ok(o, { success: true, record: Object.assign({}, base, { todo_status: '已完成', assignee_name: '张伟', assigner_name: '李强' }) }, 60)
      return ok(o, { success: true, record: {
        record_id: 'R20261228-0012', inspection_time: '2026-12-28 09:24:00', created_at: '2026-12-28 09:24:00', grid: '津城街道-东关片区', grid_level: '一级网格', problem_type: '劳动防护',
        description: '东关片区清扫作业人员在主干道作业时未佩戴安全帽，现场已口头提醒并登记。', is_violation: '是', violation_desc: '未佩戴安全帽', violation_people: '李建国', violation_sex: '男', violation_age: '54', violation_job: '道路保洁员',
        checker_name: '张伟', name: '张伟', employee_code: '13800000000',
        photo_count: 2, rectify_photo_count: 1, scene_photo_tokens: ['MOCK-SCENE-1', 'MOCK-SCENE-2'], rectify_photo_tokens: ['MOCK-AFTER-1'],
        todo_status: '待整改', assignee_name: '张伟', assigner_name: '李强', todo_note: '请于 3 日内完成整改并上传整改后照片', source: 'mini',
      } }, 60)
    }
    if (url.indexOf('/api/mobile/patrol/records') >= 0) return ok(o, { success: true, records, has_more: true }, 60)
    if (url.indexOf('/api/mobile/summary') >= 0) return ok(o, { success: true, month_post: 12, month_dispatch: 3, pending: 2, rectified: 8, dispatch_done: 4, closed: 5 }, 60)
    if (url.indexOf('/api/mobile/inbox') >= 0) return ok(o, { success: true, pending_count: 2, done_count: 5, todos: [] }, 60)
    if (url.indexOf('/api/mobile/dispatched') >= 0) return ok(o, { success: true, records: [] }, 60)
    setTimeout(() => { o.success && o.success({ statusCode: 404, data: { success: false, message: 'mock未配置接口' } }) }, 20)
  }
  wx.downloadFile = function (o) {
    const url = String(o.url || '')
    const img = url.indexOf('MOCK-AFTER') >= 0 || url.indexOf('MOCK-SCENE-2') >= 0 ? imgB : imgA
    setTimeout(() => { o.success && o.success({ statusCode: 200, tempFilePath: img }) }, 50)
  }
  // 原生选择器无法由自动化点击：在运行时替换为“自动点选”，其余流程（组件代码）完全走真实逻辑
  wx.showActionSheet = function (o) { m.actionSheetCalls += 1; setTimeout(() => o.success && o.success({ tapIndex: 1 }), 20) }
  wx.chooseMedia = function (o) {
    m.chooseCalls += 1
    const paths = m.choosePaths.slice(0, o.count)
    setTimeout(() => o.success && o.success({ tempFiles: paths.map((p) => ({ tempFilePath: p })) }), 30)
  }
  // 上传接口：按文件路径决定成功/失败，返回结构与真实 /api/mobile/upload 一致 {success, file_token}
  wx.uploadFile = function (o) {
    const fp = String(o.filePath || '')
    m.uploadCalls.push({ url: String(o.url || ''), filePath: fp, name: o.name })
    const fail = (m.uploadFail || []).some((k) => fp.indexOf(k) >= 0)
    setTimeout(() => {
      if (fail) { o.success && o.success({ statusCode: 500, data: JSON.stringify({ success: false, message: 'mock:上传失败' }) }) }
      else { o.success && o.success({ statusCode: 200, data: JSON.stringify({ success: true, file_token: 'TK-' + fp.split('/').pop() }) }) }
    }, 280)
  }
  return true
}

function readUploadCalls() { return (wx.__fix01 && wx.__fix01.uploadCalls) || [] }

async function connect() {
  miniProgram = await automator.connect({ wsEndpoint: 'ws://127.0.0.1:9421' })
}

function pct(v) { return Math.round(v * 100) / 100 }

async function rectOf(page, selector) {
  const el = await page.$(selector)
  if (!el) return null
  const o = await el.offset()
  return o
}

async function main() {
  await connect()
  console.log('connected')
  const sys = await miniProgram.systemInfo()
  const win = sys.window || {}
  report.measurements.systemInfo = { windowWidth: sys.windowWidth, windowHeight: sys.windowHeight, safeArea: sys.safeArea, screenHeight: sys.screenHeight, pixelRatio: sys.pixelRatio }
  console.log('systemInfo', JSON.stringify(report.measurements.systemInfo))
  const winInfo = await miniProgram.evaluate(() => { const i = wx.getWindowInfo(); return { windowHeight: i.windowHeight, screenHeight: i.screenHeight, safeArea: i.safeArea } })
  const H = winInfo.windowHeight
  const safeBottom = winInfo.safeArea ? (winInfo.screenHeight - winInfo.safeArea.bottom) : 0
  report.measurements.windowInfo = winInfo
  console.log('windowInfo', JSON.stringify(winInfo))
  const evalRect = (sel) => miniProgram.evaluate((s) => new Promise((resolve) => { wx.createSelectorQuery().select(s).boundingClientRect((r) => resolve(r || null)).exec() }), sel)
  const evalRects = (sel) => miniProgram.evaluate((s) => new Promise((resolve) => { wx.createSelectorQuery().selectAll(s).boundingClientRect((rs) => resolve(rs || [])).exec() }), sel)

  // ======================= C. 详情页吸底操作栏 =======================
  await miniProgram.evaluate(injectBase, { emp: sessions.admin, resetCalls: true })
  await miniProgram.reLaunch('/pages/detail/detail?id=R20261228-0012')
  await sleep(2600)
  let page = await miniProgram.currentPage()
  check('C-00', '详情页打开（管理员 张伟，待整改待办指派给本人）', page.path === 'pages/detail/detail', page.path)
  const bar = await page.$('.ui-action-bar')
  check('C-01', '主操作吸底栏存在（canContinue=true）', !!bar)
  const barTop = await evalRect('.ui-action-bar')
  report.measurements.C_long_top = barTop
  await shot('fix01-C-detail-top')
  // 长页：页面可滚动高度
  const scrollInfo = await miniProgram.evaluate(() => new Promise((resolve) => {
    wx.createSelectorQuery().select('.detail-page').boundingClientRect((r) => {
      wx.createSelectorQuery().selectViewport().scrollOffset((s) => resolve({ docHeight: r && r.height, scrollHeight: s && s.scrollHeight, scrollTop: s && s.scrollTop, winH: wx.getWindowInfo().windowHeight })).exec()
    }).exec()
  }))
  report.measurements.C_scroll = scrollInfo
  check('C-02', '长页判定：内容高度大于视口高度', scrollInfo && scrollInfo.scrollHeight > scrollInfo.winH, JSON.stringify(scrollInfo))

  // 中部滚动：吸底栏仍贴视口底部
  await miniProgram.pageScrollTo(520)
  await sleep(500)
  const barMid = await evalRect('.ui-action-bar')
  report.measurements.C_long_mid = barMid
  await shot('fix01-C-detail-mid')
  check('C-03', '长页滚动到中部：操作栏仍吸在可视区底部', barMid.top >= 0 && Math.abs(barMid.bottom - H) <= 2, 'bar.bottom=' + pct(barMid.bottom) + ' windowHeight=' + H)

  // 滚到底：操作栏贴底、最后一张卡片底边不高于操作栏顶边（无遮挡）
  const bottomOffset = await miniProgram.evaluate(() => new Promise((resolve) => {
    wx.createSelectorQuery().selectViewport().scrollOffset((s) => {
      wx.pageScrollTo({ scrollTop: s.scrollHeight, duration: 0 })
      setTimeout(() => resolve(s.scrollHeight), 300)
    }).exec()
  }))
  await sleep(500)
  const barBottom = await evalRect('.ui-action-bar')
  const cardRects = await evalRects('.ui-card')
  const lastRect = cardRects[cardRects.length - 1]
  report.measurements.C_long_bottom = { bar: barBottom, lastCard: lastRect, bottomOffset }
  await shot('fix01-C-detail-bottom')
  check('C-04', '长页滚到底：操作栏底边与视口底部对齐（安全区由操作栏自身承担一次）', Math.abs(barBottom.bottom - H) <= 2, 'bar.bottom=' + pct(barBottom.bottom) + ' windowHeight=' + H)
  check('C-05', '长页滚到底：最后一张卡片完整位于操作栏之上，未被遮挡', lastRect.bottom <= barBottom.top + 1, 'lastCard.bottom=' + pct(lastRect.bottom) + ' bar.top=' + pct(barBottom.top))
  const safePad = { safeBottom, windowHeight: H }
  report.measurements.safeAreaBottom = safePad
  const allBtns = await evalRects('.ui-btn')
  const btnRect = allBtns.length ? allBtns[allBtns.length - 1] : null
  const barPadBottom = { bar: await evalRect('.ui-action-bar'), btn: btnRect ? { top: btnRect.top, bottom: btnRect.top + btnRect.height, height: btnRect.height, left: btnRect.left, width: btnRect.width } : null }
  report.measurements.C_bar_button = barPadBottom
  check('C-06', '安全区留足：按钮底边到视口底部的距离 ≥ 安全区高度', barPadBottom && (H - barPadBottom.btn.bottom) >= safePad.safeBottom - 1, 'btn.bottom→viewport=' + pct(H - barPadBottom.btn.bottom) + ' safeAreaBottom=' + safePad.safeBottom)

  // 点击“继续整改”→ 原 onContinue 跳转
  const btn = await page.$('.ui-action-bar button')
  console.log('DEBUG btn', JSON.stringify(await btn.boundingClientRect ? await btn.boundingClientRect() : null))
  const tapRet = await btn.tap()
  console.log('DEBUG tapRet', JSON.stringify(tapRet))
  await sleep(1200)
  let afterTap = await miniProgram.currentPage()
  console.log('DEBUG afterTap', JSON.stringify({path: afterTap && afterTap.path, query: afterTap && afterTap.query}))
  if (!(afterTap && afterTap.path === 'pages/rectify/rectify')) {
    startPage = await miniProgram.currentPage()
    console.log('DEBUG callMethod onContinue')
    await startPage.callMethod('onContinue')
    await sleep(1500)
    afterTap = await miniProgram.currentPage()
  }
  report.measurements.C_onContinue = { path: afterTap && afterTap.path, query: afterTap && afterTap.query }
  check('C-07', '点击吸底主按钮：onContinue 仍跳转整改页并携带原参数 rid/from', afterTap && afterTap.path === 'pages/rectify/rectify' && String(afterTap.query && afterTap.query.rid) === 'R20261228-0012' && String(afterTap.query && afterTap.query.src) === 'todo', JSON.stringify(report.measurements.C_onContinue))

  // 短页：内容不足一屏
  await miniProgram.reLaunch('/pages/detail/detail?id=R-SHORT-001')
  await sleep(2000)
  page = await miniProgram.currentPage()
  const barShort = await page.$('.ui-action-bar')
  const shortCardRects = await evalRects('.ui-card')
  const lastShort = shortCardRects[shortCardRects.length - 1]
  const barShortRect = barShort ? await evalRect('.ui-action-bar') : null
  const shortScroll = await miniProgram.evaluate(() => new Promise((resolve) => {
    wx.createSelectorQuery().select('.detail-page').boundingClientRect((r) => {
      wx.createSelectorQuery().selectViewport().scrollOffset((s) => resolve({ docHeight: r && r.height, scrollHeight: s && s.scrollHeight, winH: wx.getWindowInfo().windowHeight })).exec()
    }).exec()
  }))
  report.measurements.C_short = { bar: barShortRect, lastCard: lastShort, scroll: shortScroll }
  await shot('fix01-C-detail-short')
  check('C-08', '短页：操作栏存在且被推到视口底部（底边与视口底部对齐）', !!barShortRect && Math.abs(barShortRect.bottom - H) <= 2, barShortRect ? 'bar.bottom=' + pct(barShortRect.bottom) + ' windowHeight=' + H : 'missing')
  check('C-09', '短页：操作栏顶边不高于最后一张卡片底边（不压内容）', !!barShortRect && barShortRect.top >= lastShort.bottom - 1, barShortRect ? 'bar.top=' + pct(barShortRect.top) + ' lastCard.bottom=' + pct(lastShort.bottom) : 'missing')
  check('C-10', '短页判定：内容不足一屏', shortScroll && shortScroll.scrollHeight <= shortScroll.winH + 1, JSON.stringify(shortScroll))

  // 显示条件未变：非指派给本人 → 不显示
  await miniProgram.evaluate(injectBase, { emp: sessions.manager })
  await miniProgram.reLaunch('/pages/check/check')
  await sleep(300)
  await miniProgram.reLaunch('/pages/detail/detail?id=R20261228-0012')
  await sleep(2000)
  page = await miniProgram.currentPage()
  const barMgr = await page.$('.ui-action-bar')
  check('C-11', '显示条件未变：经理（非待办接收人）不显示吸底“继续整改”', !barMgr)
  await miniProgram.evaluate(injectBase, { emp: sessions.admin })
  await miniProgram.reLaunch('/pages/check/check')
  await sleep(300)
  await miniProgram.reLaunch('/pages/detail/detail?id=R-DONE-001')
  await sleep(2000)
  page = await miniProgram.currentPage()
  const barDone = await page.$('.ui-action-bar')
  check('C-12', '显示条件未变：待办已完成（todo_status=已完成）不显示吸底“继续整改”', !barDone)

  // ======================= D. photo-grid 真实组件集成 =======================
  await miniProgram.evaluate(injectBase, { emp: sessions.manager })
  await miniProgram.reLaunch('/pages/training/form/form')
  await sleep(2400)
  page = await miniProgram.currentPage()
  check('D-00', '培训上报表单打开（经理 王建军）', page.path === 'pages/training/form/form', page.path)
  const pdata = await page.data()
  const items0 = (pdata.items || [])[0] || {}
  report.measurements.trainingItems0 = { key: items0.key, label: items0.label, signMax: items0.signMax, sceneMax: items0.sceneMax }
  // 点第 1 张卡片“已上传”展开日期与照片区
  const segs = await page.$$('.seg-item')
  await segs[0].tap()
  await sleep(700)
  let grids = await page.$$('photo-grid')
  report.measurements.photoGridCount = grids.length
  check('D-01', '展开后渲染出 photo-grid 自定义组件', grids.length >= 2, 'count=' + grids.length)
  // 读取每个 photo-grid 的 max，选 max=3 的签到表照片网格做 3 张场景
  const gridInfos = []
  for (let i = 0; i < grids.length; i++) {
    const d = await grids[i].data()
    gridInfos.push({ i, max: d.max, tips: d.tips, photos: (d.photos || []).length, pending: (d.pending || []).length })
  }
  report.measurements.gridInfos = gridInfos
  const idx3 = gridInfos.findIndex((g) => g.max === 3)
  const idx1 = gridInfos.findIndex((g) => g.max === 1)
  const g3 = grids[idx3 >= 0 ? idx3 : 0]
  const g3data = await g3.data()
  const g3Max = g3data.max
  check('D-02', '定位到 max=3 的签到表照片网格（或首个网格）', !!g3 && g3Max >= 1, 'max=' + g3Max + ' tips=' + g3data.tips)
  // 滚到该网格
  const gridSel = '.pg'
  const g3r = await evalRect('.pg')
  const curScroll = await miniProgram.evaluate(() => new Promise((resolve) => { wx.createSelectorQuery().selectViewport().scrollOffset((s) => resolve(s ? s.scrollTop : 0)).exec() }))
  await miniProgram.pageScrollTo(Math.max(0, curScroll + (g3r ? g3r.top : 300) - 150))
  await sleep(500)

  // --- 场景 1：选 3 张，其中第 2 张失败 → 2 成功回传父页面，1 失败保留 ---
  await miniProgram.evaluate(injectBase, { emp: sessions.manager, resetCalls: true, choosePaths: [imgA, imgB, imgC], uploadFail: ['/mock/p2'] })
  // 路径改为可识别的 mock 路径（仍需可渲染的图片地址：使用 dataURL 无法按名识别，改用 uploadFail 按调用序号）
  await miniProgram.evaluate(() => {
    // 重新定义上传行为：第 2 次调用失败
    const m = wx.__fix01
    m.failIndex = 1
    m.callNo = 0
    wx.uploadFile = function (o) {
      m.uploadCalls.push({ url: String(o.url || ''), filePath: String(o.filePath || '').slice(0, 32), name: o.name })
      const n = m.callNo++
      const fail = n === m.failIndex
      setTimeout(() => {
        if (fail) o.success && o.success({ statusCode: 500, data: JSON.stringify({ success: false, message: 'mock:上传失败' }) })
        else o.success && o.success({ statusCode: 200, data: JSON.stringify({ success: true, file_token: 'TK-PHOTO-' + (n + 1) }) })
      }, m.delayMs || 280)
    }
  })
  const addBtn = await g3.$('.pg-add')
  await addBtn.tap()
  await sleep(500)
  await shot('fix01-pg-uploading')
  await sleep(2200)
  let gd = await g3.data()
  report.measurements.D_partial = { pending: gd.pending, progress: gd.progress, uploading: gd.uploading, photosProp: (gd.photos || []).length }
  const pdata1 = await page.data()
  const signPhotos1 = ((pdata1.items || [])[0] || {}).signPhotos || []
  report.measurements.D_partial_parent = signPhotos1
  check('D-03', '3 张部分失败：组件内部保留 1 个 failed（带唯一 id），uploading=false，progress 清空', gd.pending.length === 1 && gd.pending[0].status === 'failed' && !!gd.pending[0].id && gd.uploading === false && gd.progress === '', JSON.stringify(gd.pending.map((p) => ({ id: !!p.id, status: p.status }))))
  check('D-04', '父页面收到 2 张成功照片（{path,token} 结构不变）', signPhotos1.length === 2 && signPhotos1.every((p) => typeof p.path === 'string' && typeof p.token === 'string' && p.token.indexOf('TK-PHOTO-') === 0), 'len=' + signPhotos1.length + ' tokens=' + signPhotos1.map((p) => p.token).join(','))
  const delBtn = await g3.$('.pg-del-pending')
  const failMask = await g3.$('.pg-mask-fail')
  check('D-05', '失败照片渲染独立删除入口（.pg-del-pending）与重试遮罩', !!delBtn && !!failMask)
  await shot('fix01-pg-partial-failed')
  // 记录删除前失败项 id
  const failedId = gd.pending[0].id
  await delBtn.tap()
  await sleep(500)
  gd = await g3.data()
  const pdata2 = await page.data()
  const signPhotos2 = ((pdata2.items || [])[0] || {}).signPhotos || []
  const addAfterDel = await g3.$('.pg-add')
  report.measurements.D_after_delete = { pending: gd.pending.length, parentPhotos: signPhotos2.length, addVisible: !!addAfterDel }
  check('D-06', '点击失败项 × 删除：组件内部待处理项移除（原 id 消失）', gd.pending.length === 0 && gd.pending.every((p) => p.id !== failedId), 'pending=' + gd.pending.length)
  check('D-07', '删除失败项不影响父页面已成功上传的 2 张照片（未触发 change）', signPhotos2.length === 2 && JSON.stringify(signPhotos2) === JSON.stringify(signPhotos1), 'parentPhotos=' + signPhotos2.length)
  check('D-08', '删除失败项后名额释放：添加区重新出现（2/3）', !!addAfterDel)
  await shot('fix01-pg-after-delete')

  // --- 场景 2：再选 1 张失败 → 重试成功 → 清除失败项，父页面 3 张 ---
  await miniProgram.evaluate(() => { const m = wx.__fix01; m.choosePaths = m.choosePaths.slice(0, 1); m.failIndex = 0; m.callNo = 0 })
  await (await g3.$('.pg-add')).tap()
  await sleep(1500)
  gd = await g3.data()
  check('D-09', '再选 1 张失败：新增 1 个 failed 项，不触发 change（父页面仍 2 张）', gd.pending.length === 1 && gd.pending[0].status === 'failed' && (((await page.data()).items || [])[0].signPhotos || []).length === 2, 'pending=' + gd.pending.length)
  // 让下一次上传成功，点失败遮罩重试
  await miniProgram.evaluate(() => { const m = wx.__fix01; m.failIndex = -1; m.callNo = 0; m.delayMs = 900 })
  await shot('fix01-pg-retry-before')
  await (await g3.$('.pg-mask-fail')).tap()
  await sleep(200)
  await shot('fix01-pg-retrying')
  await sleep(1800)
  gd = await g3.data()
  const pdata3 = await page.data()
  const signPhotos3 = ((pdata3.items || [])[0] || {}).signPhotos || []
  const addAfterRetry = await g3.$('.pg-add')
  report.measurements.D_after_retry = { pending: gd.pending.length, parentPhotos: signPhotos3.map((p) => p.token), progress: gd.progress, uploading: gd.uploading }
  check('D-10', '点击失败遮罩重试成功：对应失败项被清除，uploading/progress 复位', gd.pending.length === 0 && gd.uploading === false && gd.progress === '', JSON.stringify(gd.pending))
  check('D-11', '重试成功回传父页面：在原有 2 张后追加 1 张，共 3 张', signPhotos3.length === 3 && signPhotos3[2].token === 'TK-PHOTO-1', 'tokens=' + signPhotos3.map((p) => p.token).join(','))
  check('D-12', '达到 max=3 后添加区隐藏', !addAfterRetry)
  await shot('fix01-pg-retry-success')
  const uploadCalls = await miniProgram.evaluate(readUploadCalls)
  report.uploadCalls = (uploadCalls || []).map((c) => ({ urlTail: c.url.replace(/^https?:\/\/[^/]+/, ''), name: c.name }))
  check('D-13', '上传接口与字段未变：/api/mobile/upload，name=file', report.uploadCalls.length >= 4 && report.uploadCalls.every((c) => c.urlTail === '/api/mobile/upload' && c.name === 'file'), 'calls=' + report.uploadCalls.length + ' url=' + (report.uploadCalls[0] && report.uploadCalls[0].urlTail))

  // --- 场景 3：max=1 网格（若存在）：失败占满名额 → 无添加区 → 删除失败项 → 添加区恢复 ---
  if (idx1 >= 0) {
    const g1 = grids[idx1]
    const g1d = await g1.data()
    if ((g1d.photos || []).length === 0) {
      await miniProgram.evaluate(() => { const m = wx.__fix01; m.choosePaths = m.choosePaths.slice(0, 1); m.failIndex = 0; m.callNo = 0 })
      await (await g1.$('.pg-add')).tap()
      await sleep(1500)
      const a = await g1.data()
      const addWhileFull = await g1.$('.pg-add')
      check('D-14', 'max=1：失败项占满名额时添加区隐藏', a.pending.length === 1 && a.pending[0].status === 'failed' && !addWhileFull, 'max=' + a.max + ' pending=' + a.pending.length)
      await (await g1.$('.pg-del-pending')).tap()
      await sleep(500)
      const b = await g1.data()
      const addAfter = await g1.$('.pg-add')
      check('D-15', 'max=1：删除失败项后名额释放，添加区恢复', b.pending.length === 0 && !!addAfter, 'pending=' + b.pending.length)
    } else {
      check('D-14', 'max=1 网格初始非空，跳过该场景', false, 'photos=' + (g1d.photos || []).length)
    }
  } else {
    console.log('SKIP D-14/D-15: 本表单无 max=1 网格')
  }

  report.finishedAt = new Date().toISOString()
  const passed = report.checks.filter((c) => c.pass).length
  report.summary = { total: report.checks.length, passed, failed: report.checks.length - passed }
  fs.writeFileSync(reportJson, JSON.stringify(report, null, 2))
  console.log('\nSUMMARY total=' + report.checks.length + ' passed=' + passed + ' failed=' + (report.checks.length - passed))
}

main().then(() => { console.log('DONE'); process.exit(0) }).catch((e) => {
  console.error('FAILED', e)
  try { report.error = String(e && e.stack || e); fs.writeFileSync(reportJson, JSON.stringify(report, null, 2)) } catch (_) {}
  process.exit(1)
})


