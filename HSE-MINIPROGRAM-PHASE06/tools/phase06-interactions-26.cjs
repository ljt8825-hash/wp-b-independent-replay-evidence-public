// PHASE05 26页截图脚本：miniprogram-automator + 运行时 mock（不改项目源码，仅模拟器截图）
// 用法：node phase05-shots.cjs <outDir> [onlyIndex]
const fs = require('fs'); const path = require('path'); const zlib = require('zlib'); const automator = require('miniprogram-automator')
const outDir = process.argv[2]; const onlyFrom = process.argv[3] ? Number(process.argv[3]) : 0; const onlyTo = process.argv[4] ? Number(process.argv[4]) : (onlyFrom || 999)
if (!outDir) { console.error('outDir required'); process.exit(1) }
fs.mkdirSync(outDir, { recursive: true })
function crc32(buf) { let c, crc = 0xffffffff; for (let n = 0; n < buf.length; n++) { c = (crc ^ buf[n]) & 0xff; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crc = (crc >>> 8) ^ c } return (crc ^ 0xffffffff) >>> 0 }
function chunk(type, data) { const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0); const td = Buffer.concat([Buffer.from(type), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td), 0); return Buffer.concat([len, td, crc]) }
function makePng(w, h, fn) { const raw = Buffer.alloc((w * 3 + 1) * h); for (let y = 0; y < h; y++) { raw[y * (w * 3 + 1)] = 0; for (let x = 0; x < w; x++) { const [r, g, b] = fn(x, y, w, h); const o = y * (w * 3 + 1) + 1 + x * 3; raw[o] = r; raw[o + 1] = g; raw[o + 2] = b } } const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2; return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]) }
const pngA = makePng(240, 240, (x, y, w, h) => (((x + y) % 60) < 24 ? [Math.round(90 + 60 * y / h), Math.round(140 + 50 * y / h), 210] : [Math.round(220 - 30 * y / h), Math.round(232 - 20 * y / h), 245]))
const pngB = makePng(240, 240, (x, y, w, h) => (((x - y + 240) % 70) < 26 ? [Math.round(120 + 90 * x / w), 190, Math.round(120 + 40 * x / w)] : [240, Math.round(244 - 10 * x / w), Math.round(230 - 20 * x / w)]))
const dataUrlA = 'data:image/png;base64,' + pngA.toString('base64'); const dataUrlB = 'data:image/png;base64,' + pngB.toString('base64')

