/**
 * 单元测试：隐患组织归属字段（D 线）
 *
 * 任务要求（HSE-DESKTOP-MULTIWORKSTREAM-IMPLEMENTATION-01 §D）：
 *  - 业务记录的所属单位/责任部门必须在前后端一致传递，且只能来自可信数据源；
 *  - 不得通过前端硬编码伪造组织。
 *
 * 基线缺陷：隐患列表/详情的返回体只有 responsibleId/correctorId 等 ID，
 * 没有 orgUnitId/orgUnitName/responsibleDept，页面只能显示位置字段，
 * 无法判断「这条隐患属于哪个单位」。本测试锁定「按 org_unit_id 关联
 * hse_org_unit 取名称、缺值返回 null」的口径。
 * 不连数据库：pool 全部 mock。
 */
jest.mock('../config/db', () => ({
  __esModule: true,
  pool: { query: jest.fn() },
  isConnected: jest.fn(() => true),
  testConnection: jest.fn(),
}));

const { pool } = require('../config/db');
const { __hazardOrgAttribution } = require('../services/hazardService');

const { formatRow, loadOrgNameMap } = __hazardOrgAttribution;

beforeEach(() => {
  jest.clearAllMocks();
});

describe('loadOrgNameMap', () => {
  it('去重后一次性查询组织名称', async () => {
    pool.query.mockResolvedValue({
      rows: [
        { id: 3, org_name: '环卫作业中心' },
        { id: 5, org_name: '市政园林作业中心' },
      ],
    });
    const map = await loadOrgNameMap([{ org_unit_id: 3 }, { org_unit_id: 3 }, { org_unit_id: 5 }, {}]);
    expect(map.get(3)).toBe('环卫作业中心');
    expect(map.get(5)).toBe('市政园林作业中心');
    expect(pool.query).toHaveBeenCalledTimes(1);
    const [sql, params] = pool.query.mock.calls[0];
    expect(sql).toMatch(/FROM hse_org_unit/);
    expect(params[0].sort()).toEqual([3, 5]);
  });

  it('无 org_unit_id 时不查询数据库', async () => {
    const map = await loadOrgNameMap([{ org_unit_id: null }, {}]);
    expect(map.size).toBe(0);
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('组织表查询失败时降级为空映射，不抛出（不影响隐患主流程）', async () => {
    pool.query.mockRejectedValue(new Error('relation "hse_org_unit" does not exist'));
    const map = await loadOrgNameMap([{ org_unit_id: 9 }]);
    expect(map.size).toBe(0);
  });
});

describe('formatRow 归属字段', () => {
  const row = {
    id: 1,
    description: '测试隐患',
    hazard_date: '2026-12-01',
    status: 'discovered',
    org_unit_id: 3,
    responsible_dept: '生产管理部',
    deadline_days: 30,
  };

  it('有归属时回传 orgUnitId/orgUnitName/responsibleDept', () => {
    const m = formatRow(row, [], new Map([[3, '环卫作业中心']]));
    expect(m.orgUnitId).toBe(3);
    expect(m.orgUnitName).toBe('环卫作业中心');
    expect(m.responsibleDept).toBe('生产管理部');
  });

  it('legacy 数据 org_unit_id 为空时返回 null，不伪造组织', () => {
    const m = formatRow({ ...row, org_unit_id: null, responsible_dept: null }, []);
    expect(m.orgUnitId).toBeNull();
    expect(m.orgUnitName).toBeNull();
    expect(m.responsibleDept).toBe('');
  });

  it('org_unit_id 存在但组织表无对应行时 orgUnitName 为 null', () => {
    const m = formatRow(row, [], new Map());
    expect(m.orgUnitId).toBe(3);
    expect(m.orgUnitName).toBeNull();
  });
});
