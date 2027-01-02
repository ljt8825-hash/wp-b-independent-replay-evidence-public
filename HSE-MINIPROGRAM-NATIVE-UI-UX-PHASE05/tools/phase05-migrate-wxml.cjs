// PHASE05 批量WXML类名迁移：仅替换 class 标记，不改动任何绑定、事件、字段与结构
const fs = require('fs'); const path = require('path')
const root = process.argv[2]
const pages = [
  'pages/check/check','pages/me/me','pages/login/login','pages/password/password','pages/stat/stat','pages/vio/vio','pages/person/person','pages/confirm/confirm',
  'pages/rectify/rectify','pages/done/done','pages/noperm/noperm',
  'pages/hazard/list/list','pages/hazard/form/form','pages/hazard/detail/detail','pages/hazard/assign/assign','pages/hazard/todos/todos','pages/hazard/rectify/rectify','pages/hazard/review/review',
  'pages/training/home/home','pages/training/onboard/onboard','pages/training/towns/towns','pages/training/admins/admins','pages/training/list/list','pages/training/detail/detail','pages/training/todos/todos','pages/training/inspect/inspect'
]
for (const p of pages) {
  const f = path.join(root, p + '.wxml'); let c = fs.readFileSync(f, 'utf8')
  c = c.replace(/class="page-body"/g, 'class="ui-page ui-page-safe"')
  if (p === 'pages/me/me') c = c.replace(/class="ui-page ui-page-safe"/, 'class="ui-page me"')
  if (p === 'pages/check/check') c = c.replace('class="check"', 'class="ui-page check"')
  if (p === 'pages/login/login') c = c.replace('class="login-page"', 'class="login-page ui-page-safe"')
  if (p === 'pages/stat/stat') c = c.replace('class="stat-page"', 'class="ui-page ui-page-safe stat-page"')
  if (p === 'pages/vio/vio') c = c.replace('class="vio"', 'class="ui-page ui-page-safe vio"')
  if (p === 'pages/person/person') c = c.replace('class="person"', 'class="ui-page ui-page-safe person"')
  if (p === 'pages/confirm/confirm') c = c.replace('class="confirm"', 'class="ui-page ui-page-safe confirm"')
  if (p === 'pages/rectify/rectify') c = c.replace('class="rectify"', 'class="ui-page ui-page-safe rectify"')
  if (p === 'pages/done/done') c = c.replace('class="done"', 'class="ui-page ui-page-safe done"')
  if (p === 'pages/noperm/noperm') c = c.replace('class="noperm"', 'class="ui-page ui-page-safe noperm"')
  // 卡片与按钮
  c = c.replace(/class="card /g, 'class="ui-card ').replace(/class="card"/g, 'class="ui-card"')
  c = c.replace(/card-head/g, 'ui-card-head').replace(/card-hint/g, 'ui-card-extra')
  c = c.replace(/class="btn btn-primary([ "])/g, 'class="ui-btn ui-btn-primary$1')
  c = c.replace(/class="btn btn-ghost([ "])/g, 'class="ui-btn ui-btn-ghost$1')
  c = c.replace(/class="btn-primary"/g, 'class="ui-btn ui-btn-primary"')
  c = c.replace(/class="btn-ghost"/g, 'class="ui-btn ui-btn-ghost"')
  // 表单/三态
  c = c.replace(/class="sub-label"/g, 'class="ui-label"').replace(/class="req"/g, 'class="ui-req"')
  c = c.replace(/class="input([ "])/g, 'class="ui-input$1').replace(/class="textarea"/g, 'class="ui-textarea"')
  c = c.replace(/class="input pick"/g, 'class="ui-input ui-pick"')
  c = c.replace(/class="loading-tip([ "])/g, 'class="ui-loading$1')
  c = c.replace(/class="empty"/g, 'class="ui-state"').replace(/class="empty /g, 'class="ui-state ')
  c = c.replace(/empty-title/g, 'ui-state-title').replace(/empty-sub/g, 'ui-state-desc')
  // 标签
  c = c.replace(/class="tag /g, 'class="ui-tag ')
  c = c.replace(/\btag tag-/g, 'ui-tag ui-tag-')
  c = c.replace(/'tag-(danger|warn|ok|normal|done)'/g, "'ui-tag-$1'")
  c = c.replace(/(?<!ui-)tag-(\{\{|normal|done|info|warn|ok|danger|muted)/g, 'ui-tag-$1')
  fs.writeFileSync(f, c)
  console.log('OK ' + p)
}
