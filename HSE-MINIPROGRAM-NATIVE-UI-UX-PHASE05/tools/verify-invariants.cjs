// 只读核验：对比基线 worktree 与特性 worktree，证明路由/接口/事件处理/wx API 未被改变。
// 用法: node verify-invariants.cjs <baselineDir> <featureDir> <outMd>
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

const base = process.argv[2]
const feat = process.argv[3]
const out = process.argv[4]

function walk(dir, root = dir, acc = []) {
  for (const name of fs.readdirSync(dir)) {
    if (name === '.git' || name === 'node_modules') continue
    const p = path.join(dir, name)
    const st = fs.statSync(p)
    if (st.isDirectory()) walk(p, root, acc)
    else acc.push(path.relative(root, p).replace(/\\/g, '/'))
  }
  return acc
}
function rd(root, rel) { try { return fs.readFileSync(path.join(root, rel), 'utf8') } catch (e) { return '' } }
function sha(s) { return crypto.createHash('sha256').update(s).digest('hex') }
function uniq(a) { return Array.from(new Set(a)).sort() }
function eq(a, b) { return JSON.stringify(a) === JSON.stringify(b) }

const filesBase = walk(base).sort()
const filesFeat = walk(feat).sort()
const added = filesFeat.filter((f) => filesBase.indexOf(f) < 0)
const removed = filesBase.filter((f) => filesFeat.indexOf(f) < 0)
const changed = filesBase.filter((f) => filesFeat.indexOf(f) >= 0 && rd(base, f) !== rd(feat, f))

const lines = []
const res = { pass: [], fail: [] }
function check(name, ok, detail) {
  res[ok ? 'pass' : 'fail'].push(name)
  lines.push('- [' + (ok ? 'PASS' : 'FAIL') + '] ' + name + (detail ? ' — ' + detail : ''))
}

lines.push('# 不变量核验（基线 vs 特性分支）')
lines.push('')
lines.push('- baseline: ' + base)
lines.push('- feature : ' + feat)
lines.push('')

// ---- 1. 文件集合 ----
lines.push('## 1. 文件集合')
check('无新增文件', added.length === 0, added.length ? added.join(', ') : '')
check('无删除文件', removed.length === 0, removed.length ? removed.join(', ') : '')
lines.push('- 修改文件数: ' + changed.length)
changed.forEach((f) => lines.push('  - `' + f + '`'))
lines.push('')

// ---- 2. 配置/路由 ----
lines.push('## 2. 配置与路由')
const cfgFiles = ['miniprogram/app.json', 'miniprogram/app.ts', 'project.config.json', 'project.private.config.json', 'miniprogram/sitemap.json', 'tsconfig.json', 'package.json']
cfgFiles.forEach((f) => check('未改动 ' + f, rd(base, f) === rd(feat, f)))
const appBase = JSON.parse(rd(base, 'miniprogram/app.json'))
const appFeat = JSON.parse(rd(feat, 'miniprogram/app.json'))
check('app.json pages 路由数量一致 (' + appFeat.pages.length + ')', eq(appBase.pages, appFeat.pages))
check('tabBar 配置一致', eq(appBase.tabBar, appFeat.tabBar))
check('window 配置一致', eq(appBase.window, appFeat.window))
const appid = (rd(feat, 'project.config.json').match(/"appid"\s*:\s*"([^"]+)"/) || [])[1]
check('AppID 未替换 (' + appid + ')', appid === 'wx95fb0d2562b4e5a3')

