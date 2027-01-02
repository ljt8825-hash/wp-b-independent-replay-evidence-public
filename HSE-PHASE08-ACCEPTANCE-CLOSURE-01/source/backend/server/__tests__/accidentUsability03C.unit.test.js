/**
 * 事故业务操作闭环 — USABILITY-03 C 线单元测试（mock DB，不连库）
 *
 * 覆盖本次补齐的真实操作缺口：
 *  1. /stats 旧版统计补齐 accident_rectifications 真实聚合（整改待验证卡片不再恒为 '-'）
 *  2. 结构化调查记录 修改/删除 端点的入参校验（不触达数据库）
 *  3. 调查完整性守卫仍以结构化台账为权威（保持 FIX-01 口径，不做任何弱化）
 */
jest.mock('../config/db', () => ({
  pool: { query: jest.fn(), connect: jest.fn() },
  isConnected: jest.fn(() => true),
}));

const db = require('../config/db');
const service = require('../services/accidentService');

function schemaRows() {
  const rows = [];
  ['accidents', 'accident_attachments', 'accident_versions', 'accident_rectifications']
    .forEach((t) => rows.push({ table_name: t, column_name: 'id' }));
  Object.entries(service.REQUIRED_SCHEMA.columns).forEach(([table, cols]) => {
    cols.forEach((c) => rows.push({ table_name: table, column_name: c }));
  });
  return rows;
}

function mockStatsQueries() {
  db.pool.query.mockImplementation(async (sql) => {
    const s = String(sql);
    if (s.includes('information_schema')) return { rows: schemaRows() };
    if (s.includes('COUNT(*)::int AS total FROM accidents')) return { rows: [{ total: 2 }] };
    if (s.includes('GROUP BY level')) return { rows: [{ level: '一般', count: 2 }] };
    if (s.includes('GROUP BY status')) {
      return { rows: [{ status: '处理中', count: 1 }, { status: '已结案', count: 1 }] };
    }
    if (s.includes('GROUP BY accident_type')) return { rows: [{ accident_type: '交通', count: 2 }] };
    if (s.includes('SUM(loss_amount)')) return { rows: [{ total_loss: 100, total_comp: 50 }] };
    if (s.includes('SUM(casualties)')) return { rows: [{ total_cas: 1, total_inj: 2 }] };
    if (s.includes('FROM accident_rectifications')) {
      return { rows: [{ status: '已通过', count: 1 }, { status: '待验证', count: 2 }] };
    }
    if (s.includes('SELECT accident_date, status, rectification_deadline_days')) return { rows: [] };
    return { rows: [] };
  });
}

describe('accidentStatsLegacy 整改措施统计（真实业务表聚合）', () => {
  beforeEach(() => {
    db.pool.query.mockReset();
    mockStatsQueries();
  });

  test('返回 rectification 分状态计数，与 /stats/all 同源', async () => {
    const r = await service.accidentStatsLegacy();
    expect(r.__t).toBe('json');
    expect(r.payload.rectification).toEqual({
      total: 3,
      pending: 0,
      submitted: 2,
      verified: 1,
      rejected: 0,
    });
    expect(r.payload.total).toBe(2);
    expect(r.payload.openCount).toBe(1);
    expect(r.payload.closedCount).toBe(1);
  });

  test('整改统计查询只聚合未删除事故下的未删除整改措施', async () => {
    await service.accidentStatsLegacy();
    const rectSql = db.pool.query.mock.calls
      .map((c) => String(c[0]))
      .find((s) => s.includes('FROM accident_rectifications'));
    expect(rectSql).toContain('a.is_deleted = false');
    expect(rectSql).toContain('r.is_deleted = false');
  });
});

describe('结构化调查记录 修改/删除 入参校验', () => {
  test('修改：非法事故ID → validation-error，不触达数据库', async () => {
    db.pool.query.mockReset();
    const r = await service.updateAccidentInvestigationRecord('abc', 1, { findings: 'x' });
    expect(r.__t).toBe('validation-error');
    expect(db.pool.query).not.toHaveBeenCalled();
  });

  test('修改：非法记录ID → validation-error', async () => {
    const r = await service.updateAccidentInvestigationRecord(1, 'abc', { findings: 'x' });
    expect(r.__t).toBe('validation-error');
  });

  test('修改：未提供任何字段 → validation-error', async () => {
    const r = await service.updateAccidentInvestigationRecord(1, 2, {});
    expect(r.__t).toBe('validation-error');
  });

  test('修改：调查负责人传空串 → validation-error（不得清空证据）', async () => {
    const r = await service.updateAccidentInvestigationRecord(1, 2, { investigator: '  ' });
    expect(r.__t).toBe('validation-error');
  });

  test('删除：非法ID → validation-error，不触达数据库', async () => {
    db.pool.query.mockReset();
    const r = await service.deleteAccidentInvestigationRecord('abc', 1);
    expect(r.__t).toBe('validation-error');
    expect(db.pool.query).not.toHaveBeenCalled();
  });
});

describe('FIX-01 调查完整性守卫口径保持', () => {
  test('存在结构化台账但无完整记录 → 不完整，不能以摘要绕过', () => {
    const assessment = service.assessInvestigationCompleteness(
      { investigator: '张三', investigation_process: '过程', cause_analysis: '原因' },
      [{ id: 1, investigator: '张三', investigate_date: '2026-12-01', process_detail: 'x', findings: '', conclusion: '' }],
    );
    expect(assessment.status).not.toBe('complete');
    expect(assessment.evidenceSource).toBe('structured');
    expect(assessment.reason).toContain('不能结案');
  });

  test('结构化台账存在完整记录 → complete；已删除记录不参与判定', () => {
    const assessment = service.assessInvestigationCompleteness(
      {},
      [
        { id: 1, investigator: '张三', investigate_date: '2026-12-01', process_detail: 'p', findings: 'f', conclusion: 'c', is_deleted: true },
        { id: 2, investigator: '李四', investigate_date: '2026-12-02', process_detail: 'p', findings: 'f', conclusion: 'c' },
      ],
    );
    expect(assessment.status).toBe('complete');
    expect(assessment.structured.total).toBe(1);
  });
});
