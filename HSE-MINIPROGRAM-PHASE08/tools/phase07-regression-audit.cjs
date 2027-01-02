#!/usr/bin/env node
/** PHASE07 WP07 静态回归审计：范围、AppID、认证、依赖、敏感信息、API 调用路径、基线隔离。只读。 */
'use strict';
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const PHASE07 = 'G:/hse-dashboard/.worktrees/miniprogram-1-phase07';
const PHASE06 = 'G:/hse-dashboard/.worktrees/miniprogram-1-phase06';
const PHASE05 = 'G:/hse-dashboard/.worktrees/miniprogram-1-native-uiux';
const BACKEND = 'F:/hse-preproduction-fix06/worktrees/code-fix06';
const OUT = 'G:/hse-dashboard/HSE-MINIPROGRAM-PHASE07/06-regression/static-audit.json';
const BASE_HEAD = '93c17cf3b4ba1840acc652300923ebd4462d6ae0';
const results = [];
function check(id, name, pass, detail) { results.push({ id, name, testStatus: pass ? 'PASS' : 'FAIL', detail: String(detail === undefined ? '' : detail) }); console.log(`[${pass ? 'PASS' : 'FAIL'}] ${id} ${name}${detail !== undefined ? ' — ' + detail : ''}`); }
function git(cwd, args) { try { return cp.execFileSync('git', args, { cwd, encoding: 'utf8' }).trim(); } catch (e) { return 'ERR:' + String(e.message || e); } }
function walk(d, root = d, acc = []) { for (const n of fs.readdirSync(d)) { if (n === '.git' || n === 'node_modules') continue; const p = path.join(d, n); if (fs.statSync(p).isDirectory()) walk(p, root, acc); else acc.push(path.relative(root, p).replace(/\\/g, '/')); } return acc; }
function read(p) { return fs.readFileSync(p, 'utf8'); }

const head = git(PHASE07, ['rev-parse', 'HEAD']);
const tree = git(PHASE07, ['rev-parse', 'HEAD^{tree}']);
const parent = git(PHASE07, ['rev-parse', 'HEAD^']);
const branch = git(PHASE07, ['rev-parse', '--abbrev-ref', 'HEAD']);
const status = git(PHASE07, ['status', '--porcelain']);
check('ST-01', 'PHASE07 分支正确', branch === 'integration/hse-miniprogram-phase07-release-closure', branch);
check('ST-02', 'PHASE07 提交父节点为 PHASE06 固定 HEAD', parent === BASE_HEAD, parent);
check('ST-03', 'PHASE07 工作区干净', status === '', status || '(clean)');
const phase06Head = git(PHASE06, ['rev-parse', 'HEAD']);
check('ST-04', 'PHASE06 只读基线未被改动（HEAD 与 worktree 干净）', phase06Head === BASE_HEAD && git(PHASE06, ['status', '--porcelain']) === '', phase06Head);
const phase05Head = git(PHASE05, ['rev-parse', 'HEAD']);
check('ST-05', 'PHASE05 只读基线未被改动（HEAD 与 worktree 干净）', phase05Head === BASE_HEAD && git(PHASE05, ['status', '--porcelain']) === '', phase05Head);
const changed = git(PHASE07, ['diff', '--name-status', BASE_HEAD, 'HEAD']).split(/\r?\n/).filter(Boolean);
const changedNames = changed.map((l) => l.split(/\s+/).pop());
check('ST-06', '相对 PHASE06 仅修改 3 个前端契约相关文件', changed.length === 3 && changedNames.includes('miniprogram/utils/contracts.ts') && changedNames.includes('miniprogram/utils/request.ts') && changedNames.includes('miniprogram/pages/hazard/form/form.ts'), changedNames.join(', '));
const numstat = git(PHASE07, ['diff', '--numstat', BASE_HEAD, 'HEAD']).split(/\r?\n/).filter(Boolean);
let ins = 0, del = 0; for (const l of numstat) { const [a, d] = l.split('\t'); ins += Number(a) || 0; del += Number(d) || 0; }
check('ST-07', '修改行数统计（新增/删除）', ins > 0 && del >= 0, `+${ins} / -${del}`);
const pcBase = JSON.parse(read(path.join(PHASE06, 'project.config.json')));
const pcNow = JSON.parse(read(path.join(PHASE07, 'project.config.json')));
check('ST-08', 'AppID 未改变', pcBase.appid === pcNow.appid && pcNow.appid === 'wx95fb0d2562b4e5a3', pcNow.appid);
const appBase = read(path.join(PHASE06, 'miniprogram/app.json'));
const appNow = read(path.join(PHASE07, 'miniprogram/app.json'));
check('ST-09', 'app.json 路由/tabBar 未改变', appBase === appNow, 'app.json byte-identical');
const pkg = JSON.parse(read(path.join(PHASE07, 'package.json')));
check('ST-10', '未引入第三方运行时依赖（package.json dependencies 为空）', !pkg.dependencies || Object.keys(pkg.dependencies).length === 0, JSON.stringify(pkg));
check('ST-11', '项目内未生成 node_modules', !fs.existsSync(path.join(PHASE07, 'node_modules')));
// 认证/权限逻辑未改：auth/session/api/登录页/权限判断文件未出现在 diff
const authFiles = ['miniprogram/utils/auth.ts', 'miniprogram/utils/session.ts', 'miniprogram/utils/api.ts', 'miniprogram/pages/login/login.ts', 'miniprogram/pages/noperm/noperm.ts', 'miniprogram/utils/config.ts'];
const touchedAuth = changedNames.filter((f) => authFiles.includes(f));
check('ST-12', '认证/登录/权限/API_BASE 配置文件未改动', touchedAuth.length === 0, touchedAuth.length ? touchedAuth.join(',') : 'none');
const backendStatus = git(BACKEND, ['status', '--porcelain']);
const backendHead = git(BACKEND, ['rev-parse', 'HEAD']);
check('ST-13', '只读借用后端源码未被修改', backendHead === '96f939f4e598bf52a2ceb89a0d7a7889a1358d1c' && backendStatus === '', backendHead + ' status=' + (backendStatus || '(clean)'));

