/**
 * 事故管理 FIX-01 单元测试（A-FIX-01/03，静态 + mock，不连库）
 *  - 运行时 DDL 已移除（源码静态断言）
 *  - 结构只读校验：缺表/缺列 → SCHEMA_NOT_READY 描述符；齐全 → null
 *  - formatRow 年度以 accident_date 为准
 */
const fs = require('fs');
const path = require('path');

describe('A-FIX-01 运行时 DDL 移除', () => {
  const source = fs.readFileSync(path.join(__dirname, '../services/accidentService.js'), 'utf8');

  test('业务服务中不存在 CREATE TABLE / ALTER TABLE / 启动建表 IIFE', () => {
    expect(source).not.toMatch(/CREATE\s+TABLE/i);
    expect(source).not.toMatch(/ALTER\s+TABLE/i);
    expect(source).not.toMatch(/DROP\s+TABLE/i);
    expect(source).not.toMatch(/ensureTablesOnStartup/);
    expect(source).not.toMatch(/ensureTables\s*\(/);
  });

  test('结构校验只读 information_schema', () => {
    expect(source).toContain('information_schema.columns');
    expect(source).toContain('schema-not-ready');
  });
});

describe('A-FIX-01/03 requireSchema + formatRow', () => {
  beforeEach(() => {
    jest.resetModules();
  });

  test('缺表/缺列返回 schema-not-ready 描述符并列出缺口', async () => {
    jest.doMock('../config/db', () => ({
      pool: {
        query: jest.fn().mockResolvedValue({
          rows: [
            // accidents 只给一项，其余列全部缺失；其他表完全缺失
            { table_name: 'accidents', column_name: 'investigator' },
          ],
        }),
        connect: jest.fn(),
      },
      isConnected: jest.fn(() => true),
    }));
    const svc = require('../services/accidentService');
    const gate = await svc.requireSchema();
    expect(gate.__t).toBe('schema-not-ready');
    expect(gate.missingTables).toEqual(
      expect.arrayContaining(['accident_attachments', 'accident_versions', 'accident_rectifications']),
    );
    expect(gate.missingColumns).toEqual(
      expect.arrayContaining(['accidents.investigation_process']),
    );
    expect(gate.missingColumns.some((c) => c.startsWith('accident_rectifications.'))).toBe(false);
  });

  test('表/列齐全时返回 null（就绪）', async () => {
    const rows = [];
    ['accident_attachments', 'accident_versions'].forEach((t) => rows.push({ table_name: t, column_name: 'id' }));
    rows.push({ table_name: 'accidents', column_name: 'investigator' });
    rows.push({ table_name: 'accidents', column_name: 'investigation_process' });
    rows.push({ table_name: 'accidents', column_name: 'accident_category' });
    ['implement_note', 'submitted_at', 'verified_by', 'verify_note', 'verified_at'].forEach((c) =>
      rows.push({ table_name: 'accident_rectifications', column_name: c }));
    // 其余 accidents 必需列
    [
      'rectification_deadline_days', 'related_hazard_id', 'related_emergency_id', 'casualties',
      'injuries', 'vehicle_id', 'accident_no', 'involved_person_role', 'responsibility_team_id',
      'responsibility_team', 'accident_nature', 'accident_nature_level3', 'party_dept',
      'party_dept_id', 'party_supervisor', 'party_supervisor_id', 'report_group',
    ].forEach((c) => rows.push({ table_name: 'accidents', column_name: c }));

    jest.doMock('../config/db', () => ({
      pool: { query: jest.fn().mockResolvedValue({ rows }), connect: jest.fn() },
      isConnected: jest.fn(() => true),
    }));
    const svc = require('../services/accidentService');
    await expect(svc.requireSchema()).resolves.toBeNull();
  });

  test('formatRow 年度以 accident_date 为准（历史 year 列不覆盖）', () => {
    const svc = require('../services/accidentService');
    const formatted = svc.formatRow({
      id: 1,
      accident_date: '2024-06-15',
      year: 1999,
      month: 1,
      description: 'x',
      status: 'reported',
      accident_type: '交通',
      level: '一般',
    });
    expect(formatted.year).toBe(2024);
  });
});
