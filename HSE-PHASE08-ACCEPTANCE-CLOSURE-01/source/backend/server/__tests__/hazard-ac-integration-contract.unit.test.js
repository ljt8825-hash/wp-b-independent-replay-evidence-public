/**
 * HSE-DESKTOP-HAZARD-CLOSURE-INTEGRATED-01 · A+C 集成契约测试（服务端侧）
 *
 * 真实链路：HTTP PUT /api/hazards/:id/{rectify,submit-review,review,close}
 *          → express router（真实 routes/hazards/main.js）
 *          → 薄 controller（真实 hazardController.js）
 *          → A 线服务（真实 hazardService.js）
 *          → 隔离 mock 的 pg client（零数据库连接、零生产写入）
 *
 * 目的：证明 C 页面实际调用的旧域 URL 会被 A 的状态保护真实覆盖，而不是仅靠源码字符串推断。
 * 权限中间件在本测试中 pass-through（权限事实另由 FIX-02 审计文档以 main 代码为准登记）。
 */
jest.mock('../config/db', () => ({
  pool: { query: jest.fn(), connect: jest.fn() },
  isConnected: jest.fn(() => true),
}));
jest.mock('../middleware/upload', () => ({
  getFileUrl: jest.fn((v) => v),
  fixFilenameEncoding: jest.fn((v) => v),
  uploadDocument: { single: jest.fn(() => (req, res, next) => next()) },
}));
jest.mock('../middleware/auth', () => ({
  requirePermission: jest.fn(() => (req, res, next) => next()),
  requireRole: jest.fn(() => (req, res, next) => next()),
}));
jest.mock('../routes/audit', () => ({ auditLog: jest.fn(() => Promise.resolve()) }));
jest.mock('../services/hseEventSyncService', () => ({ syncHazard: jest.fn(() => Promise.resolve()) }));
jest.mock('../services/notificationService', () => ({
  createNotification: jest.fn(() => Promise.resolve()),
}));
jest.mock('../config/hseRules', () => ({
  getHazardLevels: jest.fn(() => []),
  getHazardStatusFlow: jest.fn(() => []),
  getHazardSources: jest.fn(() => []),
  getHazardCategories: jest.fn(() => []),
  getHazardExpiryRules: jest.fn(() => ({})),
  getHazardResponsibilityMatrix: jest.fn(() => ({})),
}));

const express = require('express');
const request = require('supertest');
const { pool, isConnected } = require('../config/db');
const { auditLog } = require('../routes/audit');
const { createNotification } = require('../services/notificationService');
const hazardRoutes = require('../routes/hazards/main');

const app = express();
app.use(express.json());
// FIX01 WP-E：状态流转入口已强制要求真实登录操作人（FIX06-ACCEPTANCE-02）。
// 旧测试直接挂载路由且 auth 中间件为 pass-through，未注入 req.user，导致全部状态流转被拒。
// 仅为 rectify/submit-review 注入测试操作人，保持既有 close/review 边界用例语义不变。
app.use((req, res, next) => {
  if (/^\/api\/hazards\/\d+\/(rectify|submit-review)$/.test(req.path)) {
    req.user = { id: 1, username: 'tester', realName: '测试员' };
  }
  next();
});
app.use('/api/hazards', hazardRoutes);

