#!/usr/bin/env node
'use strict';

/**
 * 飞书多维表格写入入口静态盘点（只读）。
 * 目标：确保唯一允许的服务端业务写入者是 PG → Outbox → Worker → feishuBitableClient；
 * 旧 Cloudflare Worker、_scratch、tools、test 全部显式分类，生产切换前必须关闭/隔离旧 Worker。
 */
const fs = require('fs');
const path = require('path');

const WRITE_PATTERNS = [
  /\/open-apis\/bitable/i,
  /bitable\/v1\/apps/i,
  /records\/batch_create/i,
  /records\/batch_update/i,
  /records\/batch_delete/i,
];
const ALLOWED_PRODUCTION_WRITERS = ['server/services/feishuBitableClient.js'];
const LEGACY_RUNTIME_ENTRY = 'grid-mobile-cloudflare/worker/storage/feishuAdapter.js';
const EXTENSIONS = new Set(['.js', '.cjs', '.mjs', '.ts', '.ps1', '.sh']);

function walk(root, dir = root, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(root, full).replace(/\\/g, '/');
    if (entry.isDirectory()) {
      if (['node_modules', '.git', 'dist', 'coverage', '.worktrees'].includes(entry.name)) continue;
      walk(root, full, out);
    } else if (entry.isFile() && EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
      out.push({ full, rel });
    }
  }
  return out;
}

function classify(rel) {
  if (ALLOWED_PRODUCTION_WRITERS.includes(rel)) return 'allowed_production_outbox_writer';
  if (rel === LEGACY_RUNTIME_ENTRY) return 'legacy_runtime_direct_writer';
  if (rel.startsWith('grid-mobile-cloudflare/worker/test/') || rel.startsWith('server/__tests__/') || rel.startsWith('server/test/')) return 'test_only';
  if (rel.includes('/_scratch/') || rel.includes('/tools/') || rel.startsWith('tools/') || rel.startsWith('scripts/')) return 'development_tool_only';
  if (rel.startsWith('grid-mobile-cloudflare/')) return 'legacy_worker_other';
  return 'unclassified_runtime';
}

function audit(rootDir) {
  const findings = [];
  for (const file of walk(rootDir)) {
    const text = fs.readFileSync(file.full, 'utf8');
    const lines = text.split(/\r?\n/);
    const hits = [];
    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i].trim();
      if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue;
      if (WRITE_PATTERNS.some((re) => re.test(lines[i]))) hits.push({ line: i + 1, text: trimmed.slice(0, 240) });
    }
    if (!hits.length) continue;
    findings.push({ path: file.rel, category: classify(file.rel), hit_count: hits.length, hits: hits.slice(0, 12) });
  }
  findings.sort((a, b) => a.path.localeCompare(b.path));
  const counts = {};
  for (const f of findings) counts[f.category] = (counts[f.category] || 0) + 1;
  const unclassified = findings.filter((f) => f.category === 'unclassified_runtime');
  const legacyFull = path.join(rootDir, LEGACY_RUNTIME_ENTRY);
  const legacyText = fs.existsSync(legacyFull) ? fs.readFileSync(legacyFull, 'utf8') : '';
  const legacyWriteGuardPresent = /assertLegacyFeishuWriteEnabled\s*\(/.test(legacyText) && /LEGACY_FEISHU_WRITE_ENABLED/.test(legacyText);
  return {
    schema: 'hse.feishu-write-governance.v2',
    direction: 'PG -> Outbox -> Worker -> Feishu display replica (one-way)',
    allowed_production_writers: ALLOWED_PRODUCTION_WRITERS,
    legacy_runtime_entry: LEGACY_RUNTIME_ENTRY,
    legacy_write_guard_present: legacyWriteGuardPresent,
    legacy_write_default_state: legacyWriteGuardPresent ? 'DISABLED_FAIL_CLOSED_UNLESS_ENV_EXPLICIT_TRUE' : 'UNGUARDED',
    counts,
    finding_count: findings.length,
    unclassified_runtime_count: unclassified.length,
    production_ready: unclassified.length === 0 && !findings.some((f) => f.category === 'legacy_runtime_direct_writer'),
    cutover_blockers: [
      '旧 Cloudflare Worker 未授权下线/隔离前，其 grid-mobile-cloudflare/worker/storage/feishuAdapter.js 仍具备直接写飞书能力',
      '真实飞书测试应用未授权，限流/超时/权限失效联调未执行',
    ],
    findings,
  };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const rootArg = args.indexOf('--root');
  const outArg = args.indexOf('--out');
  const root = rootArg >= 0 ? path.resolve(args[rootArg + 1]) : path.resolve(__dirname, '..', '..');
  const report = audit(root);
  const text = JSON.stringify(report, null, 2) + '\n';
  if (outArg >= 0) {
    fs.mkdirSync(path.dirname(path.resolve(args[outArg + 1])), { recursive: true });
    fs.writeFileSync(path.resolve(args[outArg + 1]), text, 'utf8');
  }
  process.stdout.write(text);
  process.exit(report.unclassified_runtime_count === 0 ? 0 : 2);
}

module.exports = { audit, classify, ALLOWED_PRODUCTION_WRITERS, LEGACY_RUNTIME_ENTRY };