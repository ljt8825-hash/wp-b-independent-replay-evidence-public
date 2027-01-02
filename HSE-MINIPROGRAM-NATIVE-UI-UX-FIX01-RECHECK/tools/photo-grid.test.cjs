// photo-grid 组件逻辑测试（FIX01）
// 做法：用 TypeScript 转译真实的 photo-grid.ts 为 CommonJS，在 Node vm 中注入最小
// Component()/wx 运行时，mock utils/request 的 uploadPhoto，逐项验证成功/失败/删除/重试/重复路径/并发边界。
// 不修改任何项目源码。
// 用法：node photo-grid.test.cjs <photo-grid.ts 路径> <输出的 JSON 结果路径>
const fs = require('fs')
const path = require('path')
const vm = require('vm')
const ts = require('typescript')

const srcPath = process.argv[2]
const outJson = process.argv[3]
if (!srcPath) { console.error('srcPath required'); process.exit(2) }
const source = fs.readFileSync(srcPath, 'utf8')
const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2019 } }).outputText

// ---------- 最小运行时 ----------
function loadDef() {
  let def = null
  const wx = {}
  const sandbox = {
    Component: (d) => { def = d },
    wx,
    console,
    Date,
    Promise,
    setTimeout,
    clearTimeout,
    Math,
    JSON,
    Object,
    Array,
    String,
    Number,
    Boolean,
    Error,
    encodeURIComponent,
    module: { exports: {} },
    exports: {},
    require: (p) => ({ uploadPhoto: (filePath) => sandbox.__uploadImpl(filePath) }),
  }
  vm.createContext(sandbox)
  vm.runInContext(js, sandbox, { filename: 'photo-grid.ts' })
  return { def, wx, sandbox }
}

function deferred() {
  let resolve, reject
  const p = new Promise((res, rej) => { resolve = res; reject = rej })
  return { p, resolve, reject }
}
const tick = () => new Promise((r) => setImmediate(r))
const tap = (dataset) => ({ currentTarget: { dataset } })

function makeInstance(def, props, wx) {
  const inst = {
    properties: Object.assign({ photos: [], max: 3, tips: '', disabled: false }, props || {}),
    data: JSON.parse(JSON.stringify(def.data)),
    events: [],
    progressLog: [],
    toasts: [],
    triggerEvent(name, detail) {
      const copy = JSON.parse(JSON.stringify(detail || {}))
      this.events.push({ name, detail: copy })
      // 模拟父页面收到 change 后回写 photos 属性
      if (name === 'change' && this.autoSync !== false) {
        this.properties = Object.assign({}, this.properties, { photos: copy.photos })
      }
    },
    setData(patch) {
      Object.keys(patch).forEach((k) => {
        if (k === 'progress') this.progressLog.push(patch[k])
        this.data[k] = patch[k]
      })
    },
  }
  Object.keys(def.methods).forEach((k) => { inst[k] = def.methods[k].bind(inst) })
  return inst
}

function setupWx(wx) {
  const log = { actionSheet: 0, chooseMedia: [], loading: 0, hideLoading: 0, toast: [], preview: 0 }
  let lastActionSheet = null
  let lastChoose = null
  wx.showActionSheet = (o) => { log.actionSheet += 1; lastActionSheet = o }
  wx.chooseMedia = (o) => { log.chooseMedia.push(o); lastChoose = o }
  wx.showLoading = () => { log.loading += 1 }
  wx.hideLoading = () => { log.hideLoading += 1 }
  wx.showToast = (o) => { log.toast.push(o.title) }
  wx.previewImage = () => { log.preview += 1 }
  return {
    log,
    answerActionSheet(tapIndex) { if (lastActionSheet) lastActionSheet.success({ tapIndex }) },
    answerChoose(paths) { if (lastChoose) lastChoose.success({ tempFiles: paths.map((p) => ({ tempFilePath: p })) }) },
  }
}

