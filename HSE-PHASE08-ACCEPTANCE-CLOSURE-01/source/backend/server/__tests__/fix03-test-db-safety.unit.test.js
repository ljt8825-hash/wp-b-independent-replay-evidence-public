'use strict';

const safety = require('../scripts/lib/fix03-test-safety.cjs');

function mockClient(rows) {
  const calls = [];
  return {
    calls,
    async query(sql, params) { calls.push({ sql: String(sql), params }); return { rows: [rows.shift()] }; },
  };
}
const base = { host: '127.0.0.1', port: 55433, user: 'postgres', database: 'test_hse_fix03_e2e' };
const goodRow = { database: 'test_hse_fix03_e2e', username: 'postgres', server_addr: '127.0.0.1/32', server_port: 55433, listening_port: '55433', version: 'PostgreSQL 17.10 on x86_64', in_recovery: false };
const isWriteSql = (sql) => /^\s*(INSERT|UPDATE|DELETE|ALTER|DROP|CREATE|TRUNCATE)\b/i.test(sql);

describe('FIX03 acceptance fix01 WP-A test database safety guards', () => {
  test('rejects non-whitelisted DB names and production DB before connection', () => {
    for (const database of ['postgres', 'safety_dashboard', 'hse_production', 'test_other', 'test_hse_fix03_e2e_evil', '']) {
      expect(() => safety.validateTargetConfig({ ...base, database })).toThrow(/非白名单测试数据库/);
    }
  });

  test('rejects remote host, non-whitelisted port and non-whitelisted user', () => {
    expect(() => safety.validateTargetConfig({ ...base, host: '10.0.0.5' })).toThrow(/非回环数据库主机/);
    expect(() => safety.validateTargetConfig({ ...base, host: 'localhost.evil.com' })).toThrow(/非回环数据库主机/);
    expect(() => safety.validateTargetConfig({ ...base, port: 5432 })).toThrow(/非白名单测试端口/);
    expect(() => safety.validateTargetConfig({ ...base, port: 55432 })).toThrow(/非白名单测试端口/);
    expect(() => safety.validateTargetConfig({ ...base, user: 'hse_app' })).toThrow(/非白名单测试用户/);
  });

  test('valid target returns normalized config', () => {
    expect(safety.validateTargetConfig(base)).toEqual(base);
  });

  test('verifies live identity using SELECT only before any write', async () => {
    const c = mockClient([goodRow]);
    const id = await safety.verifyDatabaseIdentity(c, base);
    expect(id.verifiedBeforeWrite).toBe(true);
    expect(id.serverPort).toBe(55433);
    expect(c.calls.every((x) => !isWriteSql(x.sql))).toBe(true);
    expect(c.calls[0].sql).toMatch(/current_database\(\)/);
    expect(c.calls[0].sql).toMatch(/inet_server_addr\(\)/);
    expect(c.calls[0].sql).toMatch(/inet_server_port\(\)/);
  });

  test.each([
    ['unknown identity', null, 'TEST_DB_IDENTITY_UNKNOWN'],
    ['database mismatch', { ...goodRow, database: 'test_hse_fix03_safety' }, 'TEST_DB_NAME_MISMATCH'],
    ['remote server / port forwarding', { ...goodRow, server_addr: '10.1.2.3/32' }, 'TEST_DB_REMOTE_SERVER'],
    ['null server addr (unconfirmed identity)', { ...goodRow, server_addr: null }, 'TEST_DB_REMOTE_SERVER'],
    ['port mismatch', { ...goodRow, server_port: 55434 }, 'TEST_DB_SERVER_PORT_MISMATCH'],
    ['listening port mismatch', { ...goodRow, listening_port: '5432' }, 'TEST_DB_SERVER_PORT_MISMATCH'],
    ['user mismatch', { ...goodRow, username: 'other' }, 'TEST_DB_USER_MISMATCH'],
    ['non-PG17 version', { ...goodRow, version: 'PostgreSQL 16.0' }, 'TEST_DB_VERSION_UNSUPPORTED'],
    ['standby instance', { ...goodRow, in_recovery: true }, 'TEST_DB_STANDBY_REJECTED'],
  ])('rejects %s before any write SQL', async (_name, row, code) => {
    const c = mockClient([row]);
    await expect(safety.verifyDatabaseIdentity(c, base)).rejects.toMatchObject({ code });
    expect(c.calls.filter((x) => isWriteSql(x.sql))).toHaveLength(0);
    expect(c.calls).toHaveLength(1);
  });

  test('namespace collision rejects and issues SELECT-only probes', async () => {
    const c = {
      calls: [],
      async query(sql) { c.calls.push(String(sql)); return String(sql).includes('public.employee') ? { rows: [{ '?column?': 1 }] } : { rows: [] }; },
    };
    const ident = safety.makeTestIdentities('FIX03-TEST-COLLISION', 1700000000000);
    await expect(safety.assertNamespaceUnused(c, ident, { runTag: 'FIX03-TEST-COLLISION' })).rejects.toMatchObject({ code: 'TEST_NAMESPACE_COLLISION' });
    expect(c.calls.every((s) => /^\s*SELECT\b/i.test(s))).toBe(true);
    expect(c.calls.some((s) => isWriteSql(s))).toBe(false);
  });

  test('legacy ID-only manifest is rejected before any cleanup SQL', async () => {
    const calls = [];
    const c = { async query(sql) { calls.push(String(sql)); return { rowCount: 1 }; } };
    const m = { runTag: 'FIX03-RUN-X', appid: 'wx_local_x', phones: ['13900000001'], openids: ['mock_FIX03_x'], employeeIds: [101], userIds: [201], hazardIds: [301], patrolIds: [401], attachmentIds: [501] };
    await expect(safety.cleanupRun(c, m)).rejects.toMatchObject({ code: 'TEST_CLEANUP_MANIFEST_UNPROVEN' });
    expect(calls).toHaveLength(0);
  });

  test('strict cleanup preserves rows whose ownership proof does not match', async () => {
    const runManifest = require('../scripts/lib/fix03-run-manifest.cjs');
    const calls = [];
    const m = runManifest.createManifest({ runTag: 'FIX03-RUN-X', db: { ...base, database: 'test_hse_fix03_e2e' }, appid: 'wx_local_x', identities: { phones: ['13900000001'], employeeCodes: ['E1'], openids: { new: 'mock_x' } } });
    runManifest.addRecord(m, 'hazard', { id: 301, descriptionPrefix: 'FIX03-RUN-X', clientRequestId: 'cid-x' }, 'hazardIds');
    const c = {
      async query(sql) {
        calls.push({ sql: String(sql) });
        if (/FROM public\.hazards WHERE description LIKE/.test(sql)) return { rows: [] };
        if (/SELECT id, phone, employee_code FROM public\.employee/.test(sql)) return { rows: [] };
        if (/SELECT id, username, phone, employee_id FROM public\.users/.test(sql)) return { rows: [] };
        if (/SELECT id, appid, openid, user_id, employee_id FROM public\.wechat_user_bindings/.test(sql)) return { rows: [] };
        if (/SELECT id, client_request_id, submitter_employee_id FROM public\.grid_inspection_records WHERE submitter_employee_id/.test(sql)) return { rows: [] };
        if (/SELECT id, uploader_user_id, object_key FROM public\.biz_attachments WHERE uploader_user_id/.test(sql)) return { rows: [] };
        if (/SELECT id, description, client_request_id FROM public\.hazards/.test(sql)) return { rows: [{ id: 301, description: 'OTHER OWNER', client_request_id: 'cid-x' }] };
        if (/SELECT count\(\*\)::int AS n/.test(sql)) return { rows: [{ n: 0 }] };
        return { rows: [], rowCount: 0 };
      },
    };
    const r = await runManifest.cleanupRunStrict(c, m);
    // FIX03 WP-A: preserved rows require manual review and must not be
    // reported as automatic success; residual set is empty for owned rows.
    expect(r.ok).toBe(false);
    expect(r.residualZero).toBe(true);
    expect(r.manualReviewRequired).toBe(true);
    expect(r.preservedUncertain).toEqual([expect.objectContaining({ kind: 'hazard', id: 301 })]);
    expect(calls.some((x) => /DELETE FROM public\.hazards/.test(x.sql))).toBe(false);
  });
});
