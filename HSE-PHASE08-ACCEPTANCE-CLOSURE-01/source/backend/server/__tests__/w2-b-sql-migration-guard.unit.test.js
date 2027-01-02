'use strict';

const fs = require('fs');
const path = require('path');

const SQL_DIR = path.join(__dirname, '..', 'sql');
const v68 = fs.readFileSync(path.join(SQL_DIR, 'hse_employee_master_v68_extension.sql'), 'utf8');
const sprint = fs.readFileSync(path.join(SQL_DIR, 'sprint_ledger_trainer_summary_migration.sql'), 'utf8');

function stripSqlComments(sql) {
  return sql.replace(/\/\*[\s\S]*?\*\//g, '').replace(/--[^\n]*/g, '');
}

describe('W2-B21 迁移 SQL 姓名批量回填停用（静态守卫）', () => {
  test('v68：4 个 DO 块 8 条 L3/L4 姓名回填 UPDATE 已改为只读 SELECT COUNT INTO 统计', () => {
    const countSelects = v68.match(/SELECT COUNT\([hap]\.id\) INTO v_l[34][\s\S]*?;/g) || [];
    expect(countSelects).toHaveLength(8);
    expect((v68.match(/L3\/L4 仅候选计数（按身份红线已停用 UPDATE，不批量回填）/g) || [])).toHaveLength(4);
    // L1/L2 既有段保留：每表仍有 2 条 UPDATE（工号 LIKE / 括号数字 ID，非姓名）
    expect((v68.match(/GET DIAGNOSTICS v_l1 = ROW_COUNT;/g) || [])).toHaveLength(4);
    expect((v68.match(/GET DIAGNOSTICS v_l2 = ROW_COUNT;/g) || [])).toHaveLength(4);
    expect((v68.match(/GET DIAGNOSTICS v_l3 = ROW_COUNT;/g) || []).length).toBe(0);
    expect((v68.match(/GET DIAGNOSTICS v_l4 = ROW_COUNT;/g) || []).length).toBe(0);
  });

  test('v68：任何 UPDATE 块中不存在 SET *_id = ... 与姓名谓词 e.name = 的组合', () => {
    const statements = stripSqlComments(v68).match(/^\s*UPDATE\b[\s\S]*?;/gim) || [];
    expect(statements.length).toBe(8);
    for (const st of statements) {
      const setsId = /\bSET\s+[a-z_]*_id\s*=/i.test(st);
      const namePred = /\be\.name\s*=/i.test(st) || /\bTRIM\([^)]*name/i.test(st);
      expect(setsId && namePred).toBe(false);
    }
  });

  test('sprint_ledger：UPDATE training_records / SET trainer_id 已移除，索引与视图原样保留', () => {
    const plain = stripSqlComments(sprint);
    expect(plain).not.toMatch(/\bUPDATE\s+training_records\b/i);
    expect(plain).not.toMatch(/SET\s+trainer_id\s*=/i);
    expect(plain).not.toMatch(/e\.name\s*=\s*tr2\.trainer/i);
    expect(plain).toContain('CREATE INDEX IF NOT EXISTS idx_training_records_trainer');
    expect(plain).toContain('CREATE OR REPLACE VIEW v_training_personnel AS');
  });

  test('两文件均无安全伪默认库或写回语句残留（注释剥离后）', () => {
    for (const sql of [v68, sprint]) {
      const plain = stripSqlComments(sql);
      expect(plain).not.toContain('safety_dashboard');
    }
  });
});