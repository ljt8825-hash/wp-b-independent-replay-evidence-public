#!/usr/bin/env node
'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

function audit(rootDir) {
  const files = [];
  function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (['node_modules', '.git', 'dist', 'coverage'].includes(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile() && (e.name === 'Dockerfile' || e.name.startsWith('Dockerfile.'))) files.push(full);
    }
  }
  walk(rootDir);
  const dockerfiles = files.sort().map((full) => {
    const rel = path.relative(rootDir, full).replace(/\\/g, '/');
    const text = fs.readFileSync(full, 'utf8');
    const froms = [...text.matchAll(/^FROM\s+(\S+)/gm)].map((m) => m[1]);
    const nodeFroms = froms.filter((x) => /^node:/.test(x));
    return { path: rel, froms, all_node_bases_24: nodeFroms.length > 0 && nodeFroms.every((x) => /^node:24(?:[-.]|$)/.test(x)), has_healthcheck: /^HEALTHCHECK\s/m.test(text), has_user: /^USER\s/m.test(text) };
  });
  const probe = ['docker', 'podman', 'nerdctl'].map((bin) => ({ bin, available: spawnSync(bin, ['--version'], { encoding: 'utf8' }).status === 0 }));
  return { schema: 'hse.docker-preprod-audit.v1', node_target: 24, container_runtime_available: probe.some((p) => p.available), runtimes: probe, dockerfiles, node24_all: dockerfiles.length > 0 && dockerfiles.every((d) => d.all_node_bases_24), container_build_executed: false, container_run_executed: false, status: 'EXTERNAL_BLOCKED' };
}
if (require.main === module) {
  const a = process.argv.slice(2); const ri = a.indexOf('--root'); const oi = a.indexOf('--out');
  const root = ri >= 0 ? path.resolve(a[ri + 1]) : path.resolve(__dirname, '..', '..');
  const r = audit(root); const t = JSON.stringify(r, null, 2) + '\n';
  if (oi >= 0) { fs.mkdirSync(path.dirname(path.resolve(a[oi + 1])), { recursive: true }); fs.writeFileSync(path.resolve(a[oi + 1]), t, 'utf8'); }
  process.stdout.write(t);
  process.exit(r.node24_all && r.container_runtime_available ? 0 : 2);
}
module.exports = { audit };