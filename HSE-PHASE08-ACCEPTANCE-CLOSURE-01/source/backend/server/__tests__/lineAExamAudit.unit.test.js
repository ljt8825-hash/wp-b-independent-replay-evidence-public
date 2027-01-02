/**
 * A 线 · 考试结果审计修复单测（ACCEPTANCE-02）
 *
 * 覆盖的基线缺陷：
 *   1. updateExamResult 在 UPDATE 时执行 `set('created_by_id', 当前操作人)`，
 *      任何一次「改分数」都会把原始创建人覆盖成最后修改人 → 创建人信息永久丢失。
 *   2. assessment_records 现有结构没有 updated_by* 列，更新人与删除人完全无留痕。
 *
 * 处理口径（不执行生产 DDL）：
 *   - 创建人只写一次，更新/删除绝不改写；
 *   - 更新人/删除人写入既有权威审计表 sys_operation_log（routes/audit.auditLog）；
 *   - 需要独立字段的结构方案作为待授权事项登记，不擅自建列。
 *
 * 全部 mock config/db.pool.query，零真实连接。
 */
jest.mock('../config/db', () => {
  const mockQuery = jest.fn().mockResolvedValue({ rows: [], rowCount: 0 });
  return {
    __esModule: true,
    pool: { query: mockQuery, connect: jest.fn() },
    isConnected: jest.fn(() => true),
    testConnection: jest.fn(),
  };
});

const { pool } = require('../config/db');
const svc = require('../services/examService');

const CREATOR = { id: 41, username: 'qa_creator' };
const EDITOR = { id: 88, username: 'qa_editor' };

const EXISTING_ROW = {
  id: '900',
  assessment_no: 'EXAM-A1',
  assessment_title: 'A1-消防理论',
  score: '70.00',
  pass_score: '60',
  is_pass: true,
  status: 'completed',
  created_by_id: '41',
  dept_id: '10',
  is_deleted: false,
};

const sqls = () => pool.query.mock.calls.map((c) => String(c[0]));
const auditCalls = () =>
  pool.query.mock.calls.filter((c) => /INSERT INTO sys_operation_log/i.test(String(c[0])));

beforeEach(() => {
  pool.query.mockReset();
  pool.query.mockResolvedValue({ rows: [], rowCount: 0 });
});

describe('A1-1 创建人只在创建时写入', () => {
  test('创建时 created_by_id 取服务端操作人，不取请求体', async () => {
    pool.query.mockResolvedValueOnce({
      rows: [{ ...EXISTING_ROW, id: '901', created_by_id: '41' }],
    });
    const r = await svc.createExamResult(
      { assessment_title: 'A1-新成绩', score: 80, created_by_id: 9999 },
      CREATOR,
    );
    expect(r.error).toBeUndefined();
    const insert = pool.query.mock.calls.find((c) => /INSERT INTO assessment_records/i.test(String(c[0])));
    expect(insert).toBeTruthy();
    // 最后一个参数是 created_by_id
    expect(insert[1][insert[1].length - 1]).toBe(41);
    expect(insert[1]).not.toContain(9999);
  });

  test('创建成功写审计（action=create，含 createdById）', async () => {
    pool.query.mockResolvedValueOnce({ rows: [{ ...EXISTING_ROW, id: '902' }] });
    await svc.createExamResult({ assessment_title: 'A1-审计' }, CREATOR);
    const audits = auditCalls();
    expect(audits.length).toBe(1);
    expect(audits[0][1][0]).toBe(41); // user_id
    expect(audits[0][1][2]).toBe('create'); // action
    expect(String(audits[0][1][8])).toContain('"createdById":41');
  });
});

