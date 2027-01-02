// 截图脚本：使用 miniprogram-automator 连接微信开发者工具自动化端口，
// 运行时 mock 登录态与接口（不改任何项目源码），对四类样板页截图。
// 用法：node shot.cjs <mode: feature|baseline> <outDir>
const fs = require('fs')
const path = require('path')
const zlib = require('zlib')
const automator = require('miniprogram-automator')

const mode = process.argv[2] || 'feature'
const outDir = process.argv[3]
if (!outDir) { console.error('outDir required'); process.exit(1) }
fs.mkdirSync(outDir, { recursive: true })

// ---------- 生成合成占位图（非真实业务照片，仅用于模拟器截图） ----------
function crc32(buf) {
  let c, crc = 0xffffffff
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    crc = (crc >>> 8) ^ c
  }
  return (crc ^ 0xffffffff) >>> 0
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0)
  const td = Buffer.concat([Buffer.from(type), data])
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td), 0)
  return Buffer.concat([len, td, crc])
}
function makePng(w, h, fn) {
  const raw = Buffer.alloc((w * 3 + 1) * h)
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0
    for (let x = 0; x < w; x++) {
      const [r, g, b] = fn(x, y, w, h)
      const o = y * (w * 3 + 1) + 1 + x * 3
      raw[o] = r; raw[o + 1] = g; raw[o + 2] = b
    }
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}
const pngA = makePng(240, 240, (x, y, w, h) => {
  const stripe = ((x + y) % 60) < 24
  const t = y / h
  return stripe ? [Math.round(90 + 60 * t), Math.round(140 + 50 * t), 210] : [Math.round(220 - 30 * t), Math.round(232 - 20 * t), 245]
})
const pngB = makePng(240, 240, (x, y, w, h) => {
  const stripe = ((x - y + 240) % 70) < 26
  const t = x / w
  return stripe ? [Math.round(120 + 90 * t), 190, Math.round(120 + 40 * t)] : [240, Math.round(244 - 10 * t), Math.round(230 - 20 * t)]
})
const dataUrlA = 'data:image/png;base64,' + pngA.toString('base64')
const dataUrlB = 'data:image/png;base64,' + pngB.toString('base64')

// ---------- 会话与接口 mock ----------
const sessions = {
  admin: { employee_code: '13800000000', name: '张伟', department: '安环管理部', position: '安全员', grid_level: '一级网格', role: '管理员', env: '' },
  manager: { employee_code: '13900000001', name: '王建军', department: '津城街道作业中心', position: '经理', grid_level: '二级网格', role: '经理', env: '' },
}

