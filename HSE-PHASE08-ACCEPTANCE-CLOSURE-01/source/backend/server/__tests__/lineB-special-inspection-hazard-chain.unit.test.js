/**
 * LINE B · 专项检查问题→既有隐患链单测（inspectionCenterService）
 *
 * 断言真实 SQL 契约：
 *  - 检查记录写入 inspection_record；不合格且 is_hazard_detected 时写入 hazard_record
 *  - 隐患走既有 hazard_record 状态机（status='open'），未新建第二张问题表/第二套状态机
 *  - 三段写在同一个 BEGIN/COMMIT 事务中，失败 ROLLBACK，不留下中间态
 *  - 非法 task_id 在写库前 fail-closed
 * 全部 mock config/db，零真实连接。
 */
jest.mock('../config/db', () => {
  const mockQuery = jest.fn().mockResolvedValue({ rows: [], rowCount: 0 });
  const mockClient = {
    query: jest.fn().mockResolvedValue({ rows: [], rowCount: 0 }),
    release: jest.fn(),
  };
  return {
    pool: { query: mockQuery, connect: jest.fn(async () => mockClient) },
    isConnected: jest.fn(() => true),
    testConnection: jest.fn(),
    __mockClient: mockClient,
  };
});

const db = require('../config/db');
const { pool } = db;
const client = db.__mockClient;
const svc = require('../services/inspectionCenterService');

beforeEach(() => {
  pool.query.mockReset();
  pool.query.mockResolvedValue({ rows: [], rowCount: 0 });
  client.query.mockReset();
  client.release.mockReset();
  pool.connect.mockClear();
});

test('不合格检查记录走既有 hazard_record 链路，且三段写在同一事务', async () => {
  pool.query.mockResolvedValueOnce({ rows: [{ id: 321 }] }); // 任务存在校验
  client.query.mockImplementation(async (sql) => {
    const s = String(sql);
    if (s.includes('INSERT INTO inspection_record')) {
      return { rows: [{ id: 801, task_id: 321, result: 'fail' }] };
    }
    if (s.includes('INSERT INTO hazard_record')) {
      return { rows: [{ id: 901 }] };
    }
    return { rows: [], rowCount: 0 };
  });

  const r = await svc.createInspectionRecord({
    task_id: 321,
    plan_id: 41,
    employee_id: 1001,
    inspection_time: '2026-12-03 10:00:00',
    item_name: 'B-灭火器压力检查',
    item_category: 'fire',
    result: 'fail',
    is_hazard_detected: true,
    hazard_level: 'medium',
    hazard_department_id: 5,
    hazard_responsible_id: 1002,
    hazard_deadline: '2026-12-10',
    comment: 'B-压力不足',
  }, 9);

  expect(r.error).toBeUndefined();
  expect(r.row.hazard_record_id).toBe(901);
  const sqls = client.query.mock.calls.map((c) => String(c[0]));
  expect(sqls[0]).toContain('BEGIN');
  expect(sqls.some((s) => s.includes('INSERT INTO inspection_record'))).toBe(true);
  expect(sqls.some((s) => s.includes('INSERT INTO hazard_record'))).toBe(true);
  // status 走参数化绑定，断言参数中存在既有隐患初始状态 'open'
  const hazardCall = client.query.mock.calls.find((c) => String(c[0]).includes('INSERT INTO hazard_record'));
  expect(hazardCall[1]).toContain('open');
  expect(sqls.some((s) => s.includes('SET hazard_record_id'))).toBe(true); // 回填关联
  expect(sqls.some((s) => s.includes('hazards_found_count'))).toBe(true);
  expect(sqls[sqls.length - 1]).toContain('COMMIT');
  expect(client.release).toHaveBeenCalled();
  // 不存在第二套问题状态机：只写既有 hazard_record，不写自定义问题表
  expect(sqls.some((s) => /INSERT INTO (inspection_problem|special_problem|issue)/i.test(s))).toBe(false);
});

test('任务不存在时 fail-closed，且不开启事务', async () => {
  pool.query.mockResolvedValueOnce({ rows: [] });
  const r = await svc.createInspectionRecord({
    task_id: 999999, employee_id: 1001, inspection_time: '2026-12-03', item_name: 'x',
  });
  expect(r.error).toBe(-2);
  expect(pool.connect).not.toHaveBeenCalled();
  expect(client.query).not.toHaveBeenCalled();
});

test('写库异常回滚，不留下“有记录无隐患”中间态', async () => {
  pool.query.mockResolvedValueOnce({ rows: [{ id: 321 }] });
  client.query
    .mockResolvedValueOnce({ rows: [], rowCount: 0 }) // BEGIN
    .mockResolvedValueOnce({ rows: [{ id: 801 }] })   // INSERT record
    .mockRejectedValueOnce(new Error('db down'));     // UPDATE count
  await expect(svc.createInspectionRecord({
    task_id: 321, employee_id: 1001, inspection_time: '2026-12-03', item_name: 'x',
    result: 'pass',
  })).rejects.toThrow('db down');
  const sqls = client.query.mock.calls.map((c) => String(c[0]));
  expect(sqls).toContain('ROLLBACK');
  expect(client.release).toHaveBeenCalled();
});