/** 直接复用真实 pg client 替身，只模拟当前行状态与写入结果 */
function makeMockClient({ status = 'discovered', missing = false, updateShouldFail = false } = {}) {
  const state = { status, missing, updateShouldFail, updated: false };
  const sqlSteps = [];
  const client = {
    query: jest.fn(async (sql) => {
      const s = String(sql);
      sqlSteps.push(s);
      if (s === 'BEGIN' || s === 'COMMIT' || s === 'ROLLBACK') return { rows: [], rowCount: 0 };
      if (/FOR UPDATE/.test(s)) {
        if (state.missing) return { rows: [], rowCount: 0 };
        return { rows: [{ id: 9, status: state.status }], rowCount: 1 };
      }
      if (/\bUPDATE\s+hazards\b/.test(s)) {
        if (state.updateShouldFail) throw new Error('mock update failure');
        state.updated = true;
        const m = s.match(/SET status = '(\w+)'/);
        if (m) state.status = m[1];
        return {
          rows: [{
            id: 9, status: state.status, hazard_date: null, deadline_days: 30,
            description: '集成契约测试隐患', no: null, related_risk_id: 5, review_date: null,
          }],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 0 };
    }),
    release: jest.fn(),
  };
  return { client, state, sqlSteps };
}

beforeEach(() => {
  jest.clearAllMocks();
  isConnected.mockReturnValue(true);
  pool.query.mockResolvedValue({ rows: [], rowCount: 0 });
  pool.connect.mockReset();
});

describe('C 页面真实 URL → A 服务端保护（经 express 路由与 controller 的真实 HTTP 调用）', () => {
  test('1. discovered：PUT /api/hazards/9/rectify 成功，hazard 真实推进到 processing', async () => {
    const { client, state, sqlSteps } = makeMockClient({ status: 'discovered' });
    pool.connect.mockResolvedValue(client);

    const res = await request(app)
      .put('/api/hazards/9/rectify')
      .send({ correctorId: 3, rectification: '已整改', rectifyDate: '2026-11-29' });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, code: 0 });
    expect(state.status).toBe('processing');
    expect(state.updated).toBe(true);
    expect(sqlSteps[0]).toBe('BEGIN');
    expect(sqlSteps.some((s) => /FOR UPDATE/.test(s))).toBe(true);
    expect(sqlSteps.some((s) => /SET status = 'processing'/.test(s))).toBe(true);
    expect(sqlSteps).toContain('COMMIT');
    expect(sqlSteps.some((s) => /risk_sources/i.test(s))).toBe(false);
  });

  test('2. processing：PUT /api/hazards/9/submit-review 成功，推进到 pending_review', async () => {
    const { client, state, sqlSteps } = makeMockClient({ status: 'processing' });
    pool.connect.mockResolvedValue(client);

    const res = await request(app).put('/api/hazards/9/submit-review');

    expect(res.body).toMatchObject({ success: true, code: 0 });
    expect(state.status).toBe('pending_review');
    expect(sqlSteps.some((s) => /SET status = 'pending_review'/.test(s))).toBe(true);
    expect(sqlSteps).toContain('COMMIT');
  });

  test('3. discovered 直接提交复查：业务 -3，零 UPDATE，ROLLBACK，零审计/通知', async () => {
    const { client, state, sqlSteps } = makeMockClient({ status: 'discovered' });
    pool.connect.mockResolvedValue(client);

    const res = await request(app).put('/api/hazards/9/submit-review');

    expect(res.body).toMatchObject({ success: false, code: -3 });
    expect(state.updated).toBe(false);
    expect(sqlSteps.some((s) => /\bUPDATE\s+hazards\b/.test(s))).toBe(false);
    expect(sqlSteps).toContain('ROLLBACK');
    expect(auditLog).not.toHaveBeenCalled();
    expect(createNotification).not.toHaveBeenCalled();
  });

  test('4. pending_review 再次整改：业务 -3，零 UPDATE（C 页面此时也无按钮）', async () => {
    const { client, state, sqlSteps } = makeMockClient({ status: 'pending_review' });
    pool.connect.mockResolvedValue(client);
    const res = await request(app).put('/api/hazards/9/rectify').send({ rectification: 'x' });
    expect(res.body).toMatchObject({ success: false, code: -3 });
    expect(state.updated).toBe(false);
    expect(sqlSteps).toContain('ROLLBACK');
  });

  test('5. closed 整改与提交复查均拒绝：业务 -3，零 UPDATE', async () => {
    for (const path of ['rectify', 'submit-review']) {
      const { client, state, sqlSteps } = makeMockClient({ status: 'closed' });
      pool.connect.mockResolvedValue(client);
      const res = await request(app).put(`/api/hazards/9/${path}`).send({ rectification: 'x' });
      expect(res.body).toMatchObject({ success: false, code: -3 });
      expect(state.updated).toBe(false);
      expect(sqlSteps).toContain('ROLLBACK');
    }
  });

  test('6. 未知状态 fail-closed：既不能整改也不能提交复查', async () => {
    for (const path of ['rectify', 'submit-review']) {
      const { client, state, sqlSteps } = makeMockClient({ status: 'zombie_status' });
      pool.connect.mockResolvedValue(client);
      const res = await request(app).put(`/api/hazards/9/${path}`).send({ rectification: 'x' });
      expect(res.body).toMatchObject({ success: false, code: -3 });
      expect(state.updated).toBe(false);
      expect(sqlSteps).toContain('ROLLBACK');
    }
  });

  test('7. pending_review 调用 review 写入口：业务 -3，零连接、零 SQL、零审计', async () => {
    const res = await request(app)
      .put('/api/hazards/9/review')
      .send({ reviewResult: 'pass', reviewerId: 3 });
    expect(res.body).toMatchObject({ success: false, code: -3 });
    expect(pool.connect).not.toHaveBeenCalled();
    expect(pool.query).not.toHaveBeenCalled();
    expect(auditLog).not.toHaveBeenCalled();
  });

  test('8. 任意状态调用 close 写入口：业务 -3，零连接、零 SQL', async () => {
    const res = await request(app).put('/api/hazards/9/close');
    expect(res.body).toMatchObject({ success: false, code: -3 });
    expect(pool.connect).not.toHaveBeenCalled();
    expect(pool.query).not.toHaveBeenCalled();
  });

  test('9. 数据库不可用（内存降级）：状态写入 fail-closed，不伪造成功', async () => {
    isConnected.mockReturnValue(false);
    for (const path of ['rectify', 'submit-review']) {
      const res = await request(app).put(`/api/hazards/9/${path}`).send({ rectification: 'x' });
      expect(res.body).toMatchObject({ success: false, code: -1 });
      expect(res.body.message).toMatch(/内存降级模式不支持/);
    }
    expect(pool.connect).not.toHaveBeenCalled();
  });

  test('10. 事务中途失败：HTTP 返回 -1，hazard 状态无部分提交，已 ROLLBACK', async () => {
    const { client, state, sqlSteps } = makeMockClient({
      status: 'discovered', updateShouldFail: true,
    });
    pool.connect.mockResolvedValue(client);
    const res = await request(app).put('/api/hazards/9/rectify').send({ rectification: 'x' });
    expect(res.body).toMatchObject({ success: false, code: -1 });
    expect(state.updated).toBe(false);
    expect(state.status).toBe('discovered');
    expect(sqlSteps).toContain('ROLLBACK');
    expect(sqlSteps).not.toContain('COMMIT');
  });

  test('11. 通用编辑接口夹带 status / 复查字段被拒绝（页面普通表单无法越权改状态）', async () => {
    const res = await request(app).put('/api/hazards/9').send({ status: 'closed', reviewResult: 'pass' });
    expect(res.body).toMatchObject({ success: false, code: -3 });
    expect(pool.connect).not.toHaveBeenCalled();
  });

  test('12. A+C 集成候选未引入标准整改域路由（B 未合入的运行时证明）', async () => {
    const res = await request(app).get('/api/hse/hazard-rectification/hazard-records');
    expect(res.status).toBe(404);
  });

  test('13. C 页面所需四个旧域端点均真实存在（review/close 存在但恒 -3）', async () => {
    const paths = ['rectify', 'submit-review', 'review', 'close'];
    for (const p of paths) {
      const { client } = makeMockClient({ status: 'processing' });
      pool.connect.mockResolvedValue(client);
      const res = await request(app).put(`/api/hazards/9/${p}`).send({ rectification: 'x' });
      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('code');
    }
  });
});