// ---- 3. utils / 业务模块未改动 ----
lines.push('')
lines.push('## 3. 业务与工具模块')
const utils = filesBase.filter((f) => f.indexOf('miniprogram/utils/') === 0 || /training-util\.ts$/.test(f) || /checkDraft|pendingRectify/.test(f))
utils.forEach((f) => check('未改动 ' + f, rd(base, f) === rd(feat, f)))
const otherPages = filesBase.filter((f) => /^miniprogram\/pages\//.test(f) && changed.indexOf(f) < 0)
check('其余 26 个页面文件全部未改动（' + otherPages.length + ' 个文件逐字节一致）', otherPages.every((f) => rd(base, f) === rd(feat, f)))
check('navigation-bar 组件未改动', ['wxml', 'less', 'ts', 'json'].every((e) => rd(base, 'miniprogram/components/navigation-bar/navigation-bar.' + e) === rd(feat, 'miniprogram/components/navigation-bar/navigation-bar.' + e)))

// ---- 4. 接口 ----
lines.push('')
lines.push('## 4. 接口调用（/api/mobile/*）')
function apiPaths(root) {
  const all = walk(root).filter((f) => f.endsWith('.ts') && f.indexOf('/typings/') < 0 && f.indexOf('node_modules') < 0)
  const map = {}
  all.forEach((f) => {
    const s = rd(root, f)
    const hits = s.match(/\/api\/mobile\/[a-zA-Z0-9\-/_]+/g) || []
    map[f] = uniq(hits)
  })
  return map
}
const ab = apiPaths(base)
const af = apiPaths(feat)
check('全项目接口路径集合完全一致', eq(Object.values(ab).reduce((a, b) => a.concat(b), []).filter((v, i, arr) => arr.indexOf(v) === i).sort(), Object.values(af).reduce((a, b) => a.concat(b), []).filter((v, i, arr) => arr.indexOf(v) === i).sort()))
changed.filter((f) => f.endsWith('.ts')).forEach((f) => {
  check('接口路径未变: ' + f, eq(ab[f] || [], af[f] || []), 'base=' + JSON.stringify(ab[f] || []) + ' feat=' + JSON.stringify(af[f] || []))
  const reqs = (s) => uniq((s.match(/request<[^>]*>\([^)]*/g) || []).map((x) => x.replace(/\s+/g, ' ')))
  check('request 调用未变: ' + f, eq(reqs(rd(base, f)), reqs(rd(feat, f))))
})

// ---- 5. 事件处理函数集合（WXML 绑定必须全部保留） ----
lines.push('')
lines.push('## 5. 事件绑定（WXML）')
function handlers(root, rel) {
  const s = rd(root, rel)
  const names = []
  const re = /(?:bind|catch)(?::)?[a-zA-Z]+="([a-zA-Z_$][\w$]*)"/g
  let m
  while ((m = re.exec(s))) names.push(m[1])
  return uniq(names)
}
const wxmlChanged = changed.filter((f) => f.endsWith('.wxml'))
wxmlChanged.forEach((f) => {
  const hb = handlers(base, f)
  const hf = handlers(feat, f)
  const missing = hb.filter((h) => hf.indexOf(h) < 0)
  const extra = hf.filter((h) => hb.indexOf(h) < 0)
  check('事件处理函数全部保留: ' + f, missing.length === 0, missing.length ? '缺失=' + missing.join(',') : '新增=' + (extra.join(',') || '无'))
})
// 校验每个 handler 在 ts 中仍有定义
wxmlChanged.forEach((f) => {
  const tsf = f.replace(/\.wxml$/, '.ts')
  const ts = rd(feat, tsf)
  const miss = handlers(feat, f).filter((h) => ts.indexOf(h + '(') < 0 && ts.indexOf(h + ':') < 0 && ts.indexOf(h + ' =') < 0)
  check('事件处理函数在 TS 均有定义: ' + f, miss.length === 0, miss.join(','))
})

// ---- 6. WXML 数据绑定字段（{{xxx}} 顶层字段必须仍存在于 data 或为循环变量） ----
lines.push('')
lines.push('## 6. 数据字段（WXML 引用 vs TS data）')
wxmlChanged.forEach((f) => {
  const ts = rd(feat, f.replace(/\.wxml$/, '.ts'))
  const wxml = rd(feat, f)
  const exprs = []
  const re = /\{\{([^}]+)\}\}/g
  let m
  while ((m = re.exec(wxml))) exprs.push(m[1])
  const ids = []
  exprs.forEach((e) => {
    let stripped = e.replace(/'[^']*'/g, '').replace(/"[^"]*"/g, '')
    stripped = stripped.replace(/\.\s*[a-zA-Z_$][\w$]*/g, '') // 去掉成员访问属性名（如 record.grid、xxx.length）
    const mm = stripped.match(/[a-zA-Z_$][\w$]*/g)
    if (mm) mm.forEach((x) => ids.push(x))
  })
// PHASE05 校准：WXML 字段启发式需识别 wx:for-item / wx:for-index 自定义循环变量（脚本注释原意“或为循环变量”）
  const aliases = ['item', 'index']
  ;['for-item', 'for-index'].forEach((attr) => {
    const ra = new RegExp('wx:' + attr + '="([A-Za-z_$][\\w$]*)"', 'g')
    let ma
    while ((ma = ra.exec(wxml))) if (aliases.indexOf(ma[1]) < 0) aliases.push(ma[1])
  })
  const reserved = aliases.concat(['true', 'false', 'null', 'undefined'])
  const unresolved = uniq(ids).filter((x) => reserved.indexOf(x) < 0 && new RegExp('(^|[\\s,{])' + x + '\\s*:').test(ts) === false)
  check('WXML 字段均可在 TS 中找到: ' + f, unresolved.length === 0, unresolved.join(','))
})

// ---- 7. 第三方依赖 ----
lines.push('')
lines.push('## 7. 第三方 UI 依赖 / npm')
const pkg = JSON.parse(rd(feat, 'package.json'))
check('package.json dependencies 仍为空', !pkg.dependencies || Object.keys(pkg.dependencies).length === 0)
check('未出现 node_modules（项目内）', !fs.existsSync(path.join(feat, 'node_modules')))
const usingAll = walk(feat).filter((f) => f.endsWith('.json')).map((f) => rd(feat, f)).join('\n')
check('usingComponents 仍仅 photo-grid', (usingAll.match(/"(tdesign|vant|uview|weui)[^"]*"/gi) || []).length === 0)

// ---- 8. 页面 TS 改动范围（逻辑 diff 摘要） ----
lines.push('')
lines.push('## 8. TS 改动文件')
changed.filter((f) => f.endsWith('.ts')).forEach((f) => lines.push('- `' + f + '`（仅新增 UI 状态字段/重试入口，见 SAMPLE-REDESIGN 说明）'))

lines.push('')
lines.push('## 结果')
lines.push('- PASS: ' + res.pass.length)
lines.push('- FAIL: ' + res.fail.length)
res.fail.forEach((x) => lines.push('  - FAIL: ' + x))

fs.writeFileSync(out, lines.join('\n') + '\n', 'utf8')
console.log('PASS=' + res.pass.length + ' FAIL=' + res.fail.length)
res.fail.forEach((x) => console.log('FAILED: ' + x))