// ---------- 断言与用例 ----------
const results = []
let current = null
function assert(cond, msg) {
  if (cond) { current.asserts.push(msg); return }
  current.asserts.push('FAIL: ' + msg)
  current.failures.push(msg)
}
async function test(id, title, fn) {
  const { def, wx, sandbox } = loadDef()
  const ctl = setupWx(wx)
  current = { id, title, asserts: [], failures: [], detail: '' }
  try {
    await fn({ def, wx, sandbox, ctl, inst: (props) => makeInstance(def, props, wx) })
  } catch (e) {
    current.failures.push('EXCEPTION: ' + (e && e.stack || e))
  }
  current.pass = current.failures.length === 0
  results.push(current)
  console.log((current.pass ? 'PASS ' : 'FAIL ') + id + ' ' + title + '  (' + current.asserts.filter((a) => a.indexOf('FAIL') !== 0).length + ' checks)')
  if (!current.pass) console.log('   ' + current.failures.join('\n   '))
}

async function main() {
  // ---------- S01 全部成功 ----------
  await test('S01', 'max=3 全部成功：3 张依次上传，change 一次性回传 3 张', async ({ sandbox, ctl, inst }) => {
    sandbox.__uploadImpl = (p) => Promise.resolve('TK-' + p.slice(1))
    const c = inst({ photos: [], max: 3 })
    const p = c.uploadAll(['/a.png', '/b.png', '/c.png'])
    assert(c.data.uploading === true, '开始即进入上传中状态')
    assert(c.data.pending.length === 3 && c.data.pending.every((x) => x.status === 'uploading'), '3 张均为 uploading')
    assert(c.data.progress === '上传中 0/3', '初始进度 上传中 0/3')
    await p
    assert(c.data.uploading === false && c.data.pending.length === 0 && c.data.progress === '', '结束后清空 pending/progress')
    assert(c.events.length === 1 && c.events[0].name === 'change', 'change 仅触发一次')
    assert(JSON.stringify(c.events[0].detail) === JSON.stringify({ photos: [
      { path: '/a.png', token: 'TK-a.png' }, { path: '/b.png', token: 'TK-b.png' }, { path: '/c.png', token: 'TK-c.png' }] }), 'change 结构 {photos:[{path,token}]} 与基线一致')
    assert(JSON.stringify(c.progressLog) === JSON.stringify(['上传中 0/3', '上传中 1/3', '上传中 2/3', '上传中 3/3', '']), '进度序列 0/3→3/3')
    assert(ctl.log.loading === 1 && ctl.log.hideLoading === 1, 'showLoading/hideLoading 配对')
    assert(ctl.log.toast.length === 0, '无失败不弹 toast')
  })

  // ---------- S02 全部失败 ----------
  await test('S02', 'max=3 全部失败：进度按已处理张数走到 3/3，不触发 change，保留 3 个失败项', async ({ sandbox, ctl, inst }) => {
    let calls = 0
    sandbox.__uploadImpl = () => { calls += 1; return Promise.reject(new Error('照片上传失败')) }
    const c = inst({ photos: [], max: 3 })
    await c.uploadAll(['/a.png', '/b.png', '/c.png'])
    assert(calls === 3, 'uploadPhoto 调用 3 次')
    assert(c.data.uploading === false, '上传结束')
    assert(c.data.pending.length === 3 && c.data.pending.every((x) => x.status === 'failed'), '3 个失败项全部保留')
    assert(new Set(c.data.pending.map((x) => x.id)).size === 3, '3 个失败项 id 互不相同')
    assert(c.events.length === 0, '全部失败不触发 change（父页面数据不变）')
    assert(JSON.stringify(c.progressLog) === JSON.stringify(['上传中 0/3', '上传中 1/3', '上传中 2/3', '上传中 3/3', '']), '失败也计入已处理：0/3→3/3（修复前停留在 0/3）')
    assert(ctl.log.toast.length === 1 && ctl.log.toast[0].indexOf('上传失败') >= 0, '批末一次 toast 提示')
    assert(ctl.log.loading === 1 && ctl.log.hideLoading === 1, 'loading 配对')
  })

  // ---------- S03 部分成功 ----------
  await test('S03', 'max=3 部分成功：第 2 张失败，change 只含成功 2 张，失败项保留可重试/删除', async ({ sandbox, inst }) => {
    sandbox.__uploadImpl = (p) => (p === '/b.png' ? Promise.reject(new Error('x')) : Promise.resolve('TK-' + p.slice(1)))
    const c = inst({ photos: [], max: 3 })
    await c.uploadAll(['/a.png', '/b.png', '/c.png'])
    assert(c.events.length === 1, 'change 一次')
    assert(JSON.stringify(c.events[0].detail.photos.map((x) => x.path)) === JSON.stringify(['/a.png', '/c.png']), '仅成功项回传')
    assert(c.data.pending.length === 1 && c.data.pending[0].path === '/b.png' && c.data.pending[0].status === 'failed', '失败项为 /b.png')
    assert(c.properties.photos.length === 2 && c.data.pending.length === 1, '已上传 2 + 失败待处理 1 = 3 个名额，无超限')
  })

  // ---------- S04 max=1 失败占用名额 → 删除释放 ----------
  await test('S04', 'max=1：失败项占满名额时不能新增；删除失败项后释放名额可重新添加', async ({ sandbox, ctl, inst }) => {
    sandbox.__uploadImpl = (p) => Promise.reject(new Error('x'))
    const c = inst({ photos: [], max: 1 })
    await c.uploadAll(['/only.png'])
    assert(c.data.pending.length === 1 && c.data.pending[0].status === 'failed', '失败项占 1 个名额')
    assert(c.remainCount() === 0, 'remainCount=0')
    c.onAdd()
    assert(ctl.log.actionSheet === 0, '名额已满时点击添加无响应')
    const id = c.data.pending[0].id
    c.onRemovePending(tap({ id }))
    assert(c.data.pending.length === 0, '删除后待处理列表为空')
    assert(c.events.length === 0, '删除内部待处理项不触发 change')
    assert(c.properties.photos.length === 0, '父页面 photos 仍为空')
    assert(c.remainCount() === 1, '名额释放：remainCount=1')
    c.onAdd()
    assert(ctl.log.actionSheet === 1, '删除后点击添加弹出选择')
    ctl.answerActionSheet(1) // 从相册选择
    assert(ctl.log.chooseMedia.length === 1 && ctl.log.chooseMedia[0].count === 1, 'chooseMedia count=剩余名额 1')
    sandbox.__uploadImpl = (p) => Promise.resolve('TK-new')
    ctl.answerChoose(['/new.png'])
    await tick(); await tick()
    assert(c.data.pending.length === 0 && c.data.uploading === false, '新选照片成功，pending 清空')
    assert(c.properties.photos.length === 1 && c.properties.photos[0].token === 'TK-new', '父页面收到 1 张新照片')
  })

  // ---------- S05 删除失败项不影响父页面已上传照片 ----------
  await test('S05', '失败后删除：只删组件内部失败项，不动父页面已成功上传的照片', async ({ sandbox, inst }) => {
    let n = 0
    sandbox.__uploadImpl = (p) => { n += 1; return n === 1 ? Promise.resolve('TK-p1') : Promise.reject(new Error('x')) }
    const c = inst({ photos: [{ path: '/old.png', token: 'TK-old' }], max: 3 })
    await c.uploadAll(['/new1.png'])
    assert(c.properties.photos.length === 2, '父页面现有 2 张（旧 + 新成功）')
    // 再选 1 张失败
    sandbox.__uploadImpl = () => Promise.reject(new Error('x'))
    await c.uploadAll(['/fail.png'])
    assert(c.data.pending.length === 1 && c.data.pending[0].path === '/fail.png', '1 个失败项')
    const before = c.events.length
    c.onRemovePending(tap({ id: c.data.pending[0].id }))
    assert(c.data.pending.length === 0, '失败项已删除')
    assert(c.events.length === before, '删除失败项没有触发 change')
    assert(JSON.stringify(c.properties.photos) === JSON.stringify([{ path: '/old.png', token: 'TK-old' }, { path: '/new1.png', token: 'TK-p1' }]), '父页面 2 张照片原样保留')
    assert(c.remainCount() === 1, '名额：3 - 2 = 1')
  })

  // ---------- S06 上传中禁止删除 / 禁止重试 / 禁止新增 ----------
  await test('S06', '上传中：待上传照片不可删除，重复点击添加/重试/删除全部被忽略', async ({ sandbox, ctl, inst }) => {
    const d1 = deferred(); const d2 = deferred()
    const calls = []
    sandbox.__uploadImpl = (p) => { calls.push(p); return p === '/a.png' ? d1.p : d2.p }
    const c = inst({ photos: [], max: 3 })
    const p = c.uploadAll(['/a.png', '/b.png'])
    const idA = c.data.pending[0].id
    c.onRemovePending(tap({ id: idA }))
    assert(c.data.pending.length === 2 && c.data.pending[0].status === 'uploading', '上传中的项无法被删除')
    const evLen = c.events.length
    c.onAdd(); c.onRemove(tap({ index: 0 })); c.uploadAll(['/c.png']); c.retryItem(tap({ id: idA }))
    assert(ctl.log.actionSheet === 0, '上传中 onAdd 被忽略')
    assert(c.events.length === evLen, '上传中 onRemove 被忽略')
    assert(calls.length === 1, '上传中重复 uploadAll/retryItem 不会并发发起新上传')
    assert(c.data.pending.length === 2, 'pending 仍为 2 项')
    d1.resolve('TK-a'); await tick()
    assert(c.data.pending[1].status === 'uploading', '第 2 张仍在上传')
    assert(JSON.stringify(c.progressLog.slice(0, 2)) === JSON.stringify(['上传中 0/2', '上传中 1/2']), '第 1 张完成后进度 1/2，第 2 张未完成前不虚增')
    d2.resolve('TK-b'); await p
    assert(c.events.length === 1 && c.events[0].detail.photos.length === 2, '两张成功后一次 change 回传 2 张')
    assert(ctl.log.loading === 1 && ctl.log.hideLoading === 1, 'loading 配对')
  })

  // ---------- S07 重试成功 ----------
  await test('S07', '失败后重试成功：清除对应失败项，change 追加 {path,token}，其余失败项保留', async ({ sandbox, ctl, inst }) => {
    sandbox.__uploadImpl = () => Promise.reject(new Error('x'))
    const c = inst({ photos: [{ path: '/old.png', token: 'TK-old' }], max: 3 })
    await c.uploadAll(['/a.png', '/b.png'])
    const [ida, idb] = c.data.pending.map((x) => x.id)
    sandbox.__uploadImpl = (p) => Promise.resolve('RT-' + p)
    const rp = c.retryItem(tap({ id: idb }))
    assert(c.data.uploading === true && c.data.progress === '上传中 0/1', '重试进入上传中，进度 0/1')
    assert(c.data.pending.find((x) => x.id === idb).status === 'uploading', '仅目标项变为 uploading，其他失败项不动')
    await rp
    assert(c.data.uploading === false && c.data.progress === '', '重试结束复位')
    assert(JSON.stringify(c.data.pending.map((x) => x.id)) === JSON.stringify([ida]), '仅清除重试成功的 b，a 仍保留')
    assert(c.events.length === 1 && JSON.stringify(c.events[0].detail) === JSON.stringify({ photos: [{ path: '/old.png', token: 'TK-old' }, { path: '/b.png', token: 'RT-/b.png' }] }), 'change 在父页面现有照片后追加成功项')
    assert(ctl.log.loading === 2 && ctl.log.hideLoading === 2, 'loading 配对')
  })

  // ---------- S08 重试再次失败 ----------
  await test('S08', '失败后重试再次失败：保留原失败项（同 id），不触发 change，toast 提示', async ({ sandbox, ctl, inst }) => {
    sandbox.__uploadImpl = () => Promise.reject(new Error('照片上传失败，请检查网络'))
    const c = inst({ photos: [], max: 3 })
    await c.uploadAll(['/a.png'])
    const id = c.data.pending[0].id
    await c.retryItem(tap({ id }))
    assert(c.data.uploading === false && c.data.progress === '', '状态复位')
    assert(c.data.pending.length === 1 && c.data.pending[0].id === id && c.data.pending[0].status === 'failed', '失败项保留且 id 不变')
    assert(c.events.length === 0, '未触发 change')
    assert(ctl.log.toast[ctl.log.toast.length - 1] === '照片上传失败，请检查网络', 'toast 显示具体失败原因')
    // 再次重试仍失败，依旧保留
    await c.retryItem(tap({ id }))
    assert(c.data.pending.length === 1 && c.data.pending[0].status === 'failed', '反复重试失败仍保留同一项')
    // 之后重试成功可清除
    sandbox.__uploadImpl = () => Promise.resolve('OK')
    await c.retryItem(tap({ id }))
    assert(c.data.pending.length === 0 && c.events.length === 1, '重试成功后清除')
  })

  // ---------- S09 相同本地路径重复选择 ----------
  await test('S09', '同一本地路径重复选择：待处理项 id 唯一，删除/重试只影响目标项', async ({ sandbox, inst }) => {
    let n = 0
    sandbox.__uploadImpl = () => { n += 1; return n === 1 ? Promise.reject(new Error('x')) : Promise.resolve('TK-2') }
    const c = inst({ photos: [], max: 3 })
    await c.uploadAll(['/dup.png', '/dup.png'])
    assert(c.events.length === 1 && c.events[0].detail.photos.length === 1 && c.events[0].detail.photos[0].path === '/dup.png', '成功 1 张回传父页面')
    assert(c.data.pending.length === 1 && c.data.pending[0].path === '/dup.png', '失败 1 张留在 pending')
    const firstFailedId = c.data.pending[0].id
    // 再选同一路径且失败 → 两个同路径失败项并存，id 不同
    sandbox.__uploadImpl = () => Promise.reject(new Error('x'))
    await c.uploadAll(['/dup.png'])
    assert(c.data.pending.length === 2 && c.data.pending[0].id !== c.data.pending[1].id, '同路径两个待处理项 id 不同')
    const secondId = c.data.pending[1].id
    // 删除第一个失败项，只删它
    c.onRemovePending(tap({ id: firstFailedId }))
    assert(c.data.pending.length === 1 && c.data.pending[0].id === secondId, '只删除目标 id，另一同路径项不受影响')
    // 重试剩余的，上传入参为 /dup.png，成功后清除
    const used = []
    sandbox.__uploadImpl = (p) => { used.push(p); return Promise.resolve('TK-retry') }
    await c.retryItem(tap({ id: secondId }))
    assert(used.length === 1 && used[0] === '/dup.png', '重试使用目标项的路径')
    assert(c.data.pending.length === 0, '重试成功清除目标项')
    assert(c.events.length === 2 && c.events[1].detail.photos.length === 2, '父页面累计 2 张（回传 base+retry）')
    // 旧 id 失效后调用删除/重试无效
    c.onRemovePending(tap({ id: firstFailedId })); await c.retryItem(tap({ id: firstFailedId }))
    assert(used.length === 1, '不存在的 id 不触发上传')
  })

  // ---------- S10 多张混合 + 删除首项后重试指向正确 ----------
  await test('S10', '多张混合上传（失败/成功/失败/成功）：pending 顺序稳定，删除首项后重试仍指向正确路径', async ({ sandbox, inst }) => {
    const fail = { '/a.png': 1, '/c.png': 1 }
    sandbox.__uploadImpl = (p) => (fail[p] ? Promise.reject(new Error('x')) : Promise.resolve('TK-' + p.slice(1)))
    const c = inst({ photos: [], max: 5 })
    await c.uploadAll(['/a.png', '/b.png', '/c.png', '/d.png'])
    assert(JSON.stringify(c.events[0].detail.photos.map((x) => x.path)) === JSON.stringify(['/b.png', '/d.png']), '成功项按原顺序回传 b、d')
    assert(JSON.stringify(c.data.pending.map((x) => x.path)) === JSON.stringify(['/a.png', '/c.png']), '失败项按原顺序保留 a、c')
    assert(JSON.stringify(c.progressLog) === JSON.stringify(['上传中 0/4', '上传中 1/4', '上传中 2/4', '上传中 3/4', '上传中 4/4', '']), '进度按处理张数 0/4→4/4')
    const idC = c.data.pending[1].id
    c.onRemovePending(tap({ id: c.data.pending[0].id }))
    assert(c.data.pending.length === 1 && c.data.pending[0].path === '/c.png', '删除 a 后只剩 c')
    const used = []
    sandbox.__uploadImpl = (p) => { used.push(p); return Promise.resolve('TK-c2') }
    await c.retryItem(tap({ id: idC }))
    assert(used[0] === '/c.png', '重试的是 c 而不是被删除的 a')
    assert(JSON.stringify(c.events[1].detail.photos.map((x) => x.path)) === JSON.stringify(['/b.png', '/d.png', '/c.png']), '父页面 b、d 保留并追加 c')
  })

  // ---------- S11 disabled ----------
  await test('S11', 'disabled 状态：新增/重试/删除失败项/删除已传照片全部无响应', async ({ sandbox, ctl, inst }) => {
    sandbox.__uploadImpl = () => Promise.reject(new Error('x'))
    const c = inst({ photos: [{ path: '/old.png', token: 'T' }], max: 3 })
    await c.uploadAll(['/a.png'])
    const id = c.data.pending[0].id
    c.properties = Object.assign({}, c.properties, { disabled: true })
    c.onAdd(); c.onRemovePending(tap({ id })); await c.retryItem(tap({ id })); c.onRemove(tap({ index: 0 }))
    assert(ctl.log.actionSheet === 0 && c.data.pending.length === 1 && c.properties.photos.length === 1 && c.events.length === 0, '全部被忽略，数据不变')
  })

  // ---------- S12 选图后名额被占 ----------
  await test('S12', '选图弹层期间名额被占：pick 回调按最新剩余名额截断，不超 max', async ({ sandbox, ctl, inst }) => {
    sandbox.__uploadImpl = () => Promise.resolve('TK')
    const c = inst({ photos: [], max: 3 })
    c.onAdd() // remain=3
    ctl.answerActionSheet(0)
    assert(ctl.log.chooseMedia[0].count === 3, '打开选图时 count=3')
    // 选图返回前用户已通过别的途径占掉 2 个名额（例如父页面回写 photos）
    c.properties = Object.assign({}, c.properties, { photos: [{ path: '/x1', token: 't' }, { path: '/x2', token: 't' }] })
    ctl.answerChoose(['/n1.png', '/n2.png', '/n3.png'])
    await tick(); await tick()
    assert(c.properties.photos.length === 3, '只接收 1 张，总数不超过 max=3')
    assert(c.data.pending.length === 0 && c.data.uploading === false, '上传完成')
  })

  // ---------- S13 后续批次不覆盖历史失败项 ----------
  await test('S13', '新批次上传保留上一批失败项：不被覆盖，也不重复上传', async ({ sandbox, inst }) => {
    const calls = []
    sandbox.__uploadImpl = (p) => { calls.push(p); return p === '/old-fail.png' ? Promise.reject(new Error('x')) : Promise.resolve('TK-' + p.slice(1)) }
    const c = inst({ photos: [], max: 4 })
    await c.uploadAll(['/old-fail.png'])
    assert(c.data.pending.length === 1, '上一批 1 个失败项')
    await c.uploadAll(['/n1.png', '/n2.png'])
    assert(JSON.stringify(calls) === JSON.stringify(['/old-fail.png', '/n1.png', '/n2.png']), '失败项未重复上传')
    assert(c.data.pending.length === 1 && c.data.pending[0].path === '/old-fail.png', '旧失败项保留')
    assert(c.properties.photos.length === 2, '新批次 2 张成功回传')
    assert(c.remainCount() === 1, '名额 = 4 - 2 - 1 = 1')
  })

  // ---------- S15 旧失败项在新批次上传期间禁止删除 ----------
  await test('S15', '旧失败项在新批次上传期间禁止删除；批次完成后恢复可删并正确释放名额', async ({ sandbox, ctl, inst }) => {
    // 第一批：/old.png 失败 → 产生失败项 A
    sandbox.__uploadImpl = () => Promise.reject(new Error('x'))
    const c = inst({ photos: [{ path: '/uploaded.png', token: 'TK-UP' }], max: 4 })
    await c.uploadAll(['/old.png'])
    const idA = c.data.pending[0].id
    assert(c.data.pending.length === 1 && c.data.pending[0].path === '/old.png' && c.data.pending[0].status === 'failed', '第一批失败项 A 留存')
    assert(c.events.length === 0 && c.properties.photos.length === 1, '第一批无成功项，父页面 photos 仍 1 张')
    // 第二批：B、C 由外部控制完成时机；开始后 B 处于 uploading
    const dB = deferred(); const dC = deferred()
    const calls = []
    sandbox.__uploadImpl = (p) => { calls.push(p); return p === '/b.png' ? dB.p : dC.p }
    const p2 = c.uploadAll(['/b.png', '/c.png'])
    const idB = c.data.pending.find((x) => x.path === '/b.png').id
    const idC = c.data.pending.find((x) => x.path === '/c.png').id
    assert(c.data.uploading === true, '第二批开始，组件处于 uploading')
    assert(c.data.pending.length === 3 && c.data.pending[0].id === idA && c.data.pending[0].status === 'failed' && c.data.pending[1].status === 'uploading' && c.data.pending[2].status === 'uploading', 'pending = A(failed) + B(uploading) + C(uploading)')
    // 第二批尚未结束时删除 A
    c.onRemovePending(tap({ id: idA }))
    assert(c.data.pending.length === 3 && c.data.pending.some((x) => x.id === idA && x.status === 'failed'), '第二批上传期间删除 A 被拒绝：A 仍然存在')
    assert(c.properties.photos.length === 1 && c.properties.photos[0].path === '/uploaded.png' && c.events.length === 0, '父页面 photos 不变且未触发 change')
    // 上传中的 B/C 同样不可删除
    c.onRemovePending(tap({ id: idB })); c.onRemovePending(tap({ id: idC }))
    assert(c.data.pending.length === 3, '上传中的 B/C 也不可删除')
    assert(calls.length === 1 && calls[0] === '/b.png', '未发生重复上传（仍只有 B 在途）')
    // B 完成后 C 进入上传，仍在第二批期间 → A 依旧不可删
    dB.resolve('TK-B'); await tick(); await tick()
    assert(calls.length === 2 && calls[1] === '/c.png', 'B 完成后顺序上传 C，未重复上传 B')
    assert(c.data.uploading === true && c.data.pending.find((x) => x.id === idB).status === 'done' && c.data.pending.find((x) => x.id === idC).status === 'uploading', 'B done、C uploading')
    c.onRemovePending(tap({ id: idA }))
    assert(c.data.pending.some((x) => x.id === idA && x.status === 'failed'), 'C 仍在上传时删除 A 依然被拒绝')
    assert(c.events.length === 0, '第二批进行中未提前触发 change')
    // 第二批结束
    dC.resolve('TK-C'); await p2
    assert(c.data.uploading === false && c.data.progress === '', '第二批结束，状态复位')
    assert(c.events.length === 1, '第二批只触发一次 change（无错误/重复 change）')
    assert(JSON.stringify(c.events[0].detail) === JSON.stringify({ photos: [{ path: '/uploaded.png', token: 'TK-UP' }, { path: '/b.png', token: 'TK-B' }, { path: '/c.png', token: 'TK-C' }] }), 'change 数据 = 原有 1 张 + B + C')
    assert(calls.length === 2 && JSON.stringify(calls) === JSON.stringify(['/b.png', '/c.png']), 'B、C 各上传一次，无重复上传')
    assert(c.data.pending.length === 1 && c.data.pending[0].id === idA && c.data.pending[0].status === 'failed', '第二批结束后仅剩旧失败项 A')
    assert(JSON.stringify(c.properties.photos.map((x) => x.path)) === JSON.stringify(['/uploaded.png', '/b.png', '/c.png']), '父页面 photos = 已上传 + B + C（3 张）')
    // 名额：max=4 - photos 3 - pending 1 = 0；删除 A 后释放为 1
    assert(c.remainCount() === 0, '删除 A 前名额占满（remainCount=0）')
    c.onRemovePending(tap({ id: idA }))
    assert(c.data.pending.length === 0, '第二批完成后 A 重新允许删除，待处理列表清空')
    assert(c.remainCount() === 1, '删除 A 后名额正确释放（remainCount=1）')
    assert(c.properties.photos.length === 3 && c.events.length === 1, '删除 A 不影响父页面 3 张照片，也不新增 change')
    // 删除后可继续新增：名额 1，选择 1 张成功
    ctl.log.actionSheet = 0
    c.onAdd()
    assert(ctl.log.actionSheet === 1, '名额释放后 onAdd 弹出选择（actionSheet 调用 1 次）')
    ctl.answerActionSheet(1)
    assert(ctl.log.chooseMedia.length === 1 && ctl.log.chooseMedia[0].count === 1, '名额释放后可选数量 count=1（正确释放）')
  })
  // ---------- 静态 WXML 约束 ----------
  await test('W01', 'WXML 结构：pending 用稳定 id 作 key；失败项有独立删除入口(catchtap)；上传中无删除入口', async () => {
    const wxml = fs.readFileSync(path.join(path.dirname(srcPath), 'photo-grid.wxml'), 'utf8')
    assert(/wx:for="\{\{pending\}\}"\s+wx:key="id"/.test(wxml), 'pending wx:key="id"')
    assert(/wx:for="\{\{photos\}\}"\s+wx:key="path"/.test(wxml), 'photos wx:key="path" 未变')
    assert(/class="pg-del pg-del-pending"[\s\S]{0,160}catchtap="onRemovePending"/.test(wxml), '失败项删除按钮使用 catchtap（不冒泡触发重试）')
    assert(/class="pg-del pg-del-pending"\s+wx:if="\{\{!disabled && !uploading\}\}"[\s\S]{0,140}catchtap="onRemovePending"/.test(wxml), '删除按钮在上传期间（uploading）不渲染，仅 !disabled && !uploading 时可见')
    assert(/class="pg-mask pg-mask-fail"[\s\S]{0,120}data-id="\{\{item\.id\}\}"[\s\S]{0,80}bindtap="retryItem"/.test(wxml), '重试按 data-id 定位')
    assert(/item\.status === 'uploading'[\s\S]{0,600}item\.status === 'failed'/.test(wxml), '仅 failed 分支渲染删除按钮，uploading 分支只有“上传中…”遮罩')
    assert(/<photo-grid|<view class="pg-add"[\s\S]*?bindtap="onAdd"/.test(wxml), '添加区保留原生 view + bindtap')
  })

  const passed = results.filter((r) => r.pass).length
  const failed = results.length - passed
  console.log('\nSUMMARY total=' + results.length + ' passed=' + passed + ' failed=' + failed)
  if (outJson) fs.writeFileSync(outJson, JSON.stringify({ source: srcPath, total: results.length, passed, failed, results }, null, 2))
  process.exit(failed ? 1 : 0)
}
main().catch((e) => { console.error('HARNESS_ERROR', e); process.exit(3) })
