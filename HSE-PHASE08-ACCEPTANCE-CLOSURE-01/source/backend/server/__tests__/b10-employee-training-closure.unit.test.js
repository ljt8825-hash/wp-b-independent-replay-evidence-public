/**
 * P1-02 / B10-S1 + B10-S2（本任务内子集）：
 *   - 员工关联业务分页查询表名/外键口径收敛与异常诚实表达
 *   - 员工档案聚合子源异常隔离（单源失败不使整档 500、不伪装 0；权限错误不吞）
 * 说明：B10-S3（completeInductionLevel 从严规则，trainingService.js）归属 P1-04，不在本线修改范围。
 */
jest.mock('../config/db', () => ({
  pool: { query: jest.fn(), connect: jest.fn() },
  isConnected: jest.fn(() => true),
}));

const { pool } = require('../config/db');
const employeeService = require('../services/employeeService');

const quietLogger = { error: jest.fn(), warn: jest.fn(), log: jest.fn() };
let errSpy;

beforeEach(() => {
  pool.query.mockReset();
  errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  errSpy.mockRestore();
});

describe('B10 关联业务列表（listEmployeeRelated）表与外键口径', () => {
  test('五个关联接口均查正式业务表并使用真实外键，违反外键按 employee_id / violator_id 传参', async () => {
    pool.query.mockImplementation(async (sql) => {
      const s = String(sql);
      if (/COUNT\(\*\)::int AS total/i.test(s)) return { rows: [{ total: 0 }] };
      return { rows: [] };
    });

    await employeeService.listEmployeeHazards(555, { page: 2, pageSize: 5 });
    await employeeService.listEmployeeAccidents(555, { page: 1, pageSize: 10 });
    await employeeService.listEmployeeEmergencyPlans(555, { page: 1, pageSize: 10 });
    await employeeService.listEmployeeTraining(555, { page: 1, pageSize: 10 });
    await employeeService.listEmployeeViolations(555, { page: 1, pageSize: 10 });

    const sqlList = pool.query.mock.calls.map(([s]) => String(s));
    expect(sqlList.some((s) => /FROM hazards WHERE \(checker_id = \$1 OR fixer_id = \$1\)/.test(s))).toBe(true);
    expect(sqlList.some((s) => /FROM accidents WHERE handler_id = \$1/.test(s))).toBe(true);
    expect(sqlList.some((s) => /FROM emergency_plans WHERE responsible_person_id = \$1/.test(s))).toBe(true);
    expect(sqlList.some((s) => /FROM training_records WHERE employee_id = \$1/.test(s))).toBe(true);
    expect(sqlList.some((s) => /FROM violation_records WHERE violator_id = \$1 AND is_deleted = false/.test(s))).toBe(true);
    expect(sqlList.some((s) => /\bFROM\s+(?:public\.)?violations\b/i.test(s))).toBe(false);

    // 所有 COUNT 查询首个参数均为显式员工 id（555），而非姓名
    const countCalls = pool.query.mock.calls.filter(([s]) => /COUNT\(\*\)::int AS total/i.test(String(s)));
    expect(countCalls.length).toBe(5);
    expect(countCalls.every(([, p]) => p[0] === 555)).toBe(true);
  });

  test('分页参数归一：page<1 收敛为 1，pageSize 上限 200', async () => {
    pool.query.mockResolvedValue({ rows: [{ total: 0 }] });
    const r = await employeeService.listEmployeeViolations(101, { page: -3, pageSize: 9999 });
    expect(r.pageNum).toBe(1);
    expect(r.limitNum).toBe(200);
    const listCall = pool.query.mock.calls.find(([s]) => /LIMIT \$2 OFFSET \$3/i.test(String(s)));
    expect(listCall[1]).toEqual([101, 200, 0]);
  });

  test('子源查询 42P01 异常时抛受控 SOURCE_QUERY_FAILED（消息不含 SQL/表名），绝不返回伪 0 列表', async () => {
    pool.query.mockRejectedValue(Object.assign(new Error('relation "xxx" does not exist\nSELECT secret FROM ...'), { code: '42P01' }));
    await expect(employeeService.listEmployeeViolations(101, {})).rejects.toMatchObject({
      code: 'SOURCE_QUERY_FAILED',
      statusCode: 503,
      message: '关联业务数据查询失败，请稍后重试',
    });
  });

  test('profile 全部五个统计子源同时失败：返回 null 计数 + 完整 degradedSources，绝不伪装全 0，violation 表名为 violation_records', async () => {
    const seenSql = [];
    pool.query.mockImplementation(async (sql) => {
      const s = String(sql);
      seenSql.push(s);
      if (/FROM employee e WHERE e\.id = \$1/i.test(s)) {
        return { rows: [{ id: 101, employee_code: 'E101', name: '测试员工', gender: null, id_card: null, phone: null, is_deleted: false }] };
      }
      if (/FROM employee_assignment ea/i.test(s)) {
        throw new Error('employee_assignment 暂不可用');
      }
      throw Object.assign(new Error('simulated source down'), { code: '42P01' });
    });

    const r = await employeeService.getEmployeeProfile(101);
    expect(r.error).toBeUndefined();
    expect(r.profile.stats).toEqual({
      hazardCount: null,
      accidentCount: null,
      emergencyPlanCount: null,
      trainingCount: null,
      violationCount: null,
    });
    expect(r.profile.degradedSources.sort()).toEqual(['accident', 'emergencyPlan', 'hazard', 'organization', 'training', 'violation'].sort());
    expect(seenSql.some((s) => /FROM violation_records WHERE violator_id = \$1 AND is_deleted = false/i.test(s))).toBe(true);
    expect(seenSql.some((s) => /\bFROM\s+(?:public\.)?violations\b/i.test(s))).toBe(false);
  });

  test('getRosterAuthority 不按姓名匹配同名他人花名册行：hash/工号未命中时保留本员工行值', async () => {
    const calls = [];
    pool.query.mockImplementation(async (sql, params) => {
      const s = String(sql);
      calls.push({ sql: s, params });
      if (/SELECT id, employee_code, name, id_card_hash, employment_relation, leave_date FROM employee/i.test(s)) {
        return { rows: [{ id: 101, employee_code: 'E101', name: '同名员工', id_card_hash: null, employment_relation: '正式工', leave_date: null }] };
      }
      if (/WHERE is_deleted = false AND employment_relation IS NOT NULL AND employee_code = \$1/i.test(s)) {
        return { rows: [] }; // 花名册中工号未命中
      }
      return { rows: [{ employment_relation: '其他同名人的派遣工', leave_date: null }] };
    });

    const r = await employeeService.getRosterAuthority(101);
    expect(r.data.matchedBy).toBe('');
    expect(r.data.found).toBe(false);
    expect(r.data.employment_relation).toBe('正式工'); // 不是同名人的“派遣工”
    expect(calls.some((c) => /WHERE[^]*\bname\s*=\s*\$1/.test(c.sql))).toBe(false);
  });
});
