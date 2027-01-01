// Read-only static analyzer for D:\WeChatProjects\miniprogram-1 (or a given root).
// Usage: node scan.cjs <projectRoot> <outJsonPath>
const fs = require('fs')
const path = require('path')

const root = process.argv[2]
const out = process.argv[3]
const mp = path.join(root, 'miniprogram')
const appJson = JSON.parse(fs.readFileSync(path.join(mp, 'app.json'), 'utf8'))

const NATIVE = ['view', 'text', 'image', 'button', 'input', 'textarea', 'form', 'label', 'picker', 'picker-view',
  'scroll-view', 'swiper', 'swiper-item', 'movable-view', 'checkbox', 'radio', 'switch', 'slider', 'progress',
  'icon', 'rich-text', 'video', 'map', 'camera', 'canvas', 'navigator', 'block', 'cover-view', 'web-view',
  'ad', 'audio', 'live-player', 'live-pusher', 'open-data', 'official-account', 'functional-page-navigator']

function read(p) { try { return fs.readFileSync(p, 'utf8') } catch (e) { return '' } }
function countLines(s) { return s ? s.split(/\r?\n/).length : 0 }
function uniq(a) { return Array.from(new Set(a)) }

const pages = appJson.pages.map((p) => {
  const base = path.join(mp, p)
  const wxml = read(base + '.wxml')
  const less = read(base + '.less')
  const ts = read(base + '.ts')
  const json = read(base + '.json')
  let using = {}
  try { using = (JSON.parse(json || '{}').usingComponents) || {} } catch (e) {}
  const tags = {}
  const tagRe = /<([a-zA-Z][a-zA-Z0-9-]*)(?=[\s>/])/g
  let m
  while ((m = tagRe.exec(wxml))) {
    const t = m[1]
    tags[t] = (tags[t] || 0) + 1
  }
  const wxApis = uniq((ts.match(/\bwx\.[a-zA-Z0-9_]+/g) || []).map((s) => s.slice(3)))
  const apis = uniq((ts.match(/\/api\/mobile\/[a-zA-Z0-9\-/]+/g) || []))
  const navs = uniq((ts.match(/url:\s*'([^']+)'/g) || []).map((s) => s.replace(/url:\s*'/, '').replace(/'$/, '').split('?')[0]))
  const hexColors = uniq((less.match(/#[0-9a-fA-F]{3,8}\b/g) || []).map((s) => s.toLowerCase()))
  const hardButtons = (wxml.match(/<button\b/g) || []).length
  const clickables = (wxml.match(/bindtap=|catchtap=/g) || []).length
  const loadingAttrs = (wxml.match(/loading="\{\{/g) || []).length
  const disabledAttrs = (wxml.match(/disabled="\{\{/g) || []).length
  const hoverClass = (wxml.match(/hover-class=/g) || []).length
  const pickers = (wxml.match(/<picker\b/g) || []).length
  const pickerMode = uniq((wxml.match(/<picker[^>]*mode="([a-z-]+)"/g) || []).map((s) => (s.match(/mode="([a-z-]+)"/) || [])[1]))
  const pageJson = (() => { try { return JSON.parse(json || '{}') } catch (e) { return {} } })()
  return {
    page: p,
    title: pageJson.navigationBarTitleText || '',
    pullDown: !!pageJson.enablePullDownRefresh,
    reachBottomDistance: pageJson.onReachBottomDistance || null,
    usingComponents: Object.keys(using || {}),
    lines: { wxml: countLines(wxml), less: countLines(less), ts: countLines(ts) },
    bytes: { wxml: wxml.length, less: less.length, ts: ts.length },
    wxmlTags: tags,
    buttons: hardButtons,
    clickables,
    loadingAttrs,
    disabledAttrs,
    hoverClass,
    pickers,
    pickerMode,
    wxApis,
    apis,
    navs,
    hexColors,
    hasFixed: /position:\s*fixed/.test(less),
    hasSafeArea: /safe-area-inset/.test(less) || /safe-area-inset/.test(wxml),
    hasEnvKey: /env\(safe-area-inset/.test(less + ts),
    hasGetSystemInfo: /getSystemInfo|getWindowInfo|getMenuButtonBoundingClientRect/.test(ts),
    hasDataPage: /class="page-body"/.test(wxml),
    usesAppVariables: /@(primary|text|muted|border|radius|shadow|bg|card-bg|danger|success|warn)/.test(less),
    hasSubmitGuard: /submitting|loading\)\s*return|if \(this\.data\.(submitting|loading|attaching|reviewing|transferring)\) return/.test(ts),
    hasShowLoading: /wx\.showLoading/.test(ts),
  }
})

// global stats
const allWxml = pages.map((p) => read(path.join(mp, p.page + '.wxml'))).join('\n')
const allLess = pages.map((p) => read(path.join(mp, p.page + '.less'))).join('\n')
const tagTotals = {}
pages.forEach((p) => Object.keys(p.wxmlTags).forEach((t) => { tagTotals[t] = (tagTotals[t] || 0) + p.wxmlTags[t] }))

const globalWxApis = {}
pages.forEach((p) => p.wxApis.forEach((a) => { globalWxApis[a] = (globalWxApis[a] || 0) + 1 }))
const globalApis = {}
pages.forEach((p) => p.apis.forEach((a) => { globalApis[a] = (globalApis[a] || 0) + 1 }))

const result = {
  generatedAt: new Date().toISOString(),
  root,
  appJson: {
    pages: appJson.pages.length,
    tabBar: appJson.tabBar,
    window: appJson.window,
    style: appJson.style,
    lazyCodeLoading: appJson.lazyCodeLoading,
  },
  summary: {
    pages: pages.length,
    totalWxmlLines: pages.reduce((a, p) => a + p.lines.wxml, 0),
    totalLessLines: pages.reduce((a, p) => a + p.lines.less, 0),
    totalTsLines: pages.reduce((a, p) => a + p.lines.ts, 0),
    tagTotals,
    wxApis: globalWxApis,
    apis: globalApis,
    pagesWithPhotoGrid: pages.filter((p) => p.usingComponents.indexOf('photo-grid') >= 0).map((p) => p.page),
    pagesWithNavigationBar: pages.filter((p) => p.usingComponents.indexOf('navigation-bar') >= 0).map((p) => p.page),
    pagesWithFixed: pages.filter((p) => p.hasFixed).map((p) => p.page),
    pagesWithSafeArea: pages.filter((p) => p.hasSafeArea).map((p) => p.page),
    pagesNotUsingPageBody: pages.filter((p) => !p.hasDataPage).map((p) => p.page),
    pagesWithCustomHex: pages.filter((p) => p.hexColors.length > 0).length,
    totalDistinctHexInPages: uniq(allLess.match(/#[0-9a-fA-F]{3,8}\b/g) || []).length,
  },
  pages,
}
fs.writeFileSync(out, JSON.stringify(result, null, 2), 'utf8')
console.log('pages=' + pages.length + ' tags=' + Object.keys(tagTotals).join(','))
