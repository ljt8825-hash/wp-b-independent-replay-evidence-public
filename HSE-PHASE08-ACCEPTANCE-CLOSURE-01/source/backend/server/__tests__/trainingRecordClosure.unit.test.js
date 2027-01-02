/**
 * 培训记录闭环（USABILITY-03 A 线）—— 单元测试（不连库）
 *
 * 覆盖本轮修复的真实缺陷：
 *  - GET /training/records 支持 trainingPlanId 服务端过滤（计划详情不能靠前端整页过滤）
 *  - 新增培训记录不再用「合格」「0 分钟」默认值伪装已完成
 *  - 培训计划新增/更新落库 plan_no / plan_hours（前端已提交字段，原先被服务端丢弃）
 */
jest.mock('../config/db', () => ({
  pool: { query: jest.fn() },
  isConnected: jest.fn(() => true),
  testConnection: jest.fn(),
}));

const { pool } = require('../config/db');
const recordService = require('../services/trainingRecordService');
const planService = require('../services/trainingPlanService');

function findQuery(pattern) {
  const call = pool.query.mock.calls.find(([sql]) => pattern.test(String(sql)));
  if (!call) throw new Error(`未找到匹配 SQL: ${pattern}`);
  return call;
}

beforeEach(() => {
  pool.query.mockReset();
});

describe('GET /training/records 计划过滤', () => {
  test('trainingPlanId 进入服务端 WHERE，仅返回该计划关联记录', async () => {
    pool.query.mockImplementation(async (sql) => {
      // FIX-ACC-04 / B 线：ensureTables 改为只读结构检查，桩需返回 dept_id 列（原 DDL 分支被吞错掩盖）
      if (/information_schema\.columns/i.test(sql)) return { rows: [{ column_name: 'dept_id' }] };
      if (/COUNT\(\*\)/i.test(sql)) return { rows: [{ total: 1 }] };
      return {
        rows: [{ id: 7, name: 'QA3A-张三', training_plan_id: 42, result: '合格', training_date: '2026-12-01' }],
      };
    });

    const r = await recordService.listRecords({ page: 1, pageSize: 10, trainingPlanId: '42' });

    expect(r.__t).toBe('list');
    expect(r.total).toBe(1);
    const [selectSql, selectParams] = findQuery(/ORDER BY tr\.is_pinned/i);
    expect(selectSql).toContain('tr.training_plan_id = $1');
    expect(selectParams[0]).toBe(42);

    const [countSql, countParams] = findQuery(/COUNT\(\*\)/i);
    expect(countSql).toContain('tr.training_plan_id = $1');
    expect(countParams[0]).toBe(42);
  });

  test('planId 兼容别名同样生效', async () => {
    pool.query.mockImplementation(async (sql) => {
      // FIX-ACC-04 / B 线：ensureTables 改为只读结构检查，桩需返回 dept_id 列（原 DDL 分支被吞错掩盖）
      if (/information_schema\.columns/i.test(sql)) return { rows: [{ column_name: 'dept_id' }] };
      if (/COUNT\(\*\)/i.test(sql)) return { rows: [{ total: 0 }] };
      return { rows: [] };
    });

    await recordService.listRecords({ page: 1, pageSize: 10, planId: '9' });
    const [, params] = findQuery(/COUNT\(\*\)/i);
    expect(params[0]).toBe(9);
  });
});