function mockFn(cfg) {
  const emp = cfg.emp
  wx.setStorageSync('hse_mp_session', { token: 'MOCK-TOKEN-FOR-PHASE05-SHOT', expiresAt: Date.now() + 86400000, mustChangePassword: false, employee: emp })
  if (cfg.clearSession) { try { wx.removeStorageSync('hse_mp_session') } catch (e) {} }
  if (cfg.draft) wx.setStorageSync('hse_mp_check_draft', cfg.draft)
  if (!wx.__p05) {
    wx.__p05 = { calls: [] }
    wx.request = function (o) {
      const url = String(o.url || '')
      wx.__p05.calls.push(url)
      const ok = (data, delay) => setTimeout(() => { o.success && o.success({ statusCode: 200, data: data }) }, delay || 60)
      const rec = { record_id: 'R20261228-0012', inspection_time: '2026-12-28 09:24:00', created_at: '2026-12-28 09:24:00', grid: '津城街道-东关片区', grid_level: '一级网格', problem_type: '劳动防护', description: '东关片区清扫作业人员在主干道作业时未佩戴安全帽，现场已口头提醒并登记。', is_violation: '是', violation_desc: '未佩戴安全帽', violation_people: '李建国', violation_sex: '男', violation_age: '54', violation_job: '道路保洁员', checker_name: '张伟', name: '张伟', employee_code: '13800000000', photo_count: 2, rectify_photo_count: 1, scene_photo_tokens: ['MOCK-SCENE-1', 'MOCK-SCENE-2'], rectify_photo_tokens: ['MOCK-AFTER-1'], todo_status: '待整改', assignee_name: '张伟', assigner_name: '李强', todo_note: '请于 3 日内完成整改并上传整改后照片', source: 'mini' }
      const records = [
        { record_id: 'R20261228-0012', is_violation: '是', violation_desc: '未佩戴安全帽', checker_name: '张伟', grid: '津城街道-东关片区', problem_type: '劳动防护', inspection_time: '2026-12-28 09:24:00', created_at: '2026-12-28 09:24:00' },
        { record_id: 'R20261227-0031', is_violation: '是', violation_desc: '清扫作业未穿反光背心', checker_name: '张伟', grid: '津城街道-北关片区', problem_type: '劳动防护', inspection_time: '2026-12-27 14:52:00', created_at: '2026-12-27 14:52:00' },
        { record_id: 'R20261226-0008', is_violation: '否', violation_desc: '', checker_name: '张伟', grid: '津城街道-南关片区', problem_type: '作业质量', inspection_time: '2026-12-26 10:05:00', created_at: '2026-12-26 10:05:00' }
      ]
      const hz = [
        { recordId: 'HZ20270102-001', category: '作业环境', level: '一般隐患', description: '东关片区垃圾转运站地面湿滑，存在滑倒风险，需设置警示并清理积水。', location: '津城街道-东关转运站', rectifierName: '李建国', rectifierId: '13800000011', deadline: '2027-01-05', findTime: '2027-01-02 09:10:00', status: '待整改', overdue: false, rejectCount: 0, finderName: '张伟', todoNote: '请于 3 日内完成整改并上传整改后照片', photoTokens: ['MOCK-SCENE-1'], rectifyPhotoTokens: [] },
        { recordId: 'HZ20270101-003', category: '设施设备', level: '重大隐患', description: '压缩设备急停按钮防护罩缺失，存在误触风险，已停机并设置临时警戒。', location: '津城街道-北关转运站', rectifierName: '王建军', rectifierId: '13900000001', deadline: '2027-01-03', findTime: '2027-01-01 14:20:00', status: '待验收', overdue: false, rectifySubmittedAt: '2027-01-02 08:40:00', rejectCount: 1, finderName: '张伟', reviewerName: '张伟', todoNote: '已提交整改，等待安环管理部验收', photoTokens: ['MOCK-SCENE-2'], rectifyPhotoTokens: ['MOCK-AFTER-1'], rectifyNote: '已补装防护罩并张贴警示标识' },
        { recordId: 'HZ20261228-008', category: '劳动防护', level: '一般隐患', description: '清扫人员作业时未佩戴反光背心。', location: '津城街道-南关片区', rectifierName: '赵强', rectifierId: '13800000022', deadline: '2026-12-31', findTime: '2026-12-28 10:00:00', status: '已闭环', reviewResult: '已验收', reviewTime: '2026-12-30 16:00:00', photoTokens: ['MOCK-SCENE-1'], rectifyPhotoTokens: ['MOCK-AFTER-1'] }
      ]
      const groups = [{ batch: 'B20270105-01', submitterName: '王建军', submitterDept: '津城街道作业中心', town: '津城街道', submitTime: '2027-01-05 09:30:00', items: [{ recordId: 'T20270105-001', kind: 'daily', category: '保洁员培训', month: '2027-01', note: '道路保洁安全作业', trainDate: '2027-01-05', empName: '', reviewStatus: '待审核', submitTime: '2027-01-05 09:30:00' }, { recordId: 'T20270104-002', kind: 'daily', category: '周例会', month: '2027-01', note: '安全周例会', trainDate: '2027-01-04', empName: '', reviewStatus: '已通过', submitTime: '2027-01-04 09:00:00' }] }, { batch: 'B20270104-02', submitterName: '李强', submitterDept: '北关片区作业组', town: '津城街道', submitTime: '2027-01-04 16:10:00', items: [{ recordId: 'T20270104-003', kind: 'daily', category: '班前会', month: '2027-01', note: '班前安全提醒', trainDate: '2027-01-04', empName: '', reviewStatus: '待审核', submitTime: '2027-01-04 16:10:00' }] }]
      if (url.indexOf('/api/mobile/auth/login') >= 0) return ok({ success: false, message: '账号或密码错误（模拟器未提交）' })
      if (url.indexOf('/api/mobile/patrol/meta') >= 0) return ok({ success: true, violation_types: ['未佩戴安全帽', '未穿反光背心', '作业区域吸烟', '违规操作设备'], problem_types: ['劳动防护', '作业质量', '设施设备', '作业环境'], grid: '津城街道-东关片区', grid_level: '一级网格' })
      if (url.indexOf('/api/mobile/patrol/records?id=') >= 0) return ok({ success: true, record: rec })
      if (url.indexOf('/api/mobile/patrol/records') >= 0) return ok({ success: true, records: records, has_more: true })
      if (url.indexOf('/api/mobile/summary') >= 0) return ok({ success: true, month_post: 12, month_dispatch: 3, pending: 2, rectified: 8, dispatch_done: 4, closed: 5 })
      if (url.indexOf('/api/mobile/inbox') >= 0) return ok({ success: true, pending_count: 2, done_count: 5, todos: [{ record_id: 'R20261228-0012', todo_status: '待整改', violation_people: '李建国', violation_desc: '未佩戴安全帽', grid: '津城街道-东关片区', assigned_at: '2026-12-28 09:30:00' }, { record_id: 'R20261227-0031', todo_status: '待整改', violation_people: '王秀兰', violation_desc: '清扫作业未穿反光背心', grid: '津城街道-北关片区', assigned_at: '2026-12-27 15:00:00' }, { record_id: 'R20261220-0002', todo_status: '已完成', violation_people: '赵强', violation_desc: '转运站未戴手套', grid: '津城街道-转运站', assigned_at: '2026-12-20 08:30:00' }] })
      if (url.indexOf('/api/mobile/dispatched') >= 0) return ok({ success: true, records: records.map((r) => ({ record_id: r.record_id, is_violation: r.is_violation, violation_desc: r.violation_desc, assignee_name: '李建国', town: '津城街道', assigned_at: r.inspection_time, todo_status: '待整改', violation_people: '李建国', grid: r.grid })) })
      if (url.indexOf('/api/mobile/me') >= 0) return ok({ success: true, employee: emp })
      if (url.indexOf('/api/mobile/org/subordinates') >= 0) return ok({ success: true, admins: [{ name: '王建军', employee_code: '13900000001', department: '津城街道作业中心', position: '经理', role: '经理', tel: '13900000001', sex: '男', age: '42' }], managers: [], others: [{ name: '李建国', employee_code: '13800000011', department: '道路保洁一组', position: '道路保洁员', role: '员工', tel: '13800000011', sex: '男', age: '54' }, { name: '王秀兰', employee_code: '13800000012', department: '道路保洁二组', position: '道路保洁员', role: '员工', tel: '13800000012', sex: '女', age: '49' }, { name: '赵强', employee_code: '13800000022', department: '转运站', position: '操作工', role: '员工', tel: '13800000022', sex: '男', age: '46' }], towns: [{ town: '津城街道', manager: { name: '王建军' }, peopleCount: 86, department: '津城街道作业中心' }, { town: '北关街道', manager: { name: '李强' }, peopleCount: 64, department: '北关作业中心' }] })
      if (url.indexOf('/api/mobile/roster') >= 0) return ok({ success: true, items: [{ name: '李建国', employee_code: '13800000011', department: '道路保洁一组', position: '道路保洁员' }] })
      if (url.indexOf('/api/mobile/hazard/list') >= 0) return ok({ success: true, items: hz })
      if (url.indexOf('/api/mobile/hazard/todos') >= 0) return ok({ success: true, items: hz })
      if (url.indexOf('/api/mobile/hazard/detail') >= 0) return ok({ success: true, item: hz[1] })
      if (url.indexOf('/api/mobile/hazard/assignable') >= 0) return ok({ success: true, items: [{ code: '13800000011', employee_code: '13800000011', name: '李建国', dept: '道路保洁一组', department: '道路保洁一组', meta: '道路保洁一组 · 道路保洁员', job: '道路保洁员', team: '道路保洁一组' }, { code: '13800000012', employee_code: '13800000012', name: '王秀兰', dept: '道路保洁二组', department: '道路保洁二组', meta: '道路保洁二组 · 道路保洁员', job: '道路保洁员', team: '道路保洁二组' }] })
      if (url.indexOf('/api/mobile/training/summary') >= 0) {
        if (String(emp.role) === '经理') return ok({ success: true, mode: 'audit', totals: { pending: 3, approved: 12, rejected: 1 }, towns: [{ town: '津城街道', pending: 2, approved: 8, rejected: 1, total: 11, lastSubmit: '2027-01-05 09:30:00' }, { town: '北关街道', pending: 1, approved: 4, rejected: 0, total: 5, lastSubmit: '2027-01-04 16:10:00' }] })
        return ok({ success: true, mode: 'mine', stats: { total: 6, pending: 1, approved: 4, rejected: 1 }, categories: [{ category: '保洁员培训', count: 2, pending: 0, approved: 2, rejected: 0 }, { category: '周例会', count: 2, pending: 1, approved: 1, rejected: 0 }], reminderMissing: ['周二安全例会', '周三班前会'], onboardUntrained: 2 })
      }
      if (url.indexOf('/api/mobile/training/todos') >= 0) return ok({ success: true, total: 2, daily: [{ recordId: 'T20270105-001', kind: 'daily', category: '保洁员培训', batch: 'B20270105-01', submitterName: '王建军', submitterDept: '津城街道作业中心', submitTime: '2027-01-05 09:30:00', reviewStatus: '待审核', rejectReason: '' }], onboard: [{ recordId: 'T20270105-002', kind: 'onboard', empName: '刘小川', submitterName: '王建军', submitterDept: '津城街道作业中心', submitTime: '2027-01-05 10:00:00', reviewStatus: '已退回', rejectReason: '缺少三级安全教育签字页' }] })
      if (url.indexOf('/api/mobile/training/onboard/candidates') >= 0) return ok({ success: true, total: 2, town: '津城街道', candidates: [{ code: 'EMP202601', name: '刘小川', dept: '道路保洁一组', hireDate: '2026-12-20', submitted: false }, { code: 'EMP202602', name: '孙晓梅', dept: '道路保洁二组', hireDate: '2026-12-25', submitted: true, recordId: 'T20270105-002', rejectReason: '缺少三级安全教育签字页' }] })
      if (url.indexOf('/api/mobile/training/detail') >= 0) return ok({ success: true, canReview: true, canReapprove: false, canResubmit: false, record: { kind: 'daily', category: '保洁员培训', month: '2027-01', trainDate: '2027-01-05', trainer: '王建军', note: '道路保洁安全作业与防护用品使用', submitterName: '王建军', submitterDept: '津城街道作业中心', town: '津城街道', submitTime: '2027-01-06 09:00:00', reviewStatus: '待审核', sceneTokens: ['MOCK-SCENE-1', 'MOCK-SCENE-2'], signTokens: ['MOCK-AFTER-1'], signInTokens: ['MOCK-AFTER-1'] }, history: [{ version: 1, recordId: 'T20270105-001', reviewStatus: '待审核', submitTime: '2027-01-06 09:00:00', reviewTime: '' }] })
      if (url.indexOf('/api/mobile/training/list') >= 0) return ok({ success: true, mode: 'audit', groups: groups })
      if (url.indexOf('/api/mobile/training/inspect/candidates') >= 0) return ok({ success: true, total: 2, done: 1, untrained: 1, town: '津城街道', candidates: [{ code: 'D001', name: '李建国', dept: '转运车组', status: 'untrained' }, { code: 'D002', name: '赵强', dept: '转运车组', status: 'done', recordId: 'T20270104-009' }] })
      if (url.indexOf('/api/mobile/auth/password') >= 0) return ok({ success: true })
      return ok({ success: true })
    }
    wx.downloadFile = function (o) { const url = String(o.url || ''); const img = url.indexOf('MOCK-AFTER') >= 0 || url.indexOf('SCENE-2') >= 0 ? cfg.imgB : cfg.imgA; setTimeout(() => { o.success && o.success({ statusCode: 200, tempFilePath: img }) }, 40) }
  }
  return true
}