function mockScript(sessionKey, opts) {
  const session = sessions[sessionKey]
  const failList = opts.fail ? ['/api/mobile/summary', '/api/mobile/patrol/records'] : []
  const records = [
    { record_id: 'R20261228-0012', is_violation: '是', violation_desc: '未佩戴安全帽', checker_name: '张伟', grid: '津城街道-东关片区', problem_type: '劳动防护', inspection_time: '2026-12-28 09:24:00', created_at: '2026-12-28 09:24:00' },
    { record_id: 'R20261227-0031', is_violation: '是', violation_desc: '清扫作业未穿反光背心', checker_name: '张伟', grid: '津城街道-北关片区', problem_type: '劳动防护', inspection_time: '2026-12-27 14:52:00', created_at: '2026-12-27 14:52:00' },
    { record_id: 'R20261226-0008', is_violation: '否', violation_desc: '', checker_name: '张伟', grid: '津城街道-南关片区', problem_type: '作业质量', inspection_time: '2026-12-26 10:05:00', created_at: '2026-12-26 10:05:00' },
    { record_id: 'R20261225-0019', is_violation: '否', violation_desc: '', checker_name: '张伟', grid: '津城街道-西关片区', problem_type: '设施设备', inspection_time: '2026-12-25 16:40:00', created_at: '2026-12-25 16:40:00' },
    { record_id: 'R20261224-0022', is_violation: '是', violation_desc: '转运站作业未按规定佩戴防护手套', checker_name: '张伟', grid: '津城街道-转运站', problem_type: '劳动防护', inspection_time: '2026-12-24 08:16:00', created_at: '2026-12-24 08:16:00' },
  ]
  return function apply(sessionKey2, failFlag) {
    const emp = sessionKey2 === 'manager' ? {
      employee_code: '13900000001', name: '王建军', department: '津城街道作业中心', position: '经理', grid_level: '二级网格', role: '经理', env: '',
    } : {
      employee_code: '13800000000', name: '张伟', department: '安环管理部', position: '安全员', grid_level: '一级网格', role: '管理员', env: '',
    }
    wx.setStorageSync('hse_mp_session', { token: 'MOCK-TOKEN-FOR-SCREENSHOT', expiresAt: Date.now() + 86400 * 1000, mustChangePassword: false, employee: emp })
    if (wx.__uiuxMock) { wx.__uiuxMock.fail = !!failFlag; return }
    const mock = { fail: !!failFlag, calls: [] }
    wx.__uiuxMock = mock
    const origRequest = wx.request
    wx.request = function (o) {
      const url = String(o.url || '')
      mock.calls.push(url)
      let m
      if ((m = /\/api\/mobile\/patrol\/records\?id=/.exec(url))) {
        if (mock.fail) { setTimeout(() => o.fail && o.fail({ errMsg: 'request:fail mock' }), 50); return }
        setTimeout(() => o.success && o.success({
          statusCode: 200,
          data: {
            success: true,
            record: {
              record_id: 'R20261228-0012', inspection_time: '2026-12-28 09:24:00', created_at: '2026-12-28 09:24:00',
              grid: '津城街道-东关片区', grid_level: '一级网格', problem_type: '劳动防护',
              description: '东关片区清扫作业人员在主干道作业时未佩戴安全帽，现场已口头提醒并登记。',
              is_violation: '是', violation_desc: '未佩戴安全帽', violation_people: '李建国', violation_sex: '男', violation_age: '54', violation_job: '道路保洁员',
              checker_name: '张伟', name: '张伟', employee_code: '13800000000',
              photo_count: 2, rectify_photo_count: 1, scene_photo_tokens: ['MOCK-SCENE-1', 'MOCK-SCENE-2'], rectify_photo_tokens: ['MOCK-AFTER-1'],
              todo_status: '待整改', assignee_name: '张伟', assigner_name: '李强', todo_note: '请于 3 日内完成整改并上传整改后照片', source: 'mini',
            },
          },
        }), 80)
        return
      }
      if (url.indexOf('/api/mobile/patrol/records') >= 0) {
        if (mock.fail) { setTimeout(() => o.fail && o.fail({ errMsg: 'request:fail mock' }), 120); return }
        const isAll = url.indexOf('mine=') < 0
        setTimeout(() => o.success && o.success({ statusCode: 200, data: { success: true, records: records, has_more: true } }), 80)
        return
      }
      if (url.indexOf('/api/mobile/summary') >= 0) {
        if (mock.fail) { setTimeout(() => o.fail && o.fail({ errMsg: 'request:fail mock' }), 120); return }
        setTimeout(() => o.success && o.success({ statusCode: 200, data: { success: true, month_post: 12, month_dispatch: 3, pending: 2, rectified: 8, dispatch_done: 4, closed: 5 } }), 80)
        return
      }
      if (url.indexOf('/api/mobile/inbox') >= 0) {
        setTimeout(() => o.success && o.success({
          statusCode: 200,
          data: {
            success: true, pending_count: 2, done_count: 5,
            todos: [
              { record_id: 'R20261228-0012', todo_status: '待整改', violation_people: '李建国', violation_desc: '未佩戴安全帽', grid: '津城街道-东关片区', assigned_at: '2026-12-28 09:30:00' },
              { record_id: 'R20261227-0031', todo_status: '待整改', violation_people: '王秀兰', violation_desc: '清扫作业未穿反光背心', grid: '津城街道-北关片区', assigned_at: '2026-12-27 15:00:00' },
              { record_id: 'R20261220-0002', todo_status: '已完成', violation_people: '赵强', violation_desc: '转运站未戴手套', grid: '津城街道-转运站', assigned_at: '2026-12-20 08:30:00' },
            ],
          },
        }), 80)
        return
      }
      if (url.indexOf('/api/mobile/dispatched') >= 0) {
        setTimeout(() => o.success && o.success({ statusCode: 200, data: { success: true, records: records.slice(0, 3).map((r) => ({ record_id: r.record_id, is_violation: r.is_violation, violation_desc: r.violation_desc, assignee_name: '李建国', town: '津城街道', assigned_at: r.inspection_time, todo_status: '待整改' })) } }), 80)
        return
      }
      setTimeout(() => o.success && o.success({ statusCode: 404, data: { success: false, message: 'mock:未配置接口 ' + url } }), 30)
    }
    const origDownload = wx.downloadFile
    wx.downloadFile = function (o) {
      const url = String(o.url || '')
      const after = url.indexOf('MOCK-AFTER') >= 0
      const second = url.indexOf('MOCK-SCENE-2') >= 0
      setTimeout(() => o.success && o.success({ statusCode: 200, tempFilePath: after ? dataUrlB : second ? dataUrlB : dataUrlA }), 60)
    }
  }
}

let miniProgram
async function connect() {
  miniProgram = await automator.connect({ wsEndpoint: 'ws://127.0.0.1:9420' })
}

async function setSession(kind, fail) {
  const fnStr = '(' + mockScript.toString() + ')' // not usable directly; define inline instead
}

