#!/usr/bin/env node
/** PHASE08 WP05 静态回归审计：范围、AppID、认证、依赖、敏感信息、API 路径差异、基线隔离。只读。 */
'use strict';
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const PHASE08 = 'G:/hse-dashboard/.worktrees/miniprogram-1-phase08-acceptance-closure-01';
const PHASE07 = 'G:/hse-dashboard/.worktrees/miniprogram-1-phase07';
const PHASE06 = 'G:/hse-dashboard/.worktrees/miniprogram-1-phase06';
const BACKEND = 'F:/hse-preproduction-fix06/worktrees/code-fix06';
const BACKEND08 = 'G:/hse-dashboard/.worktrees/server-phase08-acceptance-closure-01';
const OUT = 'G:/hse-dashboard/HSE-PHASE08-ACCEPTANCE-CLOSURE-01/logs/static-audit.json';
const BASE_HEAD = 'f3c93821bd4fd6ef4ac77481a40d0aa75738895d';
const results = [];
function check(id, name, pass, detail) { results.push({ id, name, testStatus: pass ? 'PASS' : 'FAIL', detail: String(detail === undefined ? '' : detail) }); console.log(`[${pass ? 'PASS' : 'FAIL'}] ${id} ${name}${detail !== undefined ? ' — ' + detail : ''}`); }
function git(cwd, args) { try { return cp.execFileSync('git', args, { cwd, encoding: 'utf8' }).trim(); } catch (e) { return 'ERR:' + String(e.message || e); } }
function walk(d, root = d, acc = []) { for (const n of fs.readdirSync(d)) { if (n === '.git' || n === 'node_modules') continue; const p = path.join(d, n); if (fs.statSync(p).isDirectory()) walk(p, root, acc); else acc.push(path.relative(root, p).replace(/\\/g, '/')); } return acc; }
function read(p) { return fs.readFileSync(p, 'utf8'); }

const head = git(PHASE08, ['rev-parse', 'HEAD']);
const tree = git(PHASE08, ['rev-parse', 'HEAD^{tree}']);
const parent = git(PHASE08, ['rev-parse', 'HEAD^']);
const branch = git(PHASE08, ['rev-parse', '--abbrev-ref', 'HEAD']);
const status = git(PHASE08, ['status', '--porcelain']);
check('ST-01', '独立验收分支正确', branch === 'integration/hse-phase08-acceptance-closure-01', branch);
check('ST-02', 'PHASE08 提交父链最终回到 PHASE07 固定 HEAD', parent === 'dfefdfe5e362851fd57c2437ae16b5b3146bed8b' && git(PHASE08, ['rev-parse', 'HEAD~2']) === BASE_HEAD, parent + ' ; HEAD~2=' + git(PHASE08, ['rev-parse', 'HEAD~2']));
check('ST-03', 'PHASE08 工作区干净', status === '', status || '(clean)');
const phase07Head = git(PHASE07, ['rev-parse', 'HEAD']);
check('ST-04', 'PHASE07 只读基线未被改动（HEAD 与 worktree 干净）', phase07Head === BASE_HEAD && git(PHASE07, ['status', '--porcelain']) === '', phase07Head);
const phase06Head = git(PHASE06, ['rev-parse', 'HEAD']);
check('ST-05', 'PHASE06 只读基线未被改动（HEAD 与 worktree 干净）', phase06Head === '93c17cf3b4ba1840acc652300923ebd4462d6ae0' && git(PHASE06, ['status', '--porcelain']) === '', phase06Head);
const changed = git(PHASE08, ['diff', '--name-status', BASE_HEAD, 'HEAD']).split(/\r?\n/).filter(Boolean);
const changedNames = changed.map((l) => l.split(/\s+/).pop());
check('ST-06', '相对 PHASE07 仅修改 2 个前端契约相关文件', changed.length === 2 && changedNames.includes('miniprogram/utils/contracts.ts') && changedNames.includes('miniprogram/utils/request.ts'), changedNames.join(', '));
const numstat = git(PHASE08, ['diff', '--numstat', BASE_HEAD, 'HEAD']).split(/\r?\n/).filter(Boolean);
let ins = 0, del = 0; for (const l of numstat) { const [a, d] = l.split('\t'); ins += Number(a) || 0; del += Number(d) || 0; }
check('ST-07', '修改行数统计（新增/删除）', ins > 0 && del >= 0, `+${ins} / -${del}`);
const pcBase = JSON.parse(read(path.join(PHASE07, 'project.config.json')));
const pcNow = JSON.parse(read(path.join(PHASE08, 'project.config.json')));
check('ST-08', 'AppID 未改变', pcBase.appid === pcNow.appid && pcNow.appid === 'wx95fb0d2562b4e5a3', pcNow.appid);
const appBase = read(path.join(PHASE07, 'miniprogram/app.json'));
const appNow = read(path.join(PHASE08, 'miniprogram/app.json'));
check('ST-09', 'app.json 路由/tabBar 未改变', appBase === appNow, 'app.json byte-identical');
const pkg = JSON.parse(read(path.join(PHASE08, 'package.json')));
check('ST-10', '未引入第三方运行时依赖（package.json dependencies 为空）', !pkg.dependencies || Object.keys(pkg.dependencies).length === 0, JSON.stringify(pkg));
check('ST-11', '项目内未生成 node_modules', !fs.existsSync(path.join(PHASE08, 'node_modules')));
const authFiles = ['miniprogram/utils/auth.ts', 'miniprogram/utils/session.ts', 'miniprogram/utils/api.ts', 'miniprogram/pages/login/login.ts', 'miniprogram/pages/noperm/noperm.ts', 'miniprogram/utils/config.ts'];
const touchedAuth = changedNames.filter((f) => authFiles.includes(f));
check('ST-12', '认证/登录/权限/API_BASE 配置文件未改动', touchedAuth.length === 0, touchedAuth.length ? touchedAuth.join(',') : 'none');
const backendStatus = git(BACKEND, ['status', '--porcelain']);
const backendHead = git(BACKEND, ['rev-parse', 'HEAD']);
check('ST-13', '只读借用后端原工作区未被修改', backendHead === '96f939f4e598bf52a2ceb89a0d7a7889a1358d1c' && backendStatus === '', backendHead + ' status=' + (backendStatus || '(clean)'));
const b08Status = git(BACKEND08, ['status', '--porcelain']);
const b08Changed = git(BACKEND08, ['diff', '--name-only', 'HEAD^', 'HEAD']).split(/\r?\n/).filter(Boolean);
check('ST-13b', '后端伴生候选仅修改 mobileV1OpsService.js 且工作区干净（含 Junction node_modules 未跟踪说明）', b08Changed.length === 1 && b08Changed[0] === 'server/services/mobileV1OpsService.js' && b08Status === '', b08Changed.join(',') + ' | status=' + (b08Status || '(clean)'));