// 敏感信息扫描（仅修改文件）
const secretHits = [];
for (const f of changedNames) {
  const t = read(path.join(PHASE07, f));
  for (const re of [/sk-[A-Za-z0-9]{16,}/g, /AKIA[0-9A-Z]{16}/g, /-----BEGIN [A-Z ]*PRIVATE KEY-----/g, /(?:password|passwd|secret|token)\s*[:=]\s*['"][^'"]{12,}['"]/gi]) {
    const m = t.match(re); if (m) secretHits.push(f + ': ' + m.join(','));
  }
}
check('ST-14', '改动文件中未发现硬编码密钥/长口令/私钥', secretHits.length === 0, secretHits.length ? secretHits.join(' | ') : 'none');
// 生产域名不得出现在源码改动中
const prodHits = changedNames.filter((f) => read(path.join(PHASE07, f)).includes('njbkxxhpt.cn'));
check('ST-15', '改动文件未硬编码生产域名', prodHits.length === 0, prodHits.length ? prodHits.join(',') : 'none');
// API 路径审计：提取 phase06 与 phase07 所有 TS/JS 中 /api/mobile 字面量，差异只应出现在 request.ts
function apiMap(root) { const m = {}; for (const rel of walk(root)) { if (!/\.(ts|js)$/.test(rel)) continue; const t = read(path.join(root, rel)); const set = new Set(); for (const mt of t.matchAll(/['"`](\/api\/mobile\/[A-Za-z0-9_\-\/]+)/g)) set.add(mt[1]); if (set.size) m[rel] = Array.from(set).sort(); } return m; }
const api06 = apiMap(path.join(PHASE06, 'miniprogram'));
const api07 = apiMap(path.join(PHASE07, 'miniprogram'));
const allKeys = new Set([...Object.keys(api06), ...Object.keys(api07)]);
const apiChanged = [];
for (const k of allKeys) { if (JSON.stringify(api06[k] || []) !== JSON.stringify(api07[k] || [])) apiChanged.push({ file: k, phase06: api06[k] || [], phase07: api07[k] || [] }); }
check('ST-16', 'API 调用路径差异仅限 miniprogram/utils/request.ts', apiChanged.length === 1 && apiChanged[0].file === 'utils/request.ts', JSON.stringify(apiChanged));
check('ST-17', 'request.ts 仅将上传改为 /api/mobile/v1/attachments 并保留旧 /api/mobile/photo', apiChanged[0] && apiChanged[0].phase06.includes('/api/mobile/upload') && apiChanged[0].phase07.includes('/api/mobile/v1/attachments') && apiChanged[0].phase06.includes('/api/mobile/photo') && apiChanged[0].phase07.includes('/api/mobile/photo'), JSON.stringify(apiChanged[0] && apiChanged[0].phase07));
const pageCount = Object.keys(api07).filter((k) => k.startsWith('pages/')).length;
check('ST-18', 'API 调用仍分布于原有页面集合（未误改其它页面）', apiChanged.filter((x) => x.file.startsWith('pages/')).length === 0, `pages with /api/mobile literals: ${pageCount}`);
// 关键接口保持原样：巡查/隐患除 form 外路径不变
const pagesSame = [...allKeys].filter((k) => k.startsWith('pages/') && JSON.stringify(api06[k] || []) !== JSON.stringify(api07[k] || [])).length === 0;
check('ST-19', '所有 pages/* 的 API 路径字面量完全一致（仅 form.ts 改响应解析，不改路径）', pagesSame, 'pages diff=0');
const out = { task: 'HSE-MINIPROGRAM-PHASE07-WP07-AUDIT', evidenceClass: 'STATIC_ONLY', head, tree, parent, branch, changed, numstat, insertions: ins, deletions: del, total: results.length, passed: results.filter((r) => r.testStatus === 'PASS').length, failed: results.filter((r) => r.testStatus === 'FAIL').length, results };
fs.writeFileSync(OUT, JSON.stringify(out, null, 2) + '\n');
console.log(`SUMMARY total=${out.total} passed=${out.passed} failed=${out.failed}`);
process.exit(out.failed ? 1 : 0);