function mockFn(cfg) {
  const mock = wx.__uiuxMock
  wx.setStorageSync('hse_mp_session', { token: 'MOCK-TOKEN-FOR-SCREENSHOT', expiresAt: Date.now() + 86400000, mustChangePassword: false, employee: cfg.emp })
  let m = wx.__uiuxMock
  if (!m) m = wx.__uiuxMock = { fail: false, calls: [] }
  m.fail = !!cfg.fail
  m.calls = []
  wx.request = function (o) {
    const url = String(o.url || '')
    m.calls.push(url)
    const ok = (data, delay) => setTimeout(() => { o.success && o.success({ statusCode: 200, data: data }) }, delay || 80)
    const bad = () => setTimeout(() => { o.fail && o.fail({ errMsg: 'request:fail mock' }) }, 120)
    if (url.indexOf('/api/mobile/patrol/records?id=') >= 0) {
      if (m.fail) return bad()
      return ok({
        success: true,
        record: {
          record_id: 'R20261228-0012', inspection_time: '2026-12-28 09:24:00', created_at: '2026-12-28 09:24:00',
          grid: '津城街道-东关片区', grid_level: '一级网格', problem_type: '劳动防护',
          description: '东关片区清扫作业人员在主干道作业时未佩戴安全帽，现场已口头提醒并登记。',
          is_violation: '是', violation_desc: '未佩戴安全帽', violation_people: '李建国', violation_sex: '男', violation_age: '54', violation_job: '道路保洁员',
          checker_name: '张伟', name: '张伟', employee_code: '13800000000',
          photo_count: 2, rectify_photo_count: 1, scene_photo_tokens: ['MOCK-SCENE-1', 'MOCK-SCENE-2'], rectify_photo_tokens: ['MOCK-AFTER-1'],
          todo_status: '待整改', assignee_name: '张伟', assigner_name: '李强', todo_note: '请于 3 日内完成整改并上传整改后照片', source: 'mini',
        },
      }, 80)
    }
    if (url.indexOf('/api/mobile/patrol/records') >= 0) {
      if (m.fail) return bad()
      return ok({ success: true, records: cfg.recs, has_more: true }, 80)
    }
    if (url.indexOf('/api/mobile/summary') >= 0) {
      if (m.fail) return bad()
      return ok({ success: true, month_post: 12, month_dispatch: 3, pending: 2, rectified: 8, dispatch_done: 4, closed: 5 }, 80)
    }
    if (url.indexOf('/api/mobile/inbox') >= 0) {
      if (m.fail) return bad()
      return ok({
        success: true, pending_count: 2, done_count: 5,
        todos: [
          { record_id: 'R20261228-0012', todo_status: '待整改', violation_people: '李建国', violation_desc: '未佩戴安全帽', grid: '津城街道-东关片区', assigned_at: '2026-12-28 09:30:00' },
          { record_id: 'R20261227-0031', todo_status: '待整改', violation_people: '王秀兰', violation_desc: '清扫作业未穿反光背心', grid: '津城街道-北关片区', assigned_at: '2026-12-27 15:00:00' },
          { record_id: 'R20261220-0002', todo_status: '已完成', violation_people: '赵强', violation_desc: '转运站未戴手套', grid: '津城街道-转运站', assigned_at: '2026-12-20 08:30:00' },
        ],
      }, 80)
    }
    if (url.indexOf('/api/mobile/dispatched') >= 0) return ok({ success: true, records: [] }, 80)
    setTimeout(() => { o.success && o.success({ statusCode: 404, data: { success: false, message: 'mock未配置接口' } }) }, 30)
  }
  wx.downloadFile = function (o) {
    const url = String(o.url || '')
    const img = url.indexOf('MOCK-AFTER') >= 0 || url.indexOf('MOCK-SCENE-2') >= 0 ? cfg.imgB : cfg.imgA
    setTimeout(() => { o.success && o.success({ statusCode: 200, tempFilePath: img }) }, 60)
  }
  return true
}

const mockRecs = [
  { record_id: 'R20261228-0012', is_violation: '是', violation_desc: '未佩戴安全帽', checker_name: '张伟', grid: '津城街道-东关片区', problem_type: '劳动防护', inspection_time: '2026-12-28 09:24:00', created_at: '2026-12-28 09:24:00' },
  { record_id: 'R20261227-0031', is_violation: '是', violation_desc: '清扫作业未穿反光背心', checker_name: '张伟', grid: '津城街道-北关片区', problem_type: '劳动防护', inspection_time: '2026-12-27 14:52:00', created_at: '2026-12-27 14:52:00' },
  { record_id: 'R20261226-0008', is_violation: '否', violation_desc: '', checker_name: '张伟', grid: '津城街道-南关片区', problem_type: '作业质量', inspection_time: '2026-12-26 10:05:00', created_at: '2026-12-26 10:05:00' },
  { record_id: 'R20261225-0019', is_violation: '否', violation_desc: '', checker_name: '张伟', grid: '津城街道-西关片区', problem_type: '设施设备', inspection_time: '2026-12-25 16:40:00', created_at: '2026-12-25 16:40:00' },
  { record_id: 'R20261224-0022', is_violation: '是', violation_desc: '转运站作业未按规定佩戴防护手套', checker_name: '张伟', grid: '津城街道-转运站', problem_type: '劳动防护', inspection_time: '2026-12-24 08:16:00', created_at: '2026-12-24 08:16:00' },
]