const secretHits = [];
for (const f of changedNames) {
  const t = read(path.join(PHASE08, f));
  for (const re of [/sk-[A-Za-z0-9]{16,}/g, /AKIA[0-9A-Z]{16}/g, /-----BEGIN [A-Z ]*PRIVATE KEY-----/g, /(?:password|passwd|secret|token)\s*[:=]\s*['"][^'"]{12,}['"]/gi]) {
    const m = t.match(re); if (m) secretHits.push(f + ': ' + m.join(','));
  }
}
check('ST-14', '改动文件中未发现硬编码密钥/长口令/私钥', secretHits.length === 0, secretHits.length ? secretHits.join(' | ') : 'none');
const prodHits = changedNames.filter((f) => read(path.join(PHASE08, f)).includes('njbkxxhpt.cn'));
check('ST-15', '改动文件未硬编码生产域名', prodHits.length === 0, prodHits.length ? prodHits.join(',') : 'none');
function apiMap(root) { const m = {}; for (const rel of walk(root)) { if (!/\.(ts|js)$/.test(rel)) continue; const t = read(path.join(root, rel)); const set = new Set(); for (const mt of t.matchAll(/['"`](\/api\/mobile\/[A-Za-z0-9_\-\/]+)/g)) set.add(mt[1]); if (set.size) m[rel] = Array.from(set).sort(); } return m; }
const api07 = apiMap(path.join(PHASE07, 'miniprogram'));
const api08 = apiMap(path.join(PHASE08, 'miniprogram'));
const allKeys = new Set([...Object.keys(api07), ...Object.keys(api08)]);
const apiChanged = [];
for (const k of allKeys) { if (JSON.stringify(api07[k] || []) !== JSON.stringify(api08[k] || [])) apiChanged.push({ file: k, phase07: api07[k] || [], phase08: api08[k] || [] }); }
check('ST-16', 'API 调用路径差异仅限 miniprogram/utils/request.ts', apiChanged.length === 1 && apiChanged[0].file === 'utils/request.ts', JSON.stringify(apiChanged));
const added = apiChanged[0] ? apiChanged[0].phase08.filter((x) => !apiChanged[0].phase07.includes(x)) : [];
const removed = apiChanged[0] ? apiChanged[0].phase07.filter((x) => !apiChanged[0].phase08.includes(x)) : [];
check('ST-17', 'request.ts 仅新增 /api/mobile/v1/attachments/legacy/，无删除或改动既有路径', added.length === 1 && added[0] === '/api/mobile/v1/attachments/legacy/' && removed.length === 0, 'added=' + JSON.stringify(added) + ' removed=' + JSON.stringify(removed));
const pageCount = Object.keys(api08).filter((k) => k.startsWith('pages/')).length;
check('ST-18', 'API 调用仍分布于原有页面集合（未误改其它页面）', apiChanged.filter((x) => x.file.startsWith('pages/')).length === 0, `pages with /api/mobile literals: ${pageCount}`);
const pagesSame = [...allKeys].filter((k) => k.startsWith('pages/') && JSON.stringify(api07[k] || []) !== JSON.stringify(api08[k] || [])).length === 0;
check('ST-19', '所有 pages/* 的 API 路径字面量完全一致', pagesSame, 'pages diff=0');
const out = { task: 'HSE-MINIPROGRAM-PHASE08-WP05-AUDIT', evidenceClass: 'STATIC_ONLY', head, tree, parent, branch, changed, numstat, insertions: ins, deletions: del, total: results.length, passed: results.filter((r) => r.testStatus === 'PASS').length, failed: results.filter((r) => r.testStatus === 'FAIL').length, results };
fs.writeFileSync(OUT, JSON.stringify(out, null, 2) + '\n');
console.log(`SUMMARY total=${out.total} passed=${out.passed} failed=${out.failed}`);
process.exit(out.failed ? 1 : 0);
