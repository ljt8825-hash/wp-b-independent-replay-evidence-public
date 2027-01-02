/**
 * LINE B · 培训记录持久化单测（trainingRecordService）
 *
 * 断言真实 SQL 契约：人员/组织/主题/时间/内容/记录人/结果均落到 training_records，
 * 且考试字段不被写回培训记录（考试结果只允许存在 assessment_records）。
 * 全部 mock，零真实连接。
 */
jest.mock('../config/db', () => {
  const mockQuery = jest.fn().mockResolvedValue({ rows: [], rowCount: 0 });
  return {
    pool: { query: mockQuery, connect: jest.fn() },
    isConnected: jest.fn(() => true),
    testConnection: jest.fn(),
    initMemoryData: jest.fn(),
    memoryPlans: [],
    memoryRecords: [],
  };
});

jest.mock('../services/trainingShared', () => ({
  pool: require('../config/db').pool,
  isConnected: require('../config/db').isConnected,
  initMemoryData: jest.fn(),
  memoryPlans: [],
  memoryRecords: [],
  formatRecordRow: jest.fn((r) => r),
  calcExpiryStatus: jest.fn((r) => r),
  buildTrainingCsvExport: jest.fn(),
  paginateMemory: jest.fn(),
  buildListResponse: jest.fn(),
  sendNotFound: jest.fn(),
  resolveTrainingPersonId: jest.fn(async () => 1001),
  resolveTrainingPersonName: jest.fn(async () => 'B-张三'),
  resolveTrainerEmployeeId: jest.fn(async () => 2002),
  ensureTables: jest.fn(async () => {}),
  planIdCounter: 1,
}));

const { pool } = require('../config/db');
const svc = require('../services/trainingRecordService');

beforeEach(() => {
  pool.query.mockReset();
  pool.query.mockResolvedValue({ rows: [], rowCount: 0 });
});

test('createRecord 把 person/org/topic/time/content/recorder/result 写入 training_records', async () => {
  pool.query.mockImplementation((sql) => {
    if (String(sql).includes('v_employee_org_full')) {
      return Promise.resolve({ rows: [{ org_name: '安环管理部', position_name: '安全员' }] });
    }
    if (String(sql).includes('INSERT INTO training_records')) {
      return Promise.resolve({
        rows: [{
          id: '55', name: 'B-张三', dept: '安环管理部', training_title: 'B-专项消防培训',
          training_date: '2026-12-03', content: 'B-灭火器使用与疏散', result: '合格',
          trainer: 'B-讲师', employee_id: '1001', trainer_id: '2002',
        }],
      });
    }
    return Promise.resolve({ rows: [], rowCount: 0 });
  });

  const r = await svc.createRecord({
    name: 'B-张三',
    dept: '安环管理部',
    training_title: 'B-专项消防培训',
    training_date: '2026-12-03',
    content: 'B-灭火器使用与疏散',
    result: '合格',
    trainer: 'B-讲师',
    training_plan_id: 7,
  });

  expect(r.message).toBe('创建成功');
  const insertCall = pool.query.mock.calls.find((c) => String(c[0]).includes('INSERT INTO training_records'));
  expect(insertCall).toBeTruthy();
  const sql = String(insertCall[0]);
  // 人员 personnel_id / 组织 dept / 时间 training_date+duration_minutes /
  // 内容 content（主题当前一并落在 content）/ 记录人 trainer+trainer_id / 结果 result
  ['personnel_id', 'name', 'dept', 'training_date', 'duration_minutes', 'content', 'trainer', 'result', 'trainer_id']
    .forEach((col) => expect(sql).toContain(col));
  // 存储边界：培训记录表不得接收考试分数/结果（考试在 assessment_records）
  expect(sql).not.toContain('assessment_score');
  expect(sql).not.toContain('assessment_result');
  const params = insertCall[1];
  expect(params).toContain(1001); // 人员落键
  expect(params).toContain('安环管理部');
  expect(params).toContain('B-灭火器使用与疏散');
  expect(params).toContain('合格');
  expect(params).toContain(2002); // 记录人/讲师落键
});
