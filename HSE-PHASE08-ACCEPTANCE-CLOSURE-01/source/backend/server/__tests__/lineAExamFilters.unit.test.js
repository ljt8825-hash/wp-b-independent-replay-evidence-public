/**
 * A2 · 考试结果桌面端闭环的服务端契约单测
 *
 * 覆盖：
 *  1) 统一筛选构造 buildExamWhere —— 人员/组织/培训记录/考试类型/日期/是否合格/关键字/状态
 *  2) 列表与统计「同源」：同一 query 必须生成完全相同的 WHERE 与参数（红线：统计与下钻同源）
 *  3) 考试类型词表与规则文件对齐（practical / retake），历史别名 practice 归一，不再拒编辑
 *  4) 及格线缺省取规则 defaultPassScore
 *  5) 路由权限矩阵：成绩修改权不再默认授予全部培训记录维护人员；每个写路由都有真实后端鉴权
 *  6) 越权返回真实 HTTP 403，不用 200 + 业务码掩盖
 */
const express = require('express');

jest.mock('../config/db', () => {
  const mockQuery = jest.fn();
  return {
    pool: { query: mockQuery, connect: jest.fn() },
    isConnected: jest.fn(() => true),
    testConnection: jest.fn(),
  };
});

const { pool, isConnected } = require('../config/db');
const svc = require('../services/examService');

const okRows = () => pool.query.mockResolvedValue({ rows: [], rowCount: 0 });

beforeEach(() => {
  pool.query.mockReset();
  isConnected.mockReturnValue(true);
  okRows();
});

const sqlAt = (i) => String(pool.query.mock.calls[i][0]);
const paramsAt = (i) => pool.query.mock.calls[i][1];
const whereOf = (sql) => {
  // 统计 SQL 内含 FILTER (WHERE ...) 子句，取最后一个 WHERE 之后的片段即主过滤条件
  const parts = String(sql).split(/\bWHERE\b/);
  const tail = parts[parts.length - 1] || '';
  return tail.replace(/(ORDER BY|LIMIT|$)[\s\S]*$/, '').trim();
};

describe('A2-1 统一筛选：人员 / 组织 / 培训记录 / 类型 / 日期 / 是否合格', () => {
  test('全部筛选条件进入同一 WHERE，参数顺序与占位符严格对应', () => {
    const built = svc.buildExamWhere({
      employee_id: '1001',
      dept_id: 9,
      training_record_id: 12,
      training_plan_id: 3,
      assessment_type: 'theory',
      is_pass: 'false',
      date_from: '2026-01-01',
      date_to: '2026-12-31',
      keyword: ' 消防 ',
      status: 'completed',
    }, 1);
    expect(built.sql).toContain('ar.is_deleted = false');
    expect(built.sql).toContain('ar.employee_id = $1');
    expect(built.sql).toContain('ar.dept_id = $2');
    expect(built.sql).toContain('ar.training_record_id = $3');
    expect(built.sql).toContain('ar.training_plan_id = $4');
    expect(built.sql).toContain('ar.assessment_type = $5');
    expect(built.sql).toContain('ar.is_pass = $6');
    expect(built.sql).toContain('ar.assessment_date >= $7');
    expect(built.sql).toContain('ar.assessment_date <= $8');
    expect(built.sql).toContain('ar.status = $10');
    expect(built.params).toEqual([
      1001, 9, 12, 3, 'theory', false, '2026-01-01', '2026-12-31', '%消防%', 'completed',
    ]);
    expect(built.nextIdx).toBe(11);
  });

  test('非法/空值一律不作为条件（不把脏值拼进 SQL，也不静默改写为其他语义）', () => {
    const built = svc.buildExamWhere({
      employee_id: 'abc',
      dept_id: 0,
      assessment_type: '',
      is_pass: 'maybe',
      date_from: '2026-13-99',
      date_to: 'not-a-date',
      keyword: '   ',
    }, 1);
    expect(built.sql).toBe('ar.is_deleted = false');
    expect(built.params).toEqual([]);
  });

  test('startIdx 透传：供组织范围层在已有参数后继续追加条件', () => {
    const built = svc.buildExamWhere({ dept_id: 9, is_pass: true }, 4);
    expect(built.sql).toContain('ar.dept_id = $4');
    expect(built.sql).toContain('ar.is_pass = $5');
    expect(built.nextIdx).toBe(6);
  });

  test('关键字同时覆盖标题/编号/姓名/工号（4 个 ILIKE 复用同一参数）', () => {
    const built = svc.buildExamWhere({ keyword: '张三' }, 1);
    expect(built.sql).toContain('ar.assessment_title ILIKE $1');
    expect(built.sql).toContain('ar.assessment_no ILIKE $1');
    expect(built.sql).toContain('ar.employee_name ILIKE $1');
    expect(built.sql).toContain('ar.employee_no ILIKE $1');
    expect(built.params).toEqual(['%张三%']);
  });
});

