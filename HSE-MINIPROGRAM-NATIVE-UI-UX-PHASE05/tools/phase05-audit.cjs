// PHASE05 静态不变量与事件契约审计（只读）
const fs = require('fs'); const path = require('path'); const { spawnSync } = require('child_process')
const w = process.argv[2]; const out = process.argv[3]
const pages = ['pages/check/check','pages/me/me','pages/login/login','pages/password/password','pages/stat/stat','pages/vio/vio','pages/person/person','pages/confirm/confirm','pages/rectify/rectify','pages/done/done','pages/noperm/noperm','pages/hazard/list/list','pages/hazard/form/form','pages/hazard/detail/detail','pages/hazard/assign/assign','pages/hazard/todos/todos','pages/hazard/rectify/rectify','pages/hazard/review/review','pages/training/home/home','pages/training/onboard/onboard','pages/training/towns/towns','pages/training/admins/admins','pages/training/list/list','pages/training/detail/detail','pages/training/todos/todos','pages/training/inspect/inspect']
const lines = []; let pass = 0, fail = 0
function check(ok, msg) { if (ok) pass++; else fail++; lines.push((ok ? 'PASS ' : 'FAIL ') + msg) }
const root = path.join(w, 'miniprogram')
for (const p of pages) {
  const wx = fs.readFileSync(path.join(root, p + '.wxml'), 'utf8'); const ts = fs.readFileSync(path.join(root, p + '.ts'), 'utf8')
  const hs = new Set(); const re = /(?:bind|catch)[a-z:]*="([A-Za-z_$][\w$]*)"/g; let m
  while ((m = re.exec(wx))) hs.add(m[1])
  const miss = [...hs].filter(h => !new RegExp('(^|[\\s,{])' + h.replace(/\$/g, '\\$') + '\\s*\\(').test(ts))
  check(miss.length === 0, `${p}: 事件处理器全部存在于 TS（${hs.size} 个）${miss.length ? ' 缺失=' + miss.join(',') : ''}`)
  check(/class="[^"]*ui-page/.test(wx), `${p}: 根容器使用 ui-page`)
  check(/class="[^"]*(ui-card|ui-state|ui-row|ui-page-head|ui-btn|ui-input|ui-notice|ui-back|ui-section-title)/.test(wx), `${p}: 使用统一 ui-* 组件类`)
  check(!/class="(card|empty|tag |btn |btn-primary|btn-ghost|loading-tip|page-body)\b/.test(wx), `${p}: 无遗留旧全局类名`)
}
// TS 零改动
const r = spawnSync('git', ['-C', w, 'diff', '--name-only', 'd9fa33683c79cb12107918f2866720ee27499a28', '--', 'miniprogram'], { encoding: 'utf8' })
const changed = r.stdout.split(/\r?\n/).filter(Boolean)
check(changed.every(f => !f.endsWith('.ts') && !f.endsWith('.json')), '业务 TS/JSON/配置零改动（仅 WXML/LESS/新增全局样式）')
const allowed = changed.every(f => /^miniprogram\/pages\/(check|me|login|password|stat|vio|person|confirm|rectify|done|noperm|hazard\/|training\/(home|onboard|towns|admins|list|detail|todos|inspect))/.test(f) || f === 'miniprogram/app.less')
check(allowed, '改动范围仅限 26 页 WXML/LESS 与 app.less 公共层（未触碰样板页/photo-grid/组件/工具）')
check(!changed.some(f => /pages\/(home|records|detail)\/|training\/form\/|components\//.test(f)), '样板页 home/records/detail/training.form 与 photo-grid 文件未改动')
lines.push('SUMMARY pass=' + pass + ' fail=' + fail + ' changed_files=' + changed.length)
fs.writeFileSync(out, lines.join('\n') + '\n')
console.log(lines.join('\n'))
process.exit(fail ? 1 : 0)
