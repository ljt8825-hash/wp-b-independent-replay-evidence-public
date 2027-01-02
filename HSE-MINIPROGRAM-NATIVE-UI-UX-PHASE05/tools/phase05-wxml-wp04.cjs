const fs = require('fs'); const path = require('path'); const root = process.argv[2]
function edit(p, fn) { const f = path.join(root, p); let c = fs.readFileSync(f, 'utf8'); const n = fn(c); fs.writeFileSync(f, n); console.log('EDIT ' + p + ' changed=' + (c !== n)) }
edit('pages/hazard/list/list.wxml', c => c
  .replace(/class="seg"/g, 'class="ui-seg"').replace(/class="seg-item /g, 'class="ui-seg-item ')
  .replace(/class="hz-list"/g, 'class="ui-list"').replace(/class="hz-item"/g, 'class="ui-card hz-item"'))
edit('pages/hazard/todos/todos.wxml', c => c
  .replace(/class="seg"/g, 'class="ui-seg"').replace(/class="seg-item /g, 'class="ui-seg-item ')
  .replace(/class="hz-list"/g, 'class="ui-list"').replace(/class="hz-item"/g, 'class="ui-card hz-item"'))
edit('pages/hazard/review/review.wxml', c => c
  .replace(/class="seg"/g, 'class="ui-seg"').replace(/class="seg-item /g, 'class="ui-seg-item ')
  .replace(/class="hz-list"/g, 'class="ui-list"').replace(/class="hz-item"/g, 'class="ui-card hz-item"'))
edit('pages/hazard/form/form.wxml', c => c
  .replace(/class="opt-grid cols-3"/g, 'class="ui-opt-grid"')
  .replace(/class="opt \{\{category === item \? 'on' : ''\}\}"/g, 'class="ui-opt cols-3 {{category === item ? \'on\' : \'\'}}"')
  .replace(/class="opt-grid cols-2"/g, 'class="ui-opt-grid"')
  .replace(/class="opt /g, 'class="ui-opt cols-2 ')
  .replace(/class="ui-opt cols-2 small /g, 'class="ui-opt cols-4 ')
  .replace(/class="opt-grid cols-4"/g, 'class="ui-opt-grid"')
  .replace(/class="preview-list"/g, 'class="ui-photos preview-list"').replace(/class="preview-item"/g, 'class="ui-photo preview-item"')
  .replace(/class="counter"/g, 'class="ui-counter"'))
edit('pages/hazard/detail/detail.wxml', c => c
  .replace(/class="photos"/g, 'class="ui-photos"').replace(/class="photo"/g, 'class="ui-photo photo"')
  .replace(/class="muted-tip"/g, 'class="ui-muted-tip"')
  .replace(/class="review-bar"/g, 'class="ui-action-row review-bar"'))
edit('pages/hazard/assign/assign.wxml', c => c
  .replace(/class="cand-list"/g, 'class="cand-list ui-list"').replace(/class="cand /g, 'class="cand ui-opt '))
edit('pages/hazard/rectify/rectify.wxml', c => c)
