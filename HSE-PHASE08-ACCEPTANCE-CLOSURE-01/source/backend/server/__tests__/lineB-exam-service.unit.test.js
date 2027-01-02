/**
 * LINE B · 考试结果独立存储服务单测（examService）
 *
 * 断言真实 SQL 契约：
 *  - 写入/读取/统计/删除全部落在 assessment_records（不是 training_records）
 *  - 与培训记录仅通过 training_record_id 左连接展示，不混存
 *  - 软删过滤、BIGINT/NUMERIC 归一、pass 分数判定、fail-closed
 * 全部 mock config/db.pool.query，零真实连接。
 */
jest.mock('../config/db', () => {
  const mockQuery = jest.fn().mockResolvedValue({ rows: [], rowCount: 0 });
  return {
    pool: { query: mockQuery, connect: jest.fn() },
    isConnected: jest.fn(() => true),
    testConnection: jest.fn(),
  };
});

const { pool, isConnected } = require('../config/db');
const svc = require('../services/examService');

beforeEach(() => {
  pool.query.mockReset();
  isConnected.mockReturnValue(true);
});

const sqls = () => pool.query.mock.calls.map((c) => String(c[0]));

describe('存储边界：考试结果独立于培训记录', () => {
  test('createExamResult 只写 assessment_records，并按分数计算 is_pass', async () => {
    pool.query.mockResolvedValueOnce({
      rows: [{ id: '77', assessment_title: 'B-消防理论考试', score: '85.50', pass_score: '60', is_pass: true, training_record_id: '12' }],
    });
    const r = await svc.createExamResult({
      assessment_title: 'B-消防理论考试',
      training_record_id: 12,
      score: 85.5,
      pass_score: 60,
      employee_id: 1001,
    }, 9);
    expect(r.error).toBeUndefined();
    expect(r.row.id).toBe(77);
    expect(r.row.score).toBe(85.5);
    expect(r.row.training_record_id).toBe(12);
    const insert = sqls().find((s) => s.includes('INSERT INTO'));
    expect(insert).toContain('INSERT INTO assessment_records');
    expect(insert).not.toContain('training_records');
    expect(insert).toContain('training_record_id');
    expect(insert).toContain('score');
    expect(insert).toContain('pass_score');
    expect(insert).toContain('is_pass');
    const params = pool.query.mock.calls[0][1];
    expect(params).toContain(true); // 计算出的 is_pass 进入参数
    expect(params[params.length - 1]).toBe(9); // created_by_id
  });

  test('listExamResults 从 assessment_records 读取，仅左连接 training_records 展示，不混存', async () => {
    pool.query
      .mockResolvedValueOnce({ rows: [{ total: '1' }] })
      .mockResolvedValueOnce({
        rows: [{
          id: '77', assessment_title: 'B-消防理论考试', training_record_id: '12',
          training_record_name: 'B-培训记录', score: '85.50', is_pass: true, retake_count: '0',
        }],
      });
    const r = await svc.listExamResults({ employee_id: 1001, page: 1, pageSize: 10 });
    expect(r.total).toBe(1);
    expect(r.rows[0]).toMatchObject({
      id: 77, score: 85.5, training_record_id: 12, training_record_name: 'B-培训记录',
    });
    const listSql = sqls().find((s) => s.includes('LEFT JOIN training_records'));
    expect(listSql).toContain('FROM assessment_records ar');
    expect(listSql).toContain('ar.is_deleted = false');
    expect(listSql).toContain('tr.is_deleted = false');
    expect(listSql).toContain('LIMIT');
    expect(listSql).toContain('OFFSET');
    expect(sqls().every((s) => !s.includes('UPDATE training_records'))).toBe(true);
  });

  test('listExamResultsByTrainingRecord 以 training_record_id 关联且带软删过滤', async () => {
    pool.query.mockResolvedValueOnce({ rows: [{ id: '78', training_record_id: '12', is_pass: false }] });
    const r = await svc.listExamResultsByTrainingRecord(12);
    expect(r.rows[0].id).toBe(78);
    expect(sqls()[0]).toContain('FROM assessment_records');
    expect(sqls()[0]).toContain('training_record_id = $1');
    expect(sqls()[0]).toContain('is_deleted = false');
    expect(pool.query.mock.calls[0][1]).toEqual([12]);
  });

  test('无效培训记录 ID 返回 -3 且不落 SQL', async () => {
    const r = await svc.listExamResultsByTrainingRecord('abc');
    expect(r.error).toBe(-3);
    expect(pool.query).not.toHaveBeenCalled();
  });
});

describe('考试结果 CRUD 与统计真实 SQL', () => {
  test('getExamResult 缺口返回 -2，命中返回归一行', async () => {
    pool.query.mockResolvedValueOnce({ rows: [] });
    expect((await svc.getExamResult(999)).error).toBe(-2);
    pool.query.mockResolvedValueOnce({ rows: [{ id: '77', score: '90.00', pass_score: '60', is_pass: true }] });
    expect((await svc.getExamResult(77)).row.score).toBe(90);
    expect(sqls()[1]).toContain('ar.id = $1 AND ar.is_deleted = false');
  });

  test('updateExamResult 修改分数时重算 is_pass', async () => {
    pool.query
      .mockResolvedValueOnce({ rows: [{ id: '77', score: '50', pass_score: '60', is_pass: false }] }) // 当前值
      .mockResolvedValueOnce({ rows: [{ id: '77', score: '88', pass_score: '60', is_pass: true }] }); // 更新
    const r = await svc.updateExamResult(77, { score: 88 }, 9);
    expect(r.row.is_pass).toBe(true);
    const update = sqls()[1];
    expect(update).toContain('UPDATE assessment_records');
    expect(update).toContain('is_pass = $');
    expect(update).toContain('WHERE id = $');
  });

  test('deleteExamResult 为软删（is_deleted = true），不物理删除', async () => {
    pool.query.mockResolvedValueOnce({ rows: [{ id: '77' }] });
    const r = await svc.deleteExamResult(77);
    expect(r).toEqual({ id: 77 });
    expect(sqls()[0]).toContain('UPDATE assessment_records SET is_deleted = true');
    expect(sqls()[0]).not.toContain('DELETE FROM');
  });

  test('getExamStats 只在 assessment_records 上统计并计算合格率', async () => {
    pool.query.mockResolvedValueOnce({ rows: [{ total: '4', passed: '3', failed: '1', avg_score: '82.50' }] });
    const r = await svc.getExamStats({ assessment_type: 'theory' });
    expect(r).toEqual({ total: 4, passed: 3, failed: 1, passRate: 75, avgScore: 82.5 });
    expect(sqls()[0]).toContain('FROM assessment_records');
    expect(sqls()[0]).toContain('is_deleted = false');
  });

  test('无 DB 连接时 fail-closed，不返回伪造空数据', async () => {
    isConnected.mockReturnValue(false);
    await expect(svc.listExamResults()).rejects.toThrow('数据库未连接');
    await expect(svc.createExamResult({ assessment_title: 'x' })).rejects.toThrow('数据库未连接');
    expect(pool.query).not.toHaveBeenCalled();
  });

  test('缺少必填标题/非法枚举在写库前拒绝', async () => {
    expect((await svc.createExamResult({})).error).toBe(-3);
    expect((await svc.createExamResult({ assessment_title: 'x', assessment_type: 'bogus' })).error).toBe(-3);
    expect((await svc.createExamResult({ assessment_title: 'x', score: -1 })).error).toBe(-3);
    expect(pool.query).not.toHaveBeenCalled();
  });
});
