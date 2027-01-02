/**
 * 专项检查统计服务（specialInspectionService）单元测试 — G 线 SPECIAL-INSPECTION
 *
 * 覆盖：
 *  - getSpecialOverview：八路只读聚合（计划/任务/记录/关联隐患/单位分布/类别分布/月度趋势/关联隐患状态分类），
 *    全部限定 plan_type='special'，BIGINT 字符串归一 Number()（红线：bigint 须 Number()）
 *  - getSpecialPlanDetail：非专项计划拒绝（边界硬约束）、不存在 -2、正常聚合 tasks/records
 *  - isConnected=false 时返回零值结构（内存降级口径）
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
const svc = require('../services/specialInspectionService');

beforeEach(() => {
  pool.query.mockReset();
  isConnected.mockReturnValue(true);
});

describe('getSpecialOverview', () => {
  test('isConnected=false 返回零值结构', async () => {
    isConnected.mockReturnValue(false);
    const r = await svc.getSpecialOverview();
    expect(r.plans).toEqual({ total: 0, active: 0 });
    expect(r.tasks.total).toBe(0);
    expect(r.records.total).toBe(0);
    expect(r.hazards.linked).toBe(0);
    expect(r.byDepartment).toEqual([]);
    expect(pool.query).not.toHaveBeenCalled();
  });

  test('七路聚合正常返回且 BIGINT 字符串归一为 Number（隐患实体粒度统一）', async () => {
    pool.query
      .mockResolvedValueOnce({ rows: [{ total: '3', active: '2' }] })           // plans
      .mockResolvedValueOnce({ rows: [{ total: '10', pending: '4', in_progress: '2', completed: '3', overdue: '1' }] }) // tasks
      .mockResolvedValueOnce({ rows: [{ total: '20', passed: '15', failed: '5', hazards_detected: '4' }] })             // records
      .mockResolvedValueOnce({ rows: [{ department_name: '安监部', plan_count: '2' }, { department_name: null, plan_count: '1' }] }) // dept
      .mockResolvedValueOnce({ rows: [{ plan_category: 'safety', count: '2' }, { plan_category: 'fire', count: '1' }] }) // category
      .mockResolvedValueOnce({ rows: [{ month: '2026-11', count: '2' }, { month: '2026-10', count: '1' }] })            // month
      .mockResolvedValueOnce({ rows: [{ status: 'open', count: '3' }, { status: 'in_progress', count: '1' }, { status: 'closed', count: '2' }, { status: 'rejected', count: '1' }, { status: 'unknown_x', count: '1' }] }); // hazard status（实体去重后）

    const r = await svc.getSpecialOverview();
    expect(r.plans).toEqual({ total: 3, active: 2 });
    expect(r.tasks).toEqual({ total: 10, pending: 4, in_progress: 2, completed: 3, overdue: 1 });
    expect(r.records).toEqual({ total: 20, passed: 15, failed: 5, hazardsDetected: 4 });
    // 关联隐患状态分类：整改中=open/in_progress，已整改=closed，已驳回=rejected，未知计入 unclassified
    // 总数与分类来自同一批隐患实体：linked = 3+1+2+1+1 = 8，且守恒
    expect(r.hazards.linked).toBe(8);
    expect(r.hazards.total).toBe(8);
    expect(r.hazards.rectifying).toBe(4);
    expect(r.hazards.rectified).toBe(2);
    expect(r.hazards.rejected).toBe(1);
    expect(r.hazards.unclassified).toBe(1);
    expect(r.hazards.linked).toBe(
      r.hazards.rectifying + r.hazards.rectified + r.hazards.rejected + r.hazards.unclassified,
    );
    expect(r.hazards.byStatus).toEqual({ open: 3, in_progress: 1, closed: 2, rejected: 1, unknown_x: 1 });
    expect(r.byDepartment).toEqual([
      { departmentName: '安监部', planCount: 2 },
      { departmentName: '未指定', planCount: 1 },
    ]);
    expect(r.byCategory).toEqual([{ category: 'safety', count: 2 }, { category: 'fire', count: 1 }]);
    expect(r.byMonth).toEqual([{ month: '2026-11', count: 2 }, { month: '2026-10', count: 1 }]);
    // 全部 SQL 限定 plan_type='special'（业务边界硬约束）
    const sqls = pool.query.mock.calls.map((c) => String(c[0]));
    const specialFiltered = sqls.filter((s) => s.includes("plan_type = 'special'"));
    expect(specialFiltered.length).toBeGreaterThanOrEqual(6);
    // 隐患统计 SQL 必须是 DISTINCT 隐患实体 + 软删过滤（非重复记录数）
    const hazardSql = sqls.find((s) => s.includes('DISTINCT ir.hazard_record_id'));
    expect(hazardSql).toBeTruthy();
    expect(hazardSql).toContain('hr.is_deleted = false');
  });

  test('SQL 均含软删过滤 is_deleted=false', async () => {
    pool.query
      .mockResolvedValue({ rows: [{ total: '0', active: '0' }] });
    await svc.getSpecialOverview();
    const sqls = pool.query.mock.calls.map((c) => String(c[0]));
    expect(sqls.every((s) => !s.includes('is_deleted') || s.includes('is_deleted = false'))).toBe(true);
  });

  test('数据库异常向上抛出（由路由层包装 error(-1)）', async () => {
    pool.query.mockRejectedValue(new Error('pg down'));
    await expect(svc.getSpecialOverview()).rejects.toThrow('pg down');
  });
});

describe('getSpecialPlanDetail', () => {
  const PLAN_SPECIAL = {
    id: 901, plan_type: 'special', plan_name: 'G-E2E-冬季消防专项检查', plan_code: 'G-E2E-SP-001',
    is_deleted: false, department_id: 5, responsible_id: 7, department_name: '安监部', responsible_name: '张三',
  };

  test('非专项计划拒绝（边界硬约束 error -3）', async () => {
    pool.query.mockResolvedValueOnce({ rows: [{ ...PLAN_SPECIAL, plan_type: 'routine' }] });
    const r = await svc.getSpecialPlanDetail(901);
    expect(r.error).toBe(-3);
    expect(r.message).toContain('不是专项检查类型');
  });

  test('计划不存在返回 -2（FIX-07：SQL 加固后先查专项、再探针区分 -2/-3）', async () => {
    pool.query
      .mockResolvedValueOnce({ rows: [] }) // 专项过滤查询无命中
      .mockResolvedValueOnce({ rows: [] }); // 探针确认计划不存在
    const r = await svc.getSpecialPlanDetail(9999);
    expect(r.error).toBe(-2);
  });

  test('专项计划返回 plan + tasks + records 聚合', async () => {
    pool.query
      .mockResolvedValueOnce({ rows: [PLAN_SPECIAL] })
      .mockResolvedValueOnce({ rows: [{ id: 1, task_name: 'G-E2E-任务A', assignee_name: '李四' }] })
      .mockResolvedValueOnce({ rows: [{ id: 11, item_name: '灭火器压力', result: 'fail', linked_hazard_code: 'HD-001', linked_hazard_status: 'processing' }] });
    const r = await svc.getSpecialPlanDetail(901);
    expect(r.error).toBeUndefined();
    expect(r.plan.id).toBe(901);
    expect(r.tasks).toHaveLength(1);
    expect(r.records[0].linked_hazard_code).toBe('HD-001');
    // 隐患关联经 hazard_record LEFT JOIN（不绕过隐患治理流程）
    const detailSql = String(pool.query.mock.calls[2][0]);
    expect(detailSql).toContain('hazard_record');
  });

  test('isConnected=false 返回 -2', async () => {
    isConnected.mockReturnValue(false);
    const r = await svc.getSpecialPlanDetail(901);
    expect(r.error).toBe(-2);
  });
});

describe('toNum', () => {
  test('BIGINT 字符串/非法值归一', () => {
    expect(svc.toNum('42')).toBe(42);
    expect(svc.toNum(7)).toBe(7);
    expect(svc.toNum(null)).toBe(0);
    expect(svc.toNum('abc')).toBe(0);
  });
});