async function evalMock(sessionKind, fail) {
  const emp = sessionKind === 'manager' ? sessions.manager : sessions.admin
  await miniProgram.evaluate(mockFn, { emp, fail: !!fail, recs: mockRecs, imgA: dataUrlA, imgB: dataUrlB })
}

async function shot(name) {
  const p = path.join(outDir, name + '.png')
  await miniProgram.screenshot({ path: p })
  console.log('SHOT', p, fs.existsSync(p) ? fs.statSync(p).size : 'MISSING')
}

async function run() {
  await connect()
  console.log('connected')
  const scen = process.argv[4] || 'all'
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  // 先注入会话与 mock，再切页（避免首页无会话被重定向到登录页导致导航抖动）
  await evalMock('admin', false)
  console.log('mock injected')
  // ---- 样板 A 首页 ----
  if (scen === 'all' || scen === 'A') {
    await evalMock('admin', false)
    console.log('reLaunch home')
    await miniProgram.reLaunch('/pages/home/home')
    console.log('reLaunched home')
    await sleep(1800)
    await shot(mode + '-A-home')
    // 失败态
    await evalMock('admin', true)
    await miniProgram.reLaunch('/pages/check/check')
    await sleep(300)
    await miniProgram.reLaunch('/pages/home/home')
    await sleep(1800)
    await shot(mode + '-A-home-error')
    await evalMock('admin', false)
  }
  // ---- 样板 B 列表页 ----
  if (scen === 'all' || scen === 'B') {
    await evalMock('admin', false)
    await miniProgram.reLaunch('/pages/records/records')
    await sleep(1800)
    await shot(mode + '-B-records')
    // 失败态
    await evalMock('admin', true)
    await miniProgram.reLaunch('/pages/check/check')
    await sleep(300)
    await miniProgram.reLaunch('/pages/records/records')
    await sleep(1800)
    await shot(mode + '-B-records-error')
    await evalMock('admin', false)
  }
  // ---- 样板 C 详情页 ----
  if (scen === 'all' || scen === 'C') {
    await evalMock('admin', false)
    await miniProgram.reLaunch('/pages/detail/detail?id=R20261228-0012')
    await sleep(2200)
    await shot(mode + '-C-detail')
    // 滚动到底部查看照片区与补拍区
    try {
      await miniProgram.evaluate(() => wx.pageScrollTo({ scrollTop: 700, duration: 0 }))
      await sleep(500)
      await shot(mode + '-C-detail-photos')
      await miniProgram.evaluate(() => wx.pageScrollTo({ scrollTop: 2000, duration: 0 }))
      await sleep(500)
      await shot(mode + '-C-detail-bottom')
    } catch (e) { console.log('SCROLL_SKIP', e && e.message) }
    await evalMock('admin', true)
    await miniProgram.reLaunch('/pages/check/check')
    await sleep(300)
    await miniProgram.reLaunch('/pages/detail/detail?id=R20261228-0012')
    await sleep(1800)
    await shot(mode + '-C-detail-error')
    await evalMock('admin', false)
  }
  // ---- 样板 D 表单页 ----
  if (scen === 'all' || scen === 'D') {
    await evalMock('manager', false)
    await miniProgram.reLaunch('/pages/training/form/form')
    await sleep(1800)
    await shot(mode + '-D-training-form')
    // 交互：点第 1 张卡片“已上传”，展开日期与照片区
    try {
      const page = await miniProgram.currentPage()
      const segs = await page.$$('.seg-item')
      if (segs && segs[0]) { await segs[0].tap(); await sleep(600) }
      await shot(mode + '-D-training-form-filled')
      // 周例会 tab
      const tabs = await page.$$('.tab')
      if (tabs && tabs[1]) { await tabs[1].tap(); await sleep(600) }
      await shot(mode + '-D-training-weekly')
    } catch (e) {
      console.log('INTERACT_SKIPPED', e && e.message)
    }
  }
}

run().then(() => { console.log('DONE mode=' + mode); process.exit(0) }).catch((e) => { console.error('FAILED', e); process.exit(1) })