describe('A2-2 统计与列表同源', () => {
  test('同一筛选条件下，COUNT 查询与统计查询的 WHERE 与参数完全一致', async () => {
    const q = {
      dept_id: 9, employee_id: 1001, assessment_type: 'practical',
      is_pass: 'true', date_from: '2026-03-01', date_to: '2026-03-31', keyword: '应知应会',
    };
    await svc.listExamResults({ ...q, page: 1, pageSize: 10 });
    await svc.getExamStats(q);
    // calls[0]=列表 COUNT，calls[1]=列表数据，calls[2]=统计
    expect(pool.query).toHaveBeenCalledTimes(3);
    expect(whereOf(sqlAt(0))).toBe(whereOf(sqlAt(2)));
    expect(paramsAt(0)).toEqual(paramsAt(2));
    expect(whereOf(sqlAt(0))).toContain('ar.dept_id');
    expect(whereOf(sqlAt(0))).toContain('ar.assessment_date >=');
  });

  test('统计只在 assessment_records ar 上聚合，且带软删过滤与别名', async () => {
    await svc.getExamStats({ dept_id: 9 });
    const sql = sqlAt(0);
    expect(sql).toContain('FROM assessment_records ar');
    expect(sql).toContain('ar.is_deleted = false');
    expect(sql).not.toContain('training_records');
    expect(sql).toContain('FILTER (WHERE ar.is_pass = true)');
  });
});

describe('A2-3 考试类型词表与规则文件对齐', () => {
  test('词表包含 practical 与 retake，不再包含历史别名 practice', () => {
    const codes = svc.examTypeOptions().map((o) => o.code);
    expect(codes).toContain('theory');
    expect(codes).toContain('practical');
    expect(codes).toContain('comprehensive');
    expect(codes).toContain('retake');
    expect(codes).not.toContain('practice');
    expect(svc.EXAM_TYPES).toContain('practical');
    expect(svc.EXAM_TYPES).not.toContain('practice');
  });

  test('历史别名 practice 归一为 practical（写入折叠，读取不改动存量）', () => {
    expect(svc.normalizeExamType('practice')).toBe('practical');
    expect(svc.normalizeExamType(' practical ')).toBe('practical');
    expect(svc.normalizeExamType('unknown-x')).toBe('unknown-x');
    expect(svc.normalizeExamType(null)).toBeNull();
  });

  test('新增 practical 成功并落库为 practical（基线会以「必须为 theory, practice...」拒绝）', async () => {
    pool.query.mockResolvedValueOnce({
      rows: [{ id: '91', assessment_type: 'practical', assessment_title: '实操' }],
    });
    const r = await svc.createExamResult(
      { assessment_title: '实操考核', assessment_type: 'practical', score: 80 },
      { id: 8, username: 'admin' },
    );
    expect(r.error).toBeUndefined();
    expect(paramsAt(0)).toContain('practical');
    expect(paramsAt(0)).not.toContain('practice');
  });

  test('新增时传历史别名 practice 归一后落库，不再报错', async () => {
    pool.query.mockResolvedValueOnce({ rows: [{ id: '92', assessment_type: 'practical' }] });
    const r = await svc.createExamResult(
      { assessment_title: '实操考核', assessment_type: 'practice', score: 80 },
      { id: 8 },
    );
    expect(r.error).toBeUndefined();
    expect(paramsAt(0)).toContain('practical');
  });

  test('编辑库中存量 practical 行不再被拒（基线缺陷：无法修改实操考核成绩）', async () => {
    pool.query
      .mockResolvedValueOnce({ rows: [{ id: '91', assessment_type: 'practical', score: '70', pass_score: '70', status: 'completed' }] })
      .mockResolvedValueOnce({ rows: [{ id: '91', assessment_type: 'practical', score: '88', pass_score: '70', is_pass: true, status: 'completed' }] });
    const r = await svc.updateExamResult(91, { assessment_type: 'practical', score: 88 }, { id: 8 });
    expect(r.error).toBeUndefined();
    expect(r.row.score).toBe(88);
    const updateSql = sqlAt(1);
    expect(updateSql).toContain('assessment_type = $');
    expect(paramsAt(1)).toContain('practical');
  });

  test('真正非法的类型仍然在写库前被拒绝', async () => {
    const r = await svc.createExamResult({ assessment_title: 'x', assessment_type: 'bogus' }, { id: 8 });
    expect(r.error).toBe(-3);
    expect(pool.query).not.toHaveBeenCalled();
  });
});

describe('A2-4 及格线缺省取规则 defaultPassScore', () => {
  test('practical 缺省 70、theory 缺省 60，不写死 60', async () => {
    pool.query.mockResolvedValue({ rows: [{ id: '93' }], rowCount: 1 });
    await svc.createExamResult({ assessment_title: 'A', assessment_type: 'practical', score: 65 }, { id: 8 });
    const practicalPass = paramsAt(0)[13];
    pool.query.mockClear();
    pool.query.mockResolvedValue({ rows: [{ id: '94' }], rowCount: 1 });
    await svc.createExamResult({ assessment_title: 'B', assessment_type: 'theory', score: 65 }, { id: 8 });
    const theoryPass = paramsAt(0)[13];
    expect(Number(practicalPass)).toBe(70);
    expect(Number(theoryPass)).toBe(60);
  });

  test('显式传入 pass_score 时以显式值为准', async () => {
    pool.query.mockResolvedValue({ rows: [{ id: '95' }], rowCount: 1 });
    await svc.createExamResult(
      { assessment_title: 'C', assessment_type: 'practical', score: 65, pass_score: 60 },
      { id: 8 },
    );
    expect(Number(paramsAt(0)[13])).toBe(60);
    expect(paramsAt(0)[14]).toBe(true); // 65 >= 60
  });
});