describe('A1-2 修改成绩不覆盖创建人', () => {
  test('UPDATE 语句不含 created_by_id', async () => {
    pool.query.mockResolvedValueOnce({ rows: [EXISTING_ROW] }); // SELECT current
    pool.query.mockResolvedValueOnce({ rows: [{ ...EXISTING_ROW, score: '95.00' }] }); // UPDATE
    const r = await svc.updateExamResult(900, { score: 95 }, EDITOR);
    expect(r.error).toBeUndefined();
    const update = pool.query.mock.calls.find((c) => /^\s*UPDATE assessment_records/i.test(String(c[0])));
    expect(update).toBeTruthy();
    const sql = String(update[0]);
    expect(sql).not.toMatch(/created_by_id/);
    expect(sql).toMatch(/updated_at/);
    // 参数里不应出现编辑人 id（否则可能被写成 created_by_id）
    expect(update[1]).not.toContain(88);
  });

  test('返回行的 created_by_id 仍是原始创建人', async () => {
    pool.query.mockResolvedValueOnce({ rows: [EXISTING_ROW] });
    pool.query.mockResolvedValueOnce({ rows: [{ ...EXISTING_ROW, score: '95.00', created_by_id: '41' }] });
    const r = await svc.updateExamResult(900, { score: 95 }, EDITOR);
    expect(r.row.created_by_id).toBe(41);
  });

  test('更新人写入 sys_operation_log：含 updatedById 与 creatorPreserved=true', async () => {
    pool.query.mockResolvedValueOnce({ rows: [EXISTING_ROW] });
    pool.query.mockResolvedValueOnce({ rows: [{ ...EXISTING_ROW, score: '95.00' }] });
    await svc.updateExamResult(900, { score: 95 }, EDITOR);
    const audits = auditCalls();
    expect(audits.length).toBe(1);
    const params = audits[0][1];
    expect(params[0]).toBe(88); // user_id = 操作人
    expect(params[1]).toBe('qa_editor');
    expect(params[2]).toBe('update');
    const detail = JSON.parse(params[8]);
    expect(detail.updatedById).toBe(88);
    expect(detail.creatorPreserved).toBe(true);
    expect(detail.createdById).toBe(41);
    expect(detail.changedFields).toContain('score');
  });

  test('创建人已被历史覆盖时如实标记 creatorPreserved=false（不美化）', async () => {
    pool.query.mockResolvedValueOnce({ rows: [EXISTING_ROW] });
    pool.query.mockResolvedValueOnce({ rows: [{ ...EXISTING_ROW, created_by_id: '88' }] });
    await svc.updateExamResult(900, { score: 95 }, EDITOR);
    const detail = JSON.parse(auditCalls()[0][1][8]);
    expect(detail.creatorPreserved).toBe(false);
  });

  test('更新失败（记录不存在）不产生审计记录', async () => {
    pool.query.mockResolvedValueOnce({ rows: [] });
    const r = await svc.updateExamResult(123456, { score: 60 }, EDITOR);
    expect(r.error).toBe(-2);
    expect(auditCalls().length).toBe(0);
  });

  test('无法校验的入参（分数为负）不产生审计记录', async () => {
    pool.query.mockResolvedValueOnce({ rows: [EXISTING_ROW] });
    const r = await svc.updateExamResult(900, { score: -5 }, EDITOR);
    expect(r.error).toBe(-3);
    expect(auditCalls().length).toBe(0);
  });
});

describe('A1-3 软删除留痕', () => {
  test('删除写审计：含 deletedById、softDelete=true、原创建人', async () => {
    pool.query.mockResolvedValueOnce({ rows: [{ id: '900', assessment_no: 'EXAM-A1', assessment_title: 'A1-消防理论', created_by_id: '41', dept_id: '10' }] });
    const r = await svc.deleteExamResult(900, EDITOR);
    expect(r.id).toBe(900);
    const audits = auditCalls();
    expect(audits.length).toBe(1);
    const params = audits[0][1];
    expect(params[0]).toBe(88);
    expect(params[2]).toBe('delete');
    const detail = JSON.parse(params[8]);
    expect(detail.deletedById).toBe(88);
    expect(detail.softDelete).toBe(true);
    expect(detail.createdById).toBe(41);
  });

  test('删除不存在记录不产生审计', async () => {
    pool.query.mockResolvedValueOnce({ rows: [] });
    const r = await svc.deleteExamResult(999999, EDITOR);
    expect(r.error).toBe(-2);
    expect(auditCalls().length).toBe(0);
  });
});

describe('A1-4 兼容性：仅传 userId 的历史调用不受影响', () => {
  test('updateExamResult(id, body, 7) 仍可工作且不覆盖创建人', async () => {
    pool.query.mockResolvedValueOnce({ rows: [EXISTING_ROW] });
    pool.query.mockResolvedValueOnce({ rows: [{ ...EXISTING_ROW, score: '66.00' }] });
    const r = await svc.updateExamResult(900, { score: 66 }, 7);
    expect(r.error).toBeUndefined();
    const update = pool.query.mock.calls.find((c) => /^\s*UPDATE assessment_records/i.test(String(c[0])));
    expect(String(update[0])).not.toMatch(/created_by_id/);
    const audit = auditCalls()[0];
    expect(audit[1][0]).toBe(7);
    expect(audit[1][1]).toBe('unknown'); // 无 username 时保持既有 auditLog 默认值
  });
});
