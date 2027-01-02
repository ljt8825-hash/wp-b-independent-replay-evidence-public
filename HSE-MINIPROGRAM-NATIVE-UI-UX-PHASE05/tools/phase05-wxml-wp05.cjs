const fs = require('fs'); const path = require('path'); const root = process.argv[2]
function edit(p, fn) { const f = path.join(root, p); let c = fs.readFileSync(f, 'utf8'); const n = fn(c); fs.writeFileSync(f, n); console.log('EDIT ' + p + ' changed=' + (c !== n)) }
edit('pages/training/home/home.wxml', c => c
  .replace(/class="stats"/g, 'class="ui-stats"').replace(/class="stat"/g, 'class="ui-stat"')
  .replace(/class="stat-num([ "])/g, 'class="ui-stat-num$1').replace(/class="stat-lab"/g, 'class="ui-stat-lab"')
  .replace(/class="action"/g, 'class="ui-card ui-row action"').replace(/class="action-main"/g, 'class="ui-row-main"')
  .replace(/class="action-title"/g, 'class="ui-row-title"').replace(/class="action-sub"/g, 'class="ui-row-meta"')
  .replace(/class="action-arrow"/g, 'class="ui-row-arrow"'))
edit('pages/training/onboard/onboard.wxml', c => c
  .replace(/class="cand"/g, 'class="ui-row cand"').replace(/class="cand-main"/g, 'class="ui-row-main"')
  .replace(/class="cand-name"/g, 'class="ui-row-title cand-name"').replace(/class="cand-sub"/g, 'class="ui-row-meta"')
  .replace(/class="cand-arrow"/g, 'class="ui-row-arrow"').replace(/class="back-line"/g, 'class="ui-back back-line"'))
edit('pages/training/towns/towns.wxml', c => c
  .replace(/class="summary"/g, 'class="ui-stats"').replace(/class="summary-item"/g, 'class="ui-stat"')
  .replace(/class="summary-num([ "])/g, 'class="ui-stat-num$1').replace(/class="summary-lab"/g, 'class="ui-stat-lab"')
  .replace(/class="town"/g, 'class="ui-row town"').replace(/class="town-main"/g, 'class="ui-row-main"')
  .replace(/class="town-name"/g, 'class="ui-row-title"').replace(/class="town-sub"/g, 'class="ui-row-meta"')
  .replace(/class="town-arrow"/g, 'class="ui-row-arrow"'))
edit('pages/training/detail/detail.wxml', c => c
  .replace(/class="photos"/g, 'class="ui-photos"').replace(/class="photo"/g, 'class="ui-photo photo"')
  .replace(/class="reject-actions"/g, 'class="ui-action-row reject-actions"').replace(/class="actions"/g, 'class="ui-action-row actions"'))
edit('pages/training/todos/todos.wxml', c => c
  .replace(/class="sec-title"/g, 'class="ui-section-title"'))
edit('pages/training/inspect/inspect.wxml', c => c
  .replace(/class="overview"/g, 'class="ui-stats overview"').replace(/class="ov-item"/g, 'class="ui-stat"')
  .replace(/class="ov-num([ "])/g, 'class="ui-stat-num$1').replace(/class="ov-lab"/g, 'class="ui-stat-lab"')
  .replace(/class="seg"/g, 'class="ui-seg"').replace(/class="seg-item /g, 'class="ui-seg-item '))
edit('pages/training/list/list.wxml', c => c)
edit('pages/training/admins/admins.wxml', c => c)