describe('A2-5 路由权限矩阵（后端鉴权，非前端隐藏按钮）', () => {
  const router = require('../routes/training-assessment');

  test('成绩修改权不再默认授予全部培训记录维护人员', () => {
    expect(router.EXAM_PERMISSIONS.update).toEqual(['admin', 'hse_manager']);
    expect(router.EXAM_PERMISSIONS.update).not.toContain('production');
    expect(router.EXAM_PERMISSIONS.remove).toEqual(['admin', 'hse_manager']);
    expect(router.EXAM_PERMISSIONS.create).toContain('production');
  });

  test('只读与登记权限相对基线未被扩大', () => {
    expect(router.EXAM_PERMISSIONS.read).toEqual(['admin', 'hse_manager', 'production', 'hr']);
    expect(router.EXAM_PERMISSIONS.create).toEqual(['admin', 'hse_manager', 'production']);
    expect(router.EXAM_PERMISSIONS.create).not.toContain('hr');
    expect(router.EXAM_PERMISSIONS.read).not.toContain('township_manager');
  });

  test('每个 exam-results 路由都挂了真实鉴权中间件（不只是业务 handler）', () => {
    const targets = router.stack
      .filter((l) => l.route && l.route.path.startsWith('/exam-results'))
      .map((l) => ({ path: l.route.path, methods: Object.keys(l.route.methods), handlers: l.route.stack.length }));
    expect(targets.length).toBeGreaterThanOrEqual(7);
    for (const t of targets) {
      expect(t.handlers).toBeGreaterThanOrEqual(2); // 鉴权中间件 + 业务 handler
    }
    const paths = targets.map((t) => t.path);
    expect(paths).toContain('/exam-results');
    expect(paths).toContain('/exam-results/stats');
    expect(paths).toContain('/exam-results/options');
    expect(paths).toContain('/exam-results/:id');
  });

  test('固定路径（options / stats / training-record）注册在 /:id 之前，不被参数路由吞掉', () => {
    const paths = router.stack.filter((l) => l.route).map((l) => l.route.path);
    const idIdx = paths.indexOf('/exam-results/:id');
    expect(paths.indexOf('/exam-results/options')).toBeLessThan(idIdx);
    expect(paths.indexOf('/exam-results/stats')).toBeLessThan(idIdx);
    expect(paths.indexOf('/exam-results/training-record/:trainingRecordId')).toBeLessThan(idIdx);
  });
});

describe('A2-6 越权必须是真实 HTTP 403', () => {
  const loadWithMockedService = (updateResult) => {
    jest.resetModules();
    jest.doMock('../services/examService', () => ({
      updateExamResult: jest.fn().mockResolvedValue(updateResult),
      EXAM_STATUSES: [],
      examTypeOptions: () => [],
      listOrgUnitOptions: async () => [],
    }));
    // eslint-disable-next-line global-require
    const r = require('../routes/training-assessment');
    return r;
  };

  const callPut = async (router, res) => {
    const layer = router.stack.find(
      (l) => l.route && l.route.path === '/exam-results/:id' && l.route.methods.put,
    );
    const handler = layer.route.stack[layer.route.stack.length - 1].handle;
    await handler({ params: { id: '5' }, body: {}, user: { id: 1, role: 'admin' } }, res);
  };

  const makeRes = () => {
    const res = {
      statusCode: 200,
      body: null,
      status(code) { this.statusCode = code; return this; },
      json(payload) { this.body = payload; return this; },
    };
    return res;
  };

  afterEach(() => {
    jest.dontMock('../services/examService');
  });

  test('服务层返回组织范围越权时，HTTP 状态码为 403（不是 200 + 业务码）', async () => {
    const router = loadWithMockedService({ error: 403, message: '无权访问该组织范围的考试结果' });
    const res = makeRes();
    await callPut(router, res);
    expect(res.statusCode).toBe(403);
    expect(res.body.code).toBe(403);
  });

  test('业务校验错误（-3）保持 HTTP 200 + 业务码，不误报为鉴权失败', async () => {
    const router = loadWithMockedService({ error: -3, message: 'score 必须为非负数字' });
    const res = makeRes();
    await callPut(router, res);
    expect(res.statusCode).toBe(200);
    expect(res.body.code).toBe(-3);
  });

  test('路由模块可被 express 挂载（无语法/依赖自启动问题）', () => {
    const app = express();
    const router = loadWithMockedService({ ok: true });
    expect(() => app.use('/api/training-assessment', router)).not.toThrow();
  });
});