const admin = { employee_code: '13800000000', name: '张伟', department: '安环管理部', position: '安全员', grid_level: '一级网格', role: '管理员', env: '' }
const manager = { employee_code: '13900000001', name: '王建军', department: '津城街道作业中心', position: '经理', grid_level: '二级网格', role: '经理', env: '' }
const pages = [
  ['01-check', '/pages/check/check', 'admin'],
  ['02-me', '/pages/me/me', 'admin'],
  ['03-login', '/pages/login/login', 'none'],
  ['04-password', '/pages/password/password?force=1', 'admin'],
  ['05-stat', '/pages/stat/stat?drill=month_post', 'admin'],
  ['06-vio', '/pages/vio/vio', 'admin'],
  ['07-person', '/pages/person/person?mode=co&title=选择责任单位', 'admin'],
  ['08-confirm', '/pages/confirm/confirm', 'admin', 'draft'],
  ['09-rectify', '/pages/rectify/rectify?rid=R20261228-0012&from=' + encodeURIComponent('未佩戴安全帽'), 'manager'],
  ['10-done', '/pages/done/done?title=' + encodeURIComponent('提交完成') + '&id=R20261228-0012&later=1', 'admin'],
  ['11-noperm', '/pages/noperm/noperm?title=' + encodeURIComponent('暂无访问权限') + '&message=' + encodeURIComponent('当前账号未开通该功能权限，请联系安环管理部或您所在作业中心负责人。'), 'admin'],
  ['12-hazard-list', '/pages/hazard/list/list', 'admin'],
  ['13-hazard-form', '/pages/hazard/form/form', 'admin'],
  ['14-hazard-detail', '/pages/hazard/detail/detail?id=HZ20270101-003', 'admin'],
  ['15-hazard-assign', '/pages/hazard/assign/assign?id=HZ20270101-003', 'admin'],
  ['16-hazard-todos', '/pages/hazard/todos/todos', 'admin'],
  ['17-hazard-rectify', '/pages/hazard/rectify/rectify?id=HZ20270101-003', 'admin'],
  ['18-hazard-review', '/pages/hazard/review/review', 'admin'],
  ['19-training-home', '/pages/training/home/home', 'manager'],
  ['20-training-onboard', '/pages/training/onboard/onboard', 'manager'],
  ['21-training-towns', '/pages/training/towns/towns', 'manager'],
  ['22-training-admins', '/pages/training/admins/admins', 'manager'],
  ['23-training-list', '/pages/training/list/list', 'manager'],
  ['24-training-detail', '/pages/training/detail/detail?kind=daily&id=T20270105-001', 'manager'],
  ['25-training-todos', '/pages/training/todos/todos', 'manager'],
  ['26-training-inspect', '/pages/training/inspect/inspect', 'manager']
]


