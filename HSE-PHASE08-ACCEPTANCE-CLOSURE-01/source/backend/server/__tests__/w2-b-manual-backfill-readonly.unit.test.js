'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const scripts = [
  { rel: 'scripts/backfillEmployeeId.cjs', label: 'backfillEmployeeId' },
  { rel: 'scripts/_accidents/backfill_party.js', label: 'backfill_party' },
  { rel: 'scripts/_reimport_june.js', label: 'reimport_june' },
  { rel: 'scripts/reconcile-grid-level.js', label: 'reconcile-grid' },
];

function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

describe('W2-B22 人工回填/对账脚本强制只读（静态守卫）', () => {
  for (const s of scripts) {
    test(`${s.label}：无可执行写库语句、无默认库名 safety_dashboard、第一条会话查询固定只读`, () => {
      const src = fs.readFileSync(path.join(ROOT, s.rel), 'utf8');
      const code = stripComments(src);
      expect(code).not.toContain('safety_dashboard');
      expect(/\bUPDATE\b|\bDELETE\b|\bINSERT\b|\bCREATE\b|\bALTER\b|\bTRUNCATE\b/.test(code)).toBe(false);
      expect(code).toContain("await client.query('SET default_transaction_read_only = on')");
      expect(code).toMatch(/if \(!dbName \|\| !\/\^test_w2prep_b_\/\.test\(String\(dbName\)\)\)/);
      expect(code).toContain('database: dbName');
    });
  }

  test('backfillEmployeeId：仅保留只读诊断 SELECT，无 backfill_log DDL/INSERT 与名称回填写回', () => {
    const src = fs.readFileSync(path.join(ROOT, 'scripts/backfillEmployeeId.cjs'), 'utf8');
    expect(src).toContain('禁止批量改写历史 employee_id/violator_id/checker_id/fixer_id/handler_id/responsible_person_id');
    expect(src).not.toMatch(/UPDATE\s+["'`$]|\bSET\s+["']?employee_id/i);
    expect(src).not.toContain('CREATE TABLE');
    expect(src).not.toContain('INSERT INTO');
  });

  test('backfill_party：删除按姓名推断后的 UPDATE，仅输出候选/歧义', () => {
    const src = fs.readFileSync(path.join(ROOT, 'scripts/_accidents/backfill_party.js'), 'utf8');
    expect(src).not.toMatch(/UPDATE\s+accidents/i);
    expect(src).toContain('重名歧义');
    expect(src).toContain('--dry-run');
  });

  test('reimport_june：删除姓名映射与 DELETE/INSERT，仅输出当月只读摘要', () => {
    const src = fs.readFileSync(path.join(ROOT, 'scripts/_reimport_june.js'), 'utf8');
    expect(src).not.toContain('XLSX');
    expect(src).not.toMatch(/name\s*=\s*ANY/i);
    expect(src).not.toMatch(/DELETE\s+FROM/i);
    expect(src).not.toMatch(/INSERT\s+INTO/i);
    expect(src).toContain('因无显式 trainer_id 外键、禁止按姓名重建讲师月度汇总');
  });

  test('reconcile-grid-level：删除回写 grid_level/position 的 UPDATE', () => {
    const src = fs.readFileSync(path.join(ROOT, 'scripts/reconcile-grid-level.js'), 'utf8');
    expect(src).not.toMatch(/UPDATE\s+grid_inspection_records/i);
    expect(src).toContain('需人工复核');
    expect(src).toContain('本工具永久只读');
  });
});