describe('POST /training/records 不伪造结果与学时', () => {
  test('未填写结果/学时时写入 NULL，并持久化 training_plan_id', async () => {
    pool.query.mockImplementation(async (sql) => {
      // FIX-ACC-04 / B 线：ensureTables 改为只读结构检查，桩需返回 dept_id 列（原 DDL 分支被吞错掩盖）
      if (/information_schema\.columns/i.test(sql)) return { rows: [{ column_name: 'dept_id' }] };
      if (/CREATE TABLE|CREATE INDEX|ALTER TABLE/i.test(sql)) return { rows: [] };
      if (/FROM v_employee_org_full/i.test(sql)) return { rows: [] };
      if (/INSERT INTO training_records/i.test(sql)) {
        return { rows: [{ id: 11, name: 'QA3A-李四', result: null, duration_minutes: null, training_plan_id: 42 }] };
      }
      throw new Error(`unmocked query: ${String(sql).slice(0, 120)}`);
    });

    const r = await recordService.createRecord({
      name: 'QA3A-李四',
      training_type: 'HSE',
      training_plan_id: 42,
    });

    const [insertSql, insertParams] = findQuery(/INSERT INTO training_records/i);
    expect(insertSql).toContain('training_plan_id');
    // 列顺序：... duration_minutes(9) ... result(11) ... training_plan_id(20)
    expect(insertParams[9]).toBeNull();
    expect(insertParams[11]).toBeNull();
    expect(insertParams[20]).toBe(42);
    expect(r.payload.result).toBe('');
    expect(r.payload.trainingPlanId).toBe(42);
  });

  test('显式结果原样保存，不被覆盖', async () => {
    pool.query.mockImplementation(async (sql) => {
      // FIX-ACC-04 / B 线：ensureTables 改为只读结构检查，桩需返回 dept_id 列（原 DDL 分支被吞错掩盖）
      if (/information_schema\.columns/i.test(sql)) return { rows: [{ column_name: 'dept_id' }] };
      if (/CREATE TABLE|CREATE INDEX|ALTER TABLE/i.test(sql)) return { rows: [] };
      if (/FROM v_employee_org_full/i.test(sql)) return { rows: [] };
      if (/INSERT INTO training_records/i.test(sql)) {
        return { rows: [{ id: 12, name: 'QA3A-王五', result: '不合格', duration_minutes: 60 }] };
      }
      throw new Error(`unmocked query: ${String(sql).slice(0, 120)}`);
    });

    await recordService.createRecord({
      name: 'QA3A-王五',
      duration_minutes: 60,
      result: '不合格',
    });

    const [, insertParams] = findQuery(/INSERT INTO training_records/i);
    expect(insertParams[11]).toBe('不合格');
    expect(insertParams[9]).toBe(60);
  });
});

describe('培训计划 planNo / planHours 落库', () => {
  test('创建计划写入 plan_no 与 plan_hours', async () => {
    pool.query.mockImplementation(async (sql) => {
      // FIX-ACC-04 / B 线：ensureTables 改为只读结构检查，桩需返回 dept_id 列（原 DDL 分支被吞错掩盖）
      if (/information_schema\.columns/i.test(sql)) return { rows: [{ column_name: 'dept_id' }] };
      if (/CREATE TABLE|CREATE INDEX|ALTER TABLE/i.test(sql)) return { rows: [] };
      if (/INSERT INTO training_plans/i.test(sql)) {
        return {
          rows: [{ id: 1, title: 'QA3A-计划', plan_no: 'QA3A-1', plan_hours: '2.5' }],
        };
      }
      throw new Error(`unmocked query: ${String(sql).slice(0, 120)}`);
    });

    await planService.createPlan({
      title: 'QA3A-计划',
      planType: 'annual',
      trainingType: 'HSE',
      targetAudience: '一线员工',
      startDate: '2026-12-01',
      endDate: '2026-12-02',
      planNo: 'QA3A-1',
      planHours: 2.5,
    });

    const [sql, params] = findQuery(/INSERT INTO training_plans/i);
    expect(sql).toContain('plan_no, plan_hours');
    expect(params[19]).toBe('QA3A-1');
    expect(params[20]).toBe(2.5);
  });

  test('更新计划写入 plan_no 与 plan_hours', async () => {
    pool.query.mockImplementation(async (sql) => {
      // FIX-ACC-04 / B 线：ensureTables 改为只读结构检查，桩需返回 dept_id 列（原 DDL 分支被吞错掩盖）
      if (/information_schema\.columns/i.test(sql)) return { rows: [{ column_name: 'dept_id' }] };
      if (/UPDATE training_plans/i.test(sql)) {
        return { rows: [{ id: 1, title: 'QA3A-计划', plan_no: 'QA3A-2', plan_hours: '4' }] };
      }
      throw new Error(`unmocked query: ${String(sql).slice(0, 120)}`);
    });

    const r = await planService.updatePlan(1, { planNo: 'QA3A-2', planHours: 4 });

    const [sql, params] = findQuery(/UPDATE training_plans/i);
    expect(sql).toContain('plan_no = COALESCE($20');
    expect(sql).toContain('plan_hours = COALESCE($21');
    expect(params[19]).toBe('QA3A-2');
    expect(params[20]).toBe(4);
    expect(r.payload.planNo).toBe('QA3A-2');
  });
});
