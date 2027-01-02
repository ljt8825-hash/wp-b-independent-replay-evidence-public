#!/usr/bin/env node
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cp = require('child_process');
const EV = 'G:/hse-dashboard/HSE-PHASE08-ACCEPTANCE-CLOSURE-01';
function git(cwd, args) { return cp.execFileSync('git', args, { cwd, encoding: 'utf8' }).trim(); }
function walk(root, dir = root, acc = []) {
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    const st = fs.statSync(p);
    if (st.isDirectory()) walk(root, p, acc);
    else acc.push({ abs: p, rel: path.relative(root, p).replace(/\\/g, '/') });
  }
  return acc;
}
function sha256(file) { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }
function manifest({ label, repository, branch, commit, parent, tree, root, prefix }) {
  const files = walk(root).sort((a, b) => a.rel.localeCompare(b.rel)).map(({ abs, rel }) => ({
    path: (prefix || '') + rel,
    size: fs.statSync(abs).size,
    sha256: sha256(abs),
  }));
  return {
    manifestVersion: 1,
    repository,
    branch,
    commit,
    parent,
    tree,
    exportedAt: new Date().toISOString(),
    sourceScope: label,
    fileCount: files.length,
    totalBytes: files.reduce((s, x) => s + x.size, 0),
    files,
  };
}
const fe = 'G:/hse-dashboard/.worktrees/miniprogram-1-phase08-acceptance-closure-01';
const be = 'G:/hse-dashboard/.worktrees/server-phase08-acceptance-closure-01';
const feManifest = manifest({
  label: '完整 Git 跟踪工作树（158 文件），与 HEAD 17ff3f4dcb5d62cf2991ad3441395efea506edc8 一致',
  repository: 'local-hse-miniprogram (git worktree; remote 未配置)',
  branch: git(fe, ['rev-parse', '--abbrev-ref', 'HEAD']),
  commit: git(fe, ['rev-parse', 'HEAD']),
  parent: git(fe, ['rev-parse', 'HEAD^']),
  tree: git(fe, ['rev-parse', 'HEAD^{tree}']),
  root: path.join(EV, 'source/frontend'),
});
const beManifest = manifest({
  label: '后端 server/ 目录完整 Git 跟踪源码（1631 文件）；仓库为 ljt8825-hash/HSE',
  repository: 'https://github.com/ljt8825-hash/HSE.git',
  branch: git(be, ['rev-parse', '--abbrev-ref', 'HEAD']),
  commit: git(be, ['rev-parse', 'HEAD']),
  parent: git(be, ['rev-parse', 'HEAD^']),
  tree: git(be, ['rev-parse', 'HEAD^{tree}']),
  root: path.join(EV, 'source/backend'),
});
fs.writeFileSync(path.join(EV, 'FRONTEND-SOURCE-MANIFEST.json'), JSON.stringify(feManifest, null, 2));
fs.writeFileSync(path.join(EV, 'BACKEND-SOURCE-MANIFEST.json'), JSON.stringify(beManifest, null, 2));
console.log('frontend', feManifest.fileCount, feManifest.totalBytes, feManifest.commit);
console.log('backend', beManifest.fileCount, beManifest.totalBytes, beManifest.commit);
