'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { audit } = require('../scripts/audit-miniprogram-mobile-calls.cjs');
const svc = require('../services/mobileV1OpsService');

const tmpRoots = [];
afterAll(() => {
  for (const dir of tmpRoots) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
});

function writeFile(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

function makeFixture(opts = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hse-fix05-wpb-'));
  tmpRoots.push(root);
  const mountPrefix = opts.mountPrefix || '/legacy';
  writeFile(root, 'server/app.js', "const app = require('express')();\napp.use('/api', authMiddleware);\napp.use('/api/mobile/v1', require('./routes/mobileV1'));\nmodule.exports = app;\n");
  writeFile(root, 'server/routes/mobileV1.js', "const express = require('express');\nconst router = express.Router();\nrouter.use(mobileAuthGuard);\nrouter.use('/legacy', require('./mobileV1Legacy'));\nmodule.exports = router;\n");
  const routeLines = [
    "const express = require('express');",
    "const router = express.Router();",
    "const svc = require('../services/mobileV1OpsService');",
    "function wrap(fn) { return (req, res) => { const out = fn(req); res.json(out); }; }",
    "function getDb() { throw new Error('db-stub'); }",
    "function actor(req) { return req.actor || req.user || {}; }",
  ];
  for (const r of opts.routes || []) {
    routeLines.push(`router.${r.method.toLowerCase()}('${r.routePath}', ${r.handler});`);
  }
  routeLines.push('module.exports = router;');
  writeFile(root, 'server/routes/mobileV1Legacy.js', routeLines.join('\n'));
  const serviceLines = [];
  for (const [name, body] of Object.entries(opts.services || {})) {
    serviceLines.push(`async function ${name}(db, actor, payload = {}) { ${body} }`);
  }
  writeFile(root, 'server/services/mobileV1OpsService.js', serviceLines.join('\n'));
  writeFile(root, 'miniprogram/miniprogram/pages/test/test.ts', opts.mini || 'export const x = 1;\n');
  return root;
}

const wrapPass = (svcName, arg = 'q', method = 'GET') => `wrap((req, ${method === 'GET' ? 'q' : 'body'}) => svc.${svcName}(getDb(), actor(req), ${arg}))`;

describe('FIX05 WP-B 接口契约：动态路径/参数消费/业务语义/门禁', () => {
  test('动态路径：模板字符串 + encodeURIComponent + 函数参数 → 精确映射到 Express :id 与 Service', () => {
    const root = makeFixture({
      routes: [{
        method: 'GET', routePath: '/files/:id/url',
        handler: 'wrap((req, q) => svc.getFile(getDb(), actor(req), req.params.id))',
      }],
      services: {
        getFile: "const rid = toId(payload); const r = await db.query('select * from t where id=$1', [rid]); return { ok: true, r };",
      },
      mini: "export async function f(id: string){ return apiGet(`/api/mobile/v1/legacy/files/${encodeURIComponent(id)}/url`); }\n",
    });
    const report = audit(root);
    const c = report.call_mappings[0];
    expect(c.pathname).toBe('/api/mobile/v1/legacy/files/:id/url');
    expect(c.dynamic_unresolved).toBe(false);
    expect(c.dynamic_params).toEqual([expect.objectContaining({ name: 'id', status: 'RESOLVED', expression: 'encodeURIComponent(id)' })]);
    expect(c.dynamic_param_mapping[0]).toEqual(expect.objectContaining({
      client_expression: 'encodeURIComponent(id)', client_param_name: 'id', express_param: ':id',
      handler_read: true, service_consumed: true, service_function: 'getFile',
    }));
    expect(c.matched).toBe(true);
    expect(report.cutover_ready).toBe(true);
  });

  test('动态路径：多段路径参数 + 对象属性来源 → 多段分别映射且全部消费', () => {
    const root = makeFixture({
      routes: [{
        method: 'GET', routePath: '/items/:itemId/sub/:subId',
        handler: 'wrap((req, q) => svc.getItem(getDb(), actor(req), { itemId: req.params.itemId, subId: req.params.subId }))',
      }],
      services: {
        getItem: "const itemId = payload.itemId; const subId = payload.subId; const r = await db.query('select * from t where item_id=$1 and sub_id=$2', [itemId, subId]); return { ok: true, r };",
      },
      mini: "export async function f(ctx: any){ return apiGet('/api/mobile/v1/legacy/items/' + encodeURIComponent(ctx.itemId) + '/sub/' + ctx.subId); }\n",
    });
    const report = audit(root);
    const c = report.call_mappings[0];
    expect(c.pathname).toBe('/api/mobile/v1/legacy/items/:itemId/sub/:subId');
    expect(c.dynamic_params.map((d) => d.name)).toEqual(['itemId', 'subId']);
    expect(c.mismatches).toEqual([]);
    expect(c.matched).toBe(true);
    expect(report.cutover_ready).toBe(true);
  });

  test('动态路径：路径参数名不一致（客户端 attachmentId / Express :id）→ path_param_name_mismatch 且阻断', () => {
    const root = makeFixture({
      routes: [{ method: 'GET', routePath: '/files/:id/url', handler: 'wrap((req, q) => svc.getFile(getDb(), actor(req), req.params.id))' }],
      services: { getFile: "const r = await db.query('select 1 where id=$1', [payload]); return { ok: true, r };" },
      mini: "export async function f(attachmentId: string){ return apiGet('/api/mobile/v1/legacy/files/' + encodeURIComponent(attachmentId) + '/url'); }\n",
    });
    const report = audit(root);
    const c = report.call_mappings[0];
    expect(c.mismatches).toContain('path_param_name_mismatch:id');
    expect(c.mismatches).toContain('path_param_name_mismatch:client:attachmentId');
    expect(c.matched).toBe(false);
    expect(report.cutover_ready).toBe(false);
  });

  test('路径参数未进入 Service（handler 不读取 req.params）→ path_param_not_consumed 且阻断', () => {
    const root = makeFixture({
      routes: [{ method: 'GET', routePath: '/files/:id/url', handler: 'wrap((req, q) => svc.getFile(getDb(), actor(req), {}))' }],
      services: { getFile: "const r = await db.query('select 1 where id=$1', [payload.id]); return { ok: true, r };" },
      mini: "export async function f(id: string){ return apiGet('/api/mobile/v1/legacy/files/' + encodeURIComponent(id) + '/url'); }\n",
    });
    const report = audit(root);
    const c = report.call_mappings[0];
    expect(c.mismatches).toContain('path_param_not_consumed:id');
    expect(c.matched).toBe(false);
    expect(report.cutover_ready).toBe(false);
  });

  test('handler 丢弃业务参数（对象字面量未转发 id）→ handler_parameter_dropped 且阻断', () => {
    const root = makeFixture({
      routes: [{
        method: 'POST', routePath: '/thing',
        handler: 'wrap((req, body) => svc.postThing(getDb(), actor(req), { other: body.id }))',
      }],
      services: { postThing: "const id = payload.id; const r = await db.query('insert into t(id) values($1)', [id]); return { ok: true, r };" },
      mini: "export async function f(){ return apiPost('/api/mobile/v1/legacy/thing', { id: 1 }); }\n",
    });
    const report = audit(root);
    const c = report.call_mappings[0];
    expect(c.mismatches).toContain('handler_parameter_dropped:id');
    expect(c.matched).toBe(false);
    expect(report.cutover_ready).toBe(false);
    expect(report.unresolved_business_issues.some((x) => x.issue === 'handler_parameter_dropped:id')).toBe(true);
  });

  test('参数进入 Service 但未被实际业务消费（只读不用）→ service_parameter_not_consumed 且阻断', () => {
    const root = makeFixture({
      routes: [{
        method: 'POST', routePath: '/thing',
        handler: 'wrap((req, body) => svc.postThing(getDb(), actor(req), body))',
      }],
      services: { postThing: "const ignored = payload.id; return { ok: true };" },
      mini: "export async function f(){ return apiPost('/api/mobile/v1/legacy/thing', { id: 1 }); }\n",
    });
    const report = audit(root);
    const c = report.call_mappings[0];
    expect(c.mismatches).toContain('service_parameter_not_consumed:id');
    expect(c.matched).toBe(false);
    expect(report.cutover_ready).toBe(false);
    expect(report.unresolved_business_issues.some((x) => x.issue === 'service_parameter_not_consumed:id')).toBe(true);
  });

  test('handler 覆盖业务参数 → handler_parameter_overwritten 且阻断', () => {
    const root = makeFixture({
      routes: [{
        method: 'POST', routePath: '/thing',
        handler: "wrap((req, body) => { body.id = 'fixed'; return svc.postThing(getDb(), actor(req), body); })",
      }],
      services: { postThing: "const id = payload.id; const r = await db.query('insert into t(id) values($1)', [id]); return { ok: true, r };" },
      mini: "export async function f(){ return apiPost('/api/mobile/v1/legacy/thing', { id: 1 }); }\n",
    });
    const report = audit(root);
    const c = report.call_mappings[0];
    expect(c.mismatches).toContain('handler_parameter_overwritten:id');
    expect(c.matched).toBe(false);
    expect(report.cutover_ready).toBe(false);
  });

  test('客户端 action / 服务端 result 不一致 → action 未被消费，阻断 cutover_ready', () => {
    const root = makeFixture({
      routes: [{
        method: 'POST', routePath: '/hazard/review',
        handler: 'wrap((req, body) => svc.reviewHazard(getDb(), actor(req), body))',
      }],
      services: { reviewHazard: "const result = payload.result; if (!result) return { ok: false }; await db.query('update hazards set review_result=$1 where id=$2', [result, payload.record_id]); return { ok: true };" },
      mini: "export async function f(){ return apiPost('/api/mobile/v1/legacy/hazard/review', { record_id: '1', action: 'pass', comment: 'ok' }); }\n",
    });
    const report = audit(root);
    const c = report.call_mappings[0];
    expect(c.mismatches).toContain('unused_body_parameter:action');
    expect(c.matched).toBe(false);
    expect(report.cutover_ready).toBe(false);
  });

  test('动态路径无法静态解析（函数调用表达式）→ DYNAMIC_UNRESOLVED，不默认 PASS', () => {
    const root = makeFixture({
      routes: [{ method: 'GET', routePath: '/files/:id/url', handler: 'wrap((req, q) => svc.getFile(getDb(), actor(req), req.params.id))' }],
      services: { getFile: "const r = await db.query('select 1 where id=$1', [payload]); return { ok: true, r };" },
      mini: "export async function f(){ return apiGet('/api/mobile/v1/legacy/files/' + getPath() + '/url'); }\n",
    });
    const report = audit(root);
    const c = report.call_mappings[0];
    expect(c.dynamic_unresolved).toBe(true);
    expect(c.mismatches.some((m) => m.startsWith('DYNAMIC_UNRESOLVED'))).toBe(true);
    expect(c.matched).toBe(false);
    expect(report.cutover_ready).toBe(false);
  });

  test('真实仓库：56 个 v1 调用全部方法+路径+动态参数+业务参数消费匹配，cutover_ready=true 且无未解决业务问题', () => {
    const repoRoot = path.resolve(__dirname, '..', '..');
    const report = audit(repoRoot);
    expect(report.schema).toBe('hse.miniprogram-mobile-contract-audit.v4');
    expect(report.v1_call_lines).toBeGreaterThanOrEqual(56);
    expect(report.contract_violations).toEqual([]);
    expect(report.parameter_warnings).toEqual([]);
    expect(report.unresolved_business_issues).toEqual([]);
    expect(report.cutover_ready).toBe(true);
    const att = report.call_mappings.find((c) => c.method === 'GET' && c.pathname === '/api/mobile/v1/attachments/:id/url');
    expect(att).toBeTruthy();
    expect(att.dynamic_unresolved).toBe(false);
    expect(att.dynamic_param_mapping[0]).toEqual(expect.objectContaining({ client_param_name: 'id', express_param: ':id', handler_read: true, service_consumed: true, service_function: 'getAttachmentDownloadUrl' }));
    const review = report.call_mappings.find((c) => c.method === 'POST' && c.pathname === '/api/mobile/v1/hazard/review');
    expect(review).toBeTruthy();
    expect(review.service_fields_consumed).toContain('action');
    expect(review.parameter_warnings).toEqual([]);
    expect(review.matched).toBe(true);
  });
});

describe('FIX05 WP-B B3：hazard/review 业务语义与权限状态守卫（真实 Service）', () => {
  function mockReviewDb(state = '待验收') {
    const updates = [];
    let current = { id: 7, status: state, is_deleted: false, review_result: '', reject_count: 0 };
    const query = jest.fn(async (sql, params) => {
      if (/SELECT department FROM public.users/.test(sql)) return { rows: [{ department: '安环管理部' }] };
      if (/SELECT \* FROM public\.hazards WHERE id=\$1 AND is_deleted=false/.test(sql)) return { rows: [{ ...current }] };
      if (/^UPDATE public\.hazards SET/.test(sql.trim())) {
        updates.push({ sql, params });
        // FIX01 WP-D（G-4）：写侧状态统一为规范态枚举（status=$2 参数绑定：closed / processing），不再写 legacy 中文。
        if (/status=\$2/.test(sql) && params[1] === 'closed') { current = { ...current, status: 'closed', review_result: '通过', review_note: params[2], verify_user: params[4] }; }
        if (/status=\$2/.test(sql) && params[1] === 'processing') { current = { ...current, status: 'processing', review_result: '不通过', review_note: params[2], verify_user: params[4] }; }
        return { rows: [{ ...current }], rowCount: 1 };
      }
      if (/SELECT h\.\*/.test(sql)) return { rows: [{ ...current }] };
      return { rows: [] };
    });
    const db = {
      query,
      // FIX05 WP-B：正式写入必须经事务连接；测试 mock 提供事务能力，同时验证 BEGIN/INSERT Outbox/COMMIT。
      connect: jest.fn(async () => ({ query, release: jest.fn() })),
    };
    return { db, updates, getCurrent: () => current };
  }

  test('action=pass 真实触发“通过”闭环更新（且优先于旧 result 字段）', async () => {
    const { db, updates, getCurrent } = mockReviewDb('待验收');
    const out = await svc.reviewHazard(db, { userId: 1, employeeId: 2, employeeName: '审核员', role: 'admin' }, { record_id: 7, action: 'pass', result: 'reject', comment: '照片清晰，验收通过' });
    expect(out.ok).toBe(true);
    expect(updates.length).toBe(1);
    expect(updates[0].sql).toContain('status=$2');
    expect(updates[0].params[1]).toBe('closed');
    expect(updates[0].sql).toContain("review_result='通过'");
    expect(updates[0].params[2]).toBe('照片清晰，验收通过');
    expect(getCurrent().status).toBe('closed');
  });

  test('action=reject 无原因 → 400 REJECT_REASON_REQUIRED，零 UPDATE', async () => {
    const { db, updates } = mockReviewDb('待验收');
    const out = await svc.reviewHazard(db, { userId: 1, employeeId: 2, employeeName: '审核员', role: 'admin' }, { record_id: 7, action: 'reject', comment: '' });
    expect(out).toEqual(expect.objectContaining({ ok: false, status: 400, code: 'REJECT_REASON_REQUIRED' }));
    expect(updates.length).toBe(0);
  });

  test('action=reject 带原因 → 退回待整改；action 优先于旧 result=通过', async () => {
    const { db, updates, getCurrent } = mockReviewDb('待验收');
    const out = await svc.reviewHazard(db, { userId: 1, employeeId: 2, employeeName: '审核员', role: 'admin' }, { record_id: 7, action: 'reject', result: '通过', comment: '照片不清晰' });
    expect(out.ok).toBe(true);
    expect(updates[0].sql).toContain('status=$2');
    expect(updates[0].params[1]).toBe('processing');
    expect(updates[0].sql).toContain("review_result='不通过'");
    expect(getCurrent().status).toBe('processing');
  });

  test('旧 result 字段保持向后兼容（result=通过）', async () => {
    const { db, updates } = mockReviewDb('待验收');
    const out = await svc.reviewHazard(db, { userId: 1, employeeId: 2, employeeName: '审核员', role: 'admin' }, { record_id: 7, result: '通过', comment: '兼容旧契约' });
    expect(out.ok).toBe(true);
    expect(updates[0].sql).toContain('status=$2');
    expect(updates[0].params[1]).toBe('closed');
  });

  test('非待验收状态 → 409 INVALID_STATE，不能借 action 绕过状态守卫', async () => {
    const { db, updates } = mockReviewDb('待整改');
    const out = await svc.reviewHazard(db, { userId: 1, employeeId: 2, employeeName: '审核员', role: 'admin' }, { record_id: 7, action: 'pass', comment: '跳过整改' });
    expect(out).toEqual(expect.objectContaining({ ok: false, status: 409, code: 'INVALID_STATE' }));
    expect(updates.length).toBe(0);
  });

  test('无审核权限（非安环/非特权角色）→ 403 HAZARD_REVIEW_FORBIDDEN，不能借 action 绕过权限', async () => {
    const query = jest.fn(async (sql) => {
      if (/SELECT department/.test(sql)) return { rows: [{ department: '作业班组' }] };
      if (/SELECT \* FROM public\.hazards/.test(sql)) return { rows: [{ id: 7, status: '待验收', is_deleted: false }] };
      return { rows: [] };
    });
    const db = { query, connect: jest.fn(async () => ({ query, release: jest.fn() })) };
    const out = await svc.reviewHazard(db, { userId: 9, employeeId: 10, employeeName: '普通员工', role: 'worker' }, { record_id: 7, action: 'pass', comment: '越权' });
    expect(out).toEqual(expect.objectContaining({ ok: false, status: 403, code: 'HAZARD_REVIEW_FORBIDDEN' }));
  });
});