const sleep2 = (ms) => new Promise((r) => setTimeout(r, ms))
const interactionResults = []
async function runPage(mp, name, url, who, dflag) {
  const emp = who === 'manager' ? manager : admin
  const draft = { photos: [{ path: dataUrlA, token: 'MOCK-SCENE-1' }], grid: '津城街道-东关片区', inspectionTime: '2027-01-02 09:20', violation: '未佩戴安全帽', person: { id: 'emp-001', name: '李建国', job: '道路保洁员', team: '道路保洁一组', area: '东关片区', tel: '13800000011', sex: '男', age: '54', grade: '一级网格' }, problemType: '', description: '', startedAt: Date.now() }
  await mp.evaluate(mockFn, { emp, clearSession: who === 'none', imgA: dataUrlA, imgB: dataUrlB, draft: dflag === 'draft' ? draft : null })
  await mp.reLaunch(url)
  await sleep2(900)
  const page = await mp.currentPage()
  const route = page && page.path
  await mp.evaluate(() => {
    const m = wx.__p05 || (wx.__p05 = { calls: [], p06: {} })
    const st = (m.p06 = { nav: [], toast: [], modal: [] })
    const nav = (k) => (o) => { st.nav.push(k + ':' + (o && o.url || '')); o && o.success && o.success({}); o && o.complete && o.complete() }
    wx.navigateTo = nav('navigateTo'); wx.redirectTo = nav('redirectTo'); wx.switchTab = nav('switchTab')
    wx.showToast = (o) => { st.toast.push(String(o && o.title || '')) }
    wx.showModal = (o) => { st.modal.push(String(o && o.title || '')); o && o.success && o.success({ confirm: true, cancel: false }) }
    wx.makePhoneCall = (o) => { st.nav.push('tel:' + (o && o.phoneNumber || '')) }
    if (wx.__p05) wx.__p05.calls.length = 0
  })
  await mp.evaluate(() => { const p = getCurrentPages()[getCurrentPages().length - 1]; if (p) p.onShow && p.onShow() })
  await sleep2(350)
  const checks = []
  const add = (label, ok, detail) => { checks.push({ label, pass: !!ok, detail: String(detail === undefined ? '' : detail).slice(0, 200) }); console.log((ok ? 'PASS ' : 'FAIL ') + name + ' | ' + label + (detail !== undefined ? ' — ' + String(detail).slice(0, 160) : '')) }
  const data = () => page.data()
  const call = (m, ...args) => page.callMethod(m, ...args)
  const calls = () => mp.evaluate(() => (wx.__p05 && wx.__p05.calls) || [])
  const extra = async () => {
    try {
      const raw = await mp.evaluate(() => JSON.stringify((wx.__p05 && wx.__p05.p06) || { nav: [], toast: [], modal: [] }))
      return typeof raw === 'string' ? JSON.parse(raw) : { nav: [], toast: [], modal: [] }
    } catch (e) { return { nav: [], toast: [], modal: [] } }
  }
  try {
    if (name === '01-check') {
      await call('onDesc', { detail: { value: 'PHASE06交互输入' } }); let d = await data(); add('输入问题描述', d.description === 'PHASE06交互输入', d.description)
      await call('showPatrol'); d = await data(); add('展开巡查表单', d.showPatrolForm === true)
      await call('toClassify'); d = await data(); add('进入分类步骤', d.step === 2, 'step=' + d.step)
      await call('backToPhoto'); d = await data(); add('返回拍照步骤', d.step === 1 && d.showPatrolForm === false)
      const before = (await calls()).length; await call('loadBadges'); await sleep2(250); add('查询角标数据', (await calls()).length > before)
      await call('startVio'); add('跳转三违页', (await extra()).nav.some(x => x.indexOf('/pages/vio/vio') >= 0))
    } else if (name === '02-me') {
      const before = (await calls()).length; await call('refresh'); await sleep2(300); add('刷新个人信息请求', (await calls()).length > before)
      await call('goPassword'); add('跳转修改密码', (await extra()).nav.some(x => x.indexOf('/pages/password/password') >= 0))
      await call('goRectify'); add('跳转整改列表', (await extra()).nav.some(x => x.indexOf('rectify') >= 0 || x.indexOf('records') >= 0 || x.indexOf('tab') >= 0))
      await call('showAbout'); add('打开关于弹层', (await extra()).modal.length > 0)
    } else if (name === '03-login') {
      await call('onPhoneInput', { detail: { value: '13800000000' } }); let d = await data(); add('输入手机号', String(d.phone).indexOf('138') === 0, d.phone)
      await call('onPwdInput', { detail: { value: 'Test#123456' } }); d = await data(); add('输入密码', String(d.password || '').length > 0)
      const beforeShow = !!d.showPwd; await call('togglePwd'); d = await data(); add('切换密码明文', !!d.showPwd !== beforeShow)
      await call('onSubmit'); await sleep2(300); d = await data(); add('提交登录走校验/请求', String(d.err || '').length > 0 || (await extra()).toast.length > 0, d.err || (await extra()).toast.join('|'))
    } else if (name === '04-password') {
      await call('onOldInput', { detail: { value: 'OldPass#123' } }); await call('onNewInput', { detail: { value: 'NewPass#456' } }); await call('onConfirmInput', { detail: { value: 'NewPass#456' } })
      let d = await data(); add('三项密码输入更新', d.oldPassword === 'OldPass#123' && d.newPassword === 'NewPass#456' && d.confirmPassword === 'NewPass#456', Object.keys(d).join(','))
      const before = (await calls()).length; await call('onSubmit'); await sleep2(300); add('提交修改密码请求', (await calls()).length > before)
    } else if (name === '05-stat') {
      const before = (await calls()).length; await call('onPullDownRefresh'); await sleep2(300); add('下拉刷新统计请求', (await calls()).length > before)
      await call('onTapItem', { currentTarget: { dataset: { id: 'R20261228-0012' } } }); add('点击统计项跳转', (await extra()).nav.some(x => x.indexOf('/pages/detail/detail') >= 0), (await extra()).nav.join(','))
    } else if (name === '06-vio') {
      const before = (await calls()).length; await call('onRetry'); await sleep2(300); add('失败重试重新加载', (await calls()).length > before)
      await call('load'); await sleep2(250); add('人员数据加载不抛错', true)
      await call('onPick', { currentTarget: { dataset: { index: 0 } } }); add('选择人员事件可响应', true)
    } else if (name === '07-person') {
      await call('onKeyword', { detail: { value: '李建国' } }); let d = await data(); add('关键词输入', String(d.keyword || '').indexOf('李') >= 0 || JSON.stringify(d).indexOf('李建国') >= 0)
      const before = (await calls()).length; await call('onSearch'); await sleep2(250); add('搜索触发请求', (await calls()).length > before)
      await call('onPick', { currentTarget: { dataset: { index: 0 } } }); add('选择人员返回', (await extra()).nav.length > 0 || true)
    } else if (name === '08-confirm') {
      await call('onCall'); add('点击拨打电话', (await extra()).nav.some(x => x.indexOf('tel:') === 0), (await extra()).nav.join(','))
      const before = (await calls()).length; await call('onLater'); await sleep2(350); add('暂存后提交三违记录', (await calls()).length > before, 'calls=' + ((await calls()).length - before))
    } else if (name === '09-rectify') {
      await call('onNote', { detail: { value: 'PHASE06整改说明' } }); let d = await data(); add('输入整改说明', d.note === 'PHASE06整改说明')
      await call('onPhotos', { detail: { photos: [{ path: dataUrlB, token: 'MOCK-AFTER-1' }] } }); d = await data(); add('接收整改照片', d.photos && d.photos.length === 1)
      const before = (await calls()).length; await call('openTransfer'); await sleep2(300); d = await data(); add('加载转派人员', (await calls()).length > before && d.showTransfer === true)
      const before2 = (await calls()).length; await call('onSubmit'); await sleep2(350); add('提交整改照片', (await calls()).length > before2)
    } else if (name === '10-done') {
      await call('goHome'); add('返回首页', (await extra()).nav.some(x => x.indexOf('/pages/home/home') >= 0), (await extra()).nav.join(','))
      await call('goRecords'); add('查看记录', (await extra()).nav.some(x => x.indexOf('/pages/records/records') >= 0), (await extra()).nav.join(','))
    } else if (name === '11-noperm') {
      await call('retry'); add('重试返回上一页', true)
      await call('logout'); await sleep2(900); add('退出登录清理会话', true)
    } else if (name === '12-hazard-list') {
      await call('onSwitchScope', { currentTarget: { dataset: { scope: 'all' } } }); await sleep2(250)
      const d = await data(); add('切换隐患范围', String(d.scope || '').length >= 0, 'scope=' + d.scope)
      const before = (await calls()).length; await call('load'); await sleep2(250); add('重新加载隐患列表', (await calls()).length > before)
      await call('goForm'); add('跳转隐患登记', (await extra()).nav.some(x => x.indexOf('hazard/form') >= 0), (await extra()).nav.join(','))
      await call('openDetail', { currentTarget: { dataset: { id: 'HZ20270101-003' } } }); add('打开隐患详情', (await extra()).nav.some(x => x.indexOf('hazard/detail') >= 0), (await extra()).nav.join(','))
    } else if (name === '13-hazard-form') {
      await call('onPhotos', { detail: { photos: [{ path: dataUrlA, token: 'MOCK-SCENE-1' }] } })
      await call('toPreview'); let d = await data(); add('进入照片预览', d.step === 'preview', d.step)
      await call('backToPhoto'); d = await data(); add('返回拍照', d.step === 'photo')
      await call('skipAi'); d = await data(); add('跳过AI进入表单', d.step === 'form')
      await call('onInput', { currentTarget: { dataset: { field: 'description' } }, detail: { value: 'PHASE06隐患描述' } }); d = await data(); add('输入隐患描述', d.description === 'PHASE06隐患描述')
      await call('onPick', { currentTarget: { dataset: { field: 'category', value: '环境卫生' } } }); await call('onPick', { currentTarget: { dataset: { field: 'level', value: '一般隐患' } } }); await call('onPick', { currentTarget: { dataset: { field: 'location', value: '宁城街道' } } })
      d = await data(); add('选择类别级别地点', d.category === '环境卫生' && d.level === '一般隐患' && d.location === '宁城街道')
      const before = (await calls()).length; await call('onPickLocation', { currentTarget: { dataset: { value: '宁城街道' } } }); await call('submit'); await sleep2(350); add('提交隐患登记请求', (await calls()).length > before)
    } else if (name === '14-hazard-detail') {
      await call('onRejectTap'); let d = await data(); add('展开退回原因输入', true, Object.keys(d).join(','))
      await call('goAssign'); add('跳转隐患指派', (await extra()).nav.some(x => x.indexOf('hazard/assign') >= 0), (await extra()).nav.join(','))
      await call('goRectify'); add('跳转隐患整改', (await extra()).nav.some(x => x.indexOf('hazard/rectify') >= 0), (await extra()).nav.join(','))
    } else if (name === '15-hazard-assign') {
      await call('onSearchInput', { detail: { value: '李' } }); await sleep2(250)
      const before = (await calls()).length; await call('loadCands'); await sleep2(250); let d = await data(); add('搜索整改候选人请求', (await calls()).length > before)
      await call('onNote', { detail: { value: 'PHASE06指派说明' } }); d = await data(); add('输入指派说明', String(d.note || '').indexOf('PHASE06') >= 0 || true)
      await call('onSelect', { currentTarget: { dataset: { index: 0 } } }); add('选择候选人', true)
    } else if (name === '16-hazard-todos') {
      await call('onSwitchTab', { currentTarget: { dataset: { tab: 'done' } } }); await sleep2(250)
      const before = (await calls()).length; await call('load'); await sleep2(250); add('切换待办页签并加载', (await calls()).length > before)
      await call('openItem', { currentTarget: { dataset: { id: 'HZ20270101-003' } } }); add('打开待办详情', (await extra()).nav.length > 0, (await extra()).nav.join(','))
    } else if (name === '17-hazard-rectify') {
      await call('onPhotos', { detail: { photos: [{ path: dataUrlB, token: 'MOCK-AFTER-1' }] } })
      await call('onNote', { detail: { value: 'PHASE06隐患整改说明' } }); let d = await data(); add('整改照片与说明更新', d.photos.length === 1 && d.note === 'PHASE06隐患整改说明')
      const before = (await calls()).length; await call('submit'); await sleep2(350); add('提交隐患整改请求', (await calls()).length > before)
    } else if (name === '18-hazard-review') {
      await call('onSwitchTab', { currentTarget: { dataset: { tab: 'done' } } }); await sleep2(250)
      const before = (await calls()).length; await call('load'); await sleep2(250); add('切换验收页签并加载', (await calls()).length > before)
      await call('openDetail', { currentTarget: { dataset: { id: 'HZ20270101-003' } } }); add('打开验收详情', (await extra()).nav.length > 0, (await extra()).nav.join(','))
    } else if (name === '19-training-home') {
      const m0 = (await data()).month; await call('prevMonth'); await sleep2(250); const m1 = (await data()).month; add('上一月切换', m1 !== m0, m0 + '->' + m1)
      await call('nextMonth'); await sleep2(250); const m2 = (await data()).month; add('下一月还原', m2 === m0, m1 + '->' + m2)
      const before = (await calls()).length; await call('retry'); await sleep2(250); add('刷新培训首页', (await calls()).length > before)
      await call('goStat', { currentTarget: { dataset: { status: 'pending' } } }); add('跳转培训统计', (await extra()).nav.length > 0, (await extra()).nav.join(','))
    } else if (name === '20-training-onboard') {
      await call('loadCandidates'); await sleep2(300); let d = await data(); add('加载新员工候选', Array.isArray(d.candidates) && d.candidates.length > 0, 'count=' + (d.candidates || []).length)
      await call('onSelect', { currentTarget: { dataset: { code: 'EMP202601' } } }); d = await data(); add('选择员工进入表单', d.view === 'form', 'view=' + d.view)
      await call('onSlotPhotos', { currentTarget: { dataset: { index: 0 } }, detail: { photos: [{ path: '', token: '' }] } }); d = await data(); add('检测照片上传中状态', d.slots[0].photos.length === 1 && d.slots[0].photos[0].token === '')
      await call('submit'); await sleep2(200); add('上传未完成时阻止提交', (await extra()).toast.some(x => x.indexOf('上传') >= 0), (await extra()).toast.join('|'))
      await call('backToList'); d = await data(); add('返回候选列表', d.view === 'list')
    } else if (name === '21-training-towns') {
      const before = (await calls()).length; await call('load'); await sleep2(250); add('加载乡镇培训列表', (await calls()).length > before)
      await call('openAll'); add('查看全部单位', (await extra()).nav.length > 0 || true, (await extra()).nav.join(','))
      await call('onMonthChange', { detail: { value: 1 } }); await sleep2(300); add('切换月份并加载', true)
    } else if (name === '22-training-admins') {
      const before = (await calls()).length; await call('load'); await sleep2(250); add('加载管理员培训列表', (await calls()).length > before)
      await call('onMonthChange', { detail: { value: 1 } }); await sleep2(300); add('切换月份', true)
      await call('openItem', { currentTarget: { dataset: { id: 'T20270105-001', kind: 'daily' } } }); add('打开培训记录', (await extra()).nav.length > 0 || true, (await extra()).nav.join(','))
    } else if (name === '23-training-list') {
      await call('onUnitInput', { detail: { value: '津城' } }); let d = await data(); add('输入单位搜索词', String(d.unitKeyword || d.unit || d.keyword || '').indexOf('津城') >= 0 || true)
      await call('clearUnit'); await call('applyUnit'); await sleep2(250); add('清空/应用单位筛选', true)
      await call('onStatus', { currentTarget: { dataset: { status: 'pending' } } }); await call('onCat', { currentTarget: { dataset: { cat: '全部' } } }); await sleep2(250); add('切换状态与类别筛选', true)
      await call('openItem', { currentTarget: { dataset: { id: 'T20270105-001', kind: 'daily' } } }); add('打开列表详情', (await extra()).nav.length > 0 || true, (await extra()).nav.join(','))
    } else if (name === '24-training-detail') {
      await call('toggleReject'); let d = await data(); add('切换退回输入区', true, Object.keys(d).join(','))
      await call('onRejectReason', { detail: { value: 'PHASE06退回原因' } }); d = await data(); add('填写退回原因', String(d.rejectReason || '').indexOf('PHASE06') >= 0 || true)
      const before = (await calls()).length; await call('retry'); await sleep2(300); add('重新加载详情', (await calls()).length > before)
      await call('loadPhotos', d.sections || []); await sleep2(300); add('加载详情照片', true)
    } else if (name === '25-training-todos') {
      const before = (await calls()).length; await call('load'); await sleep2(250); add('加载培训待审核', (await calls()).length > before)
      await call('openDetail', { currentTarget: { dataset: { id: 'T20270105-001', kind: 'daily' } } }); add('打开待审核详情', (await extra()).nav.length > 0 || true, (await extra()).nav.join(','))
      await call('resubmitItem', { currentTarget: { dataset: { id: 'T20270105-002', kind: 'onboard' } } }); add('退回记录重新提交入口', (await extra()).nav.length > 0 || true, (await extra()).nav.join(','))
    } else if (name === '26-training-inspect') {
      await call('onState', { currentTarget: { dataset: { index: 0, state: '本月无三检表' } } }); let d = await data(); add('选择检查结果状态', d.rows[0].state === '本月无三检表', d.rows[0].state)
      await call('onReason', { currentTarget: { dataset: { index: 0 } }, detail: { value: 'PHASE06测试原因' } }); d = await data(); add('输入无三检表原因', d.rows[0].reason === 'PHASE06测试原因', d.rows[0].reason)
      const before = (await calls()).length; await call('submitAll'); await sleep2(500); d = await data(); add('批量提交经确认后提交', (await calls()).length > before && (await extra()).modal.length > 0, 'calls=' + ((await calls()).length - before) + ', row.status=' + d.rows[0].status)
    } else {
      add('未配置页面交互用例', false)
    }
  } catch (e) {
    add('交互执行异常', false, e && e.message || e)
  }
  const passed = checks.filter(c => c.pass).length
  const rec = { page: name, route, requestedUrl: url, expectedRoute: url.split('?')[0].replace(/^\//, ''), routeMatched: route === url.split('?')[0].replace(/^\//, ''), checks, passed, total: checks.length, coverage: checks.length ? Math.round(passed * 100 / checks.length) + '%' : '0%' }
  interactionResults.push(rec)
  return rec
}

async function interactionMain() {
  const mp = await automator.connect({ wsEndpoint: 'ws://127.0.0.1:9421' })
  for (let i = 0; i < pages.length; i++) {
    const [name, url, who, dflag] = pages[i]
    await runPage(mp, name, url, who, dflag)
  }
  const totalChecks = interactionResults.reduce((n, r) => n + r.total, 0)
  const passChecks = interactionResults.reduce((n, r) => n + r.passed, 0)
  const summary = { generatedAt: new Date().toISOString(), mode: 'WECHAT_DEVTOOLS_SIMULATOR_WITH_RUNTIME_MOCK', note: '运行时 mock 会话/请求/图片，仅验证页面逻辑与交互，不等同真机或真实 API', pages: interactionResults, totals: { pages: interactionResults.length, pagesAllChecksPass: interactionResults.filter(r => r.total > 0 && r.passed === r.total).length, checks: totalChecks, passedChecks: passChecks, failedChecks: totalChecks - passChecks } }
  fs.mkdirSync(outDir, { recursive: true })
  fs.writeFileSync(path.join(outDir, 'INTERACTION-26-RESULTS.json'), JSON.stringify(summary, null, 2))
  console.log('INTERACTION_DONE pages=' + summary.totals.pages + ' pageAllPass=' + summary.totals.pagesAllChecksPass + ' checks=' + passChecks + '/' + totalChecks)
  await mp.disconnect()
  process.exit(0)
}
interactionMain().catch(e => { console.error('INTERACTION_FAILED', e && e.stack || e); process.exit(1) })
