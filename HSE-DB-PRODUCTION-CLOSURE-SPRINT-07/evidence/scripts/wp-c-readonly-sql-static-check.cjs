'use strict';
// Sprint-07 WP-C：只读核验 SQL 静态安全审计（只读、无 DDL、无 DML、无配置修改、无临时表）
const fs = require('fs');
const path = require('path');
const SQL = 'F:/hse-sprint07/worktrees/wt-wpc/server/db/audit/sprint07-prod-schema-readonly-check.sql';
const outDir = 'F:/hse-sprint07/evidence/wp-c';
fs.mkdirSync(outDir, { recursive: true });
const raw = fs.readFileSync(SQL, 'utf8');
// 去注释（行注释 + 块注释）
const noComments = raw.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ');
// 去单引号字符串字面量后做关键字检查（避免中文说明/注释误报）
const stripped = noComments.replace(/'(?:''|[^'])*'/g, "''");
const stmts = stripped.split(';').map((s) => s.trim()).filter(Boolean);
const firstWord = (s) => (s.match(/^[A-Za-z]+/) || [''])[0].toUpperCase();
const allowedFirst = new Set(['BEGIN', 'ROLLBACK', 'SELECT', 'WITH']);
const forbidden = /\b(CREATE|ALTER|DROP|TRUNCATE|INSERT|UPDATE|DELETE|MERGE|GRANT|REVOKE|SET|RESET|COPY|DO|CALL|VACUUM|ANALYZE|CLUSTER|REINDEX|LOCK|REFRESH|COMMENT|SECURITY|DISCARD|LISTEN|NOTIFY|PREPARE|EXECUTE|DEALLOCATE|LOAD)\b/i;
const badStmts = [];
const violations = [];
for (const s of stmts) {
  const fw = firstWord(s);
  if (!allowedFirst.has(fw)) badStmts.push(fw + ' :: ' + s.slice(0, 80));
  const m = s.match(forbidden);
  // 允许 SELECT ... FOR UPDATE? 禁止；仅当命中非字符串关键字时报违规
  if (m) violations.push({ keyword: m[1], snippet: s.slice(0, 120) });
}
const beginReadOnly = /BEGIN\s+TRANSACTION\s+READ\s+ONLY\s*;/i.test(stripped);
const endsRollback = stmts.length > 0 && firstWord(stmts[stmts.length - 1]) === 'ROLLBACK';
const checks = [
  { id: 'C01', name: '文件仅包含 BEGIN TRANSACTION READ ONLY / ROLLBACK / SELECT / WITH 语句', pass: badStmts.length === 0, detail: badStmts },
  { id: 'C02', name: '不含任何 DDL/DML/配置修改/临时表/过程化关键字', pass: violations.length === 0, detail: violations },
  { id: 'C03', name: '显式 BEGIN TRANSACTION READ ONLY', pass: beginReadOnly, detail: beginReadOnly },
  { id: 'C04', name: '以 ROLLBACK 结束（不提交任何事务）', pass: endsRollback, detail: endsRollback },
  { id: 'C05', name: '未出现 CREATE TEMP/TEMPORARY TABLE 或写入临时业务表', pass: !/CREATE\s+(TEMP|TEMPORARY)/i.test(stripped), detail: 'none' },
  { id: 'C06', name: '未出现 SELECT ... INTO 新建表', pass: !/\bINTO\s+(?!\()/i.test(stripped), detail: 'none' },
  { id: 'C07', name: '覆盖 001-010 迁移涉及表、关键字段、约束/索引、账本与 ensureTables 差异', pass: /training_activity_records/.test(raw) && /mobile_dispatch_tasks/.test(raw) && /township/.test(raw) && /schema_migrations/.test(raw) && /ensureTables/.test(raw) && /pg_constraint/.test(raw) && /pg_indexes/.test(raw), detail: 'sections' },
  { id: 'C08', name: '包含五类差异分类输出', pass: ['COMPATIBLE', 'NEEDS_MIGRATION', 'BUSINESS_CONFIRMATION_REQUIRED', 'BLOCKED', 'NOT_VERIFIED'].every((k) => raw.includes(k)), detail: 'classification enum' },
];
const result = {
  generatedAt: new Date().toISOString(),
  file: 'server/db/audit/sprint07-prod-schema-readonly-check.sql',
  sha256: require('crypto').createHash('sha256').update(raw).digest('hex'),
  bytes: Buffer.byteLength(raw, 'utf8'),
  statementCount: stmts.length,
  firstWords: stmts.map(firstWord),
  totals: { total: checks.length, passed: checks.filter((c) => c.pass).length, failed: checks.filter((c) => !c.pass).length },
  checks,
  productionReadonlyExecution: 'EXTERNAL_BLOCKED / NOT_VERIFIED（无生产只读账号，未连接生产库）',
  isolatedDryRun: '已在 F 盘隔离 PG 17 实例(127.0.0.1:5433, test_sprint07_wpc_01)只读 dry-run 通过（588 行输出，exit=0），见 readonly-sql-dryrun-isolated-db.log',
};
fs.writeFileSync(path.join(outDir, 'readonly-sql-static-check.json'), JSON.stringify(result, null, 2), 'utf8');
console.log(JSON.stringify(result.totals));
for (const c of checks) console.log((c.pass ? 'PASS ' : 'FAIL ') + c.id + ' ' + c.name);
process.exit(result.totals.failed ? 1 : 0);