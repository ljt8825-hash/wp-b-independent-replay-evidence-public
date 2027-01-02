/**
 * FIX-07 统计边界单元测试（HSE-VIOLATION-SPECIAL-STATISTICS-SCOPE-FIX-07）
 *
 * 覆盖：
 *  A. 专项检查统计：getSpecialOverview 七路 SQL 全限定 plan_type='special' + 软删；
 *     getSpecialPlanDetail SQL 层加固；B 线 special 测试计划按真实契约计入（不按创建线区分，来源登记）；
 *     普通检查不混入专项。
 *  B. C 线三违统计 statisticsOverview：来源边界仅 violation_records，绝不混 hazard_record；
 *     44 列契约不变；字段契约与 C 线一致；内存分支/DB 分支/错误态/参数钳制。
 * 全部 mock config/db，零真实连接。
 */
jest.mock('../config/db', () => ({
  pool: { query: jest.fn() },
  isConnected: jest.fn(() => true),
  testConnection: jest.fn(),
}));
jest.mock('../routes/audit', () => ({ auditLog: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../services/hseEventSyncService', () => ({}));
jest.mock('../services/assessmentEventService', () => ({
  EVENT_TYPES: { VIOLATION_CLOSED: 'VIOLATION_CLOSED', VIOLATION_CREATED: 'VIOLATION_CREATED', VIOLATION_DELETED: 'VIOLATION_DELETED' },
  publish: jest.fn(),
}));
jest.mock('../services/violationCheckerScope', () => ({
  resolveCheckerScopeFromRequest: jest.fn(async () => ({ scope: 'test' })),
  authoritativeCheckSource: jest.fn(() => ({ value: 'self' })),
}));
jest.mock('../utils/encryption', () => ({ hashSensitive: jest.fn(() => null) }));

const fs = require('fs');
const path = require('path');
const db = require('../config/db');
const { pool } = db;
const special = require('../services/specialInspectionService');
const violation = require('../services/violationService');

const reqCtx = { user: { id: 1, username: 'admin' }, ip: '127.0.0.1' };

function specialDispatcher(sql) {
  if (sql.includes('AS active') && sql.includes('inspection_plan')) {
    return { rows: [{ total: '5', active: '4' }] }; // 含 B 线 special 测试计划 1 条
  }
  if (sql.includes('AS overdue')) {
    return { rows: [{ total: '10', pending: '4', in_progress: '2', completed: '3', overdue: '1' }] };
  }
  if (sql.includes('hazards_detected')) {
    return { rows: [{ total: '20', passed: '15', failed: '5', hazards_detected: '4' }] };
  }
  if (sql.includes('COUNT(DISTINCT ir.hazard_record_id)')) {
    return { rows: [{ linked: '4' }] };
  }
  if (sql.includes('department_name')) {
    return { rows: [{ department_name: '安监部', plan_count: '3' }] };
  }
  if (sql.includes('plan_category')) {
    return { rows: [{ plan_category: 'fire', count: '2' }] };
  }
  if (sql.includes('to_char')) {
    return { rows: [{ month: '2026-11', count: '3' }] };
  }
  return { rows: [] };
}

function installDispatcher(matcher) {
  pool.query.mockImplementation(async (sql) => {
    if (typeof sql === 'string') {
      const hit = matcher(sql);
      if (hit) return hit;
    }
    return { rows: [] };
  });
}

beforeEach(() => {
  pool.query.mockReset();
  db.isConnected.mockReset();
  db.isConnected.mockReturnValue(true);
});

describe('A. 专项检查统计来源边界（plan_type=special）', () => {
  test('来源登记为真实契约 plan_type=special，不按创建线过滤，B 线 special 计划如实登记', () => {
    expect(special.SPECIAL_STATISTICS_SOURCE.table).toBe('inspection_plan');
    expect(special.SPECIAL_STATISTICS_SOURCE.predicate).toBe("plan_type = 'special'");
    expect(special.SPECIAL_STATISTICS_SOURCE.creatorLineFilter).toBe(false);
    expect(special.SPECIAL_STATISTICS_SOURCE.registeredParallelSources.join(' ')).toContain('B-E2E-UIPLAN');
  });

  test('getSpecialOverview 七路 SQL 全部限定 plan_type=special 与 is_deleted=false', async () => {
    installDispatcher(specialDispatcher);
    const r = await special.getSpecialOverview();
    const sqls = pool.query.mock.calls.map((c) => String(c[0]));
    // D-FIX-01：关联隐患总数与状态分类合并为同一路 SQL（实体粒度统一），故为 7 路
    expect(sqls).toHaveLength(7);
    expect(sqls.every((s) => s.includes("plan_type = 'special'"))).toBe(true);
    expect(sqls.every((s) => s.includes('is_deleted = false'))).toBe(true);
    // 普通检查不得混入专项：专项 SQL 不含 routine 口径
    expect(sqls.every((s) => !s.includes("plan_type = 'routine'"))).toBe(true);
    // 不按创建线/来源前缀区分：SQL 不出现 created_by / B-E2E 字面量
    expect(sqls.every((s) => !s.includes('created_by') && !s.includes('B-E2E'))).toBe(true);
    // B 线 special 测试计划按同一契约计入（统计值原样归一）
    expect(r.plans.total).toBe(5);
  });

  test('getSpecialPlanDetail SQL 层已加固 plan_type=special（防御纵深）', async () => {
    pool.query
      .mockResolvedValueOnce({ rows: [{ id: 901, plan_type: 'special', is_deleted: false }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] });
    const r = await special.getSpecialPlanDetail(901);
    expect(r.error).toBeUndefined();
    const planSql = String(pool.query.mock.calls[0][0]);
    expect(planSql).toContain("ip.plan_type = 'special'");
    expect(planSql).toContain('ip.is_deleted = false');
  });

  test('JS 第二道闸门仍拒绝越界返回的非专项行（-3）', async () => {
    pool.query.mockResolvedValueOnce({ rows: [{ id: 902, plan_type: 'routine', is_deleted: false }] });
    const r = await special.getSpecialPlanDetail(902);
    expect(r.error).toBe(-3);
    expect(r.message).toContain('不是专项检查类型');
  });

  test('SQL 层过滤未命中时探针区分：存在但非专项 → -3（保持 G 线错误码契约）', async () => {
    pool.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ plan_type: 'routine' }] });
    const r = await special.getSpecialPlanDetail(903);
    expect(r.error).toBe(-3);
    expect(r.message).toContain('不是专项检查类型');
  });

  test('普通检查统计口径 def 仍按 plan_type=routine（只读源码断言，不修改 FIX-03 文件）', () => {
    const src = fs.readFileSync(path.join(__dirname, '../services/inspectionCenterService.js'), 'utf8');
    expect(src).toContain("COUNT(*) FILTER (WHERE plan_type = 'routine') AS routine");
    expect(src).toContain("COUNT(*) FILTER (WHERE plan_type = 'special') AS special");
  });
});

describe('B. C 线三违统计 statisticsOverview 来源边界与契约', () => {
  test('来源常量：仅 violation_records，排除 hazard_record，不新增关联字段', () => {
    expect(violation.VIOLATION_STATISTICS_SOURCE).toEqual({
      table: 'violation_records',
      excludedTables: ['hazard_record'],
    });
  });

  test('violation_records 契约仍为 44 业务列 + 1 自增主键（FIX-07 未改列）', () => {
    const src = fs.readFileSync(path.join(__dirname, '../services/violationService.js'), 'utf8');
    const block = src.match(/CREATE TABLE IF NOT EXISTS violation_records \(([\s\S]*?)\n      \)/)[1];
    const cols = block.split('\n').map((s) => s.trim()).filter((s) => s && !s.startsWith('--') && /^[a-z_]+ /.test(s));
    expect(cols).toHaveLength(45); // 含自增主键 id
    expect(cols.filter((c) => !c.startsWith('id '))).toHaveLength(44); // 业务契约 44 列
  });

  test('DB 分支四路 SQL 仅查 violation_records，绝不混 hazard_record / 无 JOIN', async () => {
    installDispatcher((sql) => {
      if (sql.includes('to_char(COALESCE(violation_date')) {
        return { rows: [
          { month: '未标注', total: '2', pending: '2', rectifying: '0', pending_review: '0', closed: '0' },
          { month: '2026-11', total: '3', pending: '1', rectifying: '1', pending_review: '1', closed: '0' },
        ] };
      }
      if (sql.includes('NULLIF(violation_type_result')) {
        return { rows: [{ violation_type: '违章操作', count: '3' }, { violation_type: '未分类', count: '2' }] };
      }
      if (sql.includes("violation_behavior <> '无三违行为'")) {
        return { rows: [{ behavior: '未戴安全帽', count: '2' }] };
      }
      if (sql.includes('COALESCE(NULLIF(status')) {
        return { rows: [{ status: '待处理', count: '3' }, { status: '整改中', count: '2' }] };
      }
      return null;
    });
    const r = await violation.statisticsOverview({ months: '12' });
    const sqls = pool.query.mock.calls.map((c) => String(c[0])).filter((s) => s.includes('FROM violation_records'));
    expect(sqls).toHaveLength(4);
    expect(sqls.every((s) => s.includes('is_deleted = false'))).toBe(true);
    expect(sqls.every((s) => !s.includes('hazard_record'))).toBe(true);
    expect(sqls.every((s) => !s.includes('JOIN'))).toBe(true);
    // C 线字段契约（逐字段，无新增/删减）
    expect(Object.keys(r.payload).sort()).toEqual(['behaviorTop', 'statusDistribution', 'trend', 'typeDistribution']);
    expect(r.payload.trend.map((t) => t.month)).toEqual(['2026-11', '未标注']); // 未标注恒最后
    expect(r.payload.trend[0]).toEqual({ month: '2026-11', total: 3, pending: 1, rectifying: 1, pendingReview: 1, closed: 0 });
    expect(r.payload.typeDistribution).toEqual([{ type: '违章操作', count: 3 }, { type: '未分类', count: 2 }]);
    expect(r.payload.behaviorTop).toEqual([{ behavior: '未戴安全帽', count: 2 }]);
    expect(r.payload.statusDistribution).toEqual([{ status: '待处理', count: 3 }, { status: '整改中', count: 2 }]);
  });

  test('months 参数钳制到 1..24，非法值回落 12', async () => {
    installDispatcher(() => ({ rows: [] }));
    await violation.statisticsOverview({ months: '999' });
    const first = pool.query.mock.calls.map((c) => String(c[0])).find((s) => s.includes('LIMIT $1'));
    expect(first).toBeDefined();
    expect(pool.query.mock.calls.find((c) => String(c[0]).includes('LIMIT $1'))[1][0]).toBe(24);
    pool.query.mockClear();
    await violation.statisticsOverview({ months: 'abc' });
    expect(pool.query.mock.calls.find((c) => String(c[0]).includes('LIMIT $1'))[1][0]).toBe(12);
  });

  test('内存分支（isConnected=false）聚合正确且零 DB 调用', async () => {
    db.isConnected.mockReturnValue(false);
    const first = await violation.create({
      no: 'FIX07-U1', checkSource: 'self', violationDate: '2026-11-05',
      status: '待处理', violationTypeResult: '违章操作', violationBehavior: '未戴安全帽',
    }, reqCtx);
    const second = await violation.create({
      no: 'FIX07-U2', checkSource: 'self', violationDate: '2026-11-06',
      status: '待处理', violationType: '违章指挥', violationBehavior: '无三违行为',
    }, reqCtx);
    // 新建状态恒为「待处理」；经整改→复查不合格进入「整改中」（状态机真实流转）
    await violation.rectify({ id: second.payload.id }, { rectification: '整改中', handlerId: 1, handlerName: '测试处理人' }, reqCtx);
    await violation.review({ id: second.payload.id }, { reviewResult: '不合格' }, reqCtx);
    expect(first.payload.status).toBe('待处理');
    expect(second.payload.status).toBe('待处理');
    const r = await violation.statisticsOverview({});
    expect(pool.query).not.toHaveBeenCalled();
    expect(r.message).toContain('内存模式');
    expect(r.payload.trend.reduce((s, t) => s + t.total, 0)).toBe(2);
    expect(r.payload.typeDistribution).toEqual(expect.arrayContaining([
      { type: '违章操作', count: 1 }, { type: '违章指挥', count: 1 },
    ]));
    expect(r.payload.behaviorTop).toEqual([{ behavior: '未戴安全帽', count: 1 }]); // 排除「无三违行为」
    expect(r.payload.statusDistribution).toEqual(expect.arrayContaining([
      { status: '待处理', count: 1 }, { status: '整改中', count: 1 },
    ]));
  });

  test('错误状态：DB 异常向上抛出，由路由层包装 error(-1)', async () => {
    pool.query.mockRejectedValue(new Error('pg down'));
    await expect(violation.statisticsOverview({})).rejects.toThrow('pg down');
  });

  test('统计守恒：趋势 total 之和 == 状态分布 count 之和（同一数据源）', async () => {
    installDispatcher((sql) => {
      if (sql.includes('to_char(COALESCE(violation_date')) {
        return { rows: [{ month: '2026-11', total: '7', pending: '4', rectifying: '2', pending_review: '1', closed: '0' }] };
      }
      if (sql.includes('NULLIF(violation_type_result')) return { rows: [{ violation_type: '未分类', count: '7' }] };
      if (sql.includes("violation_behavior <> '无三违行为'")) return { rows: [] };
      if (sql.includes('COALESCE(NULLIF(status')) {
        return { rows: [{ status: '待处理', count: '4' }, { status: '整改中', count: '2' }, { status: '待复查', count: '1' }] };
      }
      return null;
    });
    const r = await violation.statisticsOverview({});
    const trendTotal = r.payload.trend.reduce((s, t) => s + t.total, 0);
    const statusTotal = r.payload.statusDistribution.reduce((s, x) => s + x.count, 0);
    const trendSplit = r.payload.trend.reduce((s, t) => s + t.pending + t.rectifying + t.pendingReview + t.closed, 0);
    expect(trendTotal).toBe(7);
    expect(statusTotal).toBe(trendTotal);
    expect(trendSplit).toBe(trendTotal);
  });
});
