'use strict';

/**
 * FIX08 WP-G 专项回归测试：
 * 1) MockAttachmentStorage 支持 COS_MOCK_BASE_URL（本机回环地址），不改变默认 mock-cos.local，生产禁 mock；
 * 2) r04 历史迁移保留作废记录状态（voided / 已作废），未知状态 fail-closed 且不写业务表。
 */
const { createStorageFromEnv, MockAttachmentStorage } = require('../services/attachmentStorage');
const { applyFormalActivity } = require('../scripts/r04-legacy-migration');

describe('FIX08 WP-G attachmentStorage COS_MOCK_BASE_URL', () => {
  test('mock driver honors explicit COS_MOCK_BASE_URL loopback', async () => {
    const storage = createStorageFromEnv({
      NODE_ENV: 'development',
      ATTACHMENT_STORAGE_DRIVER: 'mock',
      COS_BUCKET: 'fix08-mock-bucket',
      COS_MOCK_BASE_URL: 'http://127.0.0.1:9000',
    });
    expect(storage).toBeInstanceOf(MockAttachmentStorage);
    const url = await storage.getSignedUrl({ bucket: 'fix08-mock-bucket', key: 'training_activity/a.jpg', expiresInSeconds: 60 });
    expect(url.startsWith('http://127.0.0.1:9000/fix08-mock-bucket/training_activity/a.jpg?')).toBe(true);
  });

  test('mock driver default base URL unchanged and production refuses mock', () => {
    const storage = createStorageFromEnv({ NODE_ENV: 'test', ATTACHMENT_STORAGE_DRIVER: 'mock' });
    expect(storage.baseUrl).toBe('https://mock-cos.local');
    expect(() => createStorageFromEnv({ NODE_ENV: 'production', ATTACHMENT_STORAGE_DRIVER: 'mock' })).toThrow('生产环境默认禁止启用 mock 附件存储驱动');
  });
});

describe('FIX08 WP-G legacy migration record_status preservation', () => {
  function fakeClient(capture) {
    return {
      query: jest.fn(async (sql, params) => {
        if (/FROM public\.employee/.test(sql)) return { rows: [{ id: 11, employee_code: 'E001', name: '测试员工', department: '宁津镇' }] };
        if (/INSERT INTO public\.training_activity_records/.test(sql)) { capture.insertSql = sql; capture.insertParams = params; return { rows: [{ id: 321 }] }; }
        if (/UPDATE public\.legacy_migration_records/.test(sql)) return { rows: [] };
        return { rows: [] };
      }),
    };
  }
  function item(payload, legacyId = 'legacy-1') {
    return { source: 'h5', entity: 'activity', legacyId, normalized: { payload } };
  }
  const base = { clientRequestId: 'r1', activityKind: 'daily_training', stateCode: 'uploaded', month: '2026-11', town: '宁津镇', employeeCode: 'E001' };

  test.each([['voided'], ['已作废']])('preserves historical voided status %s', async (recordStatus) => {
    const cap = {};
    const res = await applyFormalActivity(fakeClient(cap), { batchId: 'b1', v: item({ ...base, recordStatus }), lineNo: 1 });
    expect(res).toMatchObject({ ok: true, pgId: 321, recordStatus: 'voided' });
    expect(cap.insertParams[cap.insertParams.length - 1]).toBe('voided');
    expect(cap.insertSql).toContain('ON CONFLICT (client_request_id) DO NOTHING');
    expect(cap.insertSql).not.toContain('record_status = EXCLUDED.record_status');
  });

  test('defaults active on first import and accepts explicit active', async () => {
    for (const payload of [base, { ...base, recordStatus: 'active' }]) {
      const cap = {};
      const res = await applyFormalActivity(fakeClient(cap), { batchId: 'b1', v: item(payload), lineNo: 1 });
      expect(res.ok).toBe(true);
      expect(cap.insertParams[cap.insertParams.length - 1]).toBe('active');
    }
  });

  test('missing status on first import is distinguishable from explicit active', async () => {
    const cap = {};
    const res = await applyFormalActivity(fakeClient(cap), { batchId: 'b1', v: item(base), lineNo: 1 });
    expect(res).toMatchObject({ ok: true, recordStatus: 'active', decision: 'IMPORTED_ACTIVE_MISSING_STATUS' });
  });

  test('unknown recordStatus fails closed before any insert', async () => {
    const cap = {};
    const res = await applyFormalActivity(fakeClient(cap), { batchId: 'b1', v: item({ ...base, recordStatus: 'archived' }), lineNo: 1 });
    expect(res).toMatchObject({ ok: false, code: 'INVALID_RECORD_STATUS' });
    expect(cap.insertSql).toBeUndefined();
  });
});