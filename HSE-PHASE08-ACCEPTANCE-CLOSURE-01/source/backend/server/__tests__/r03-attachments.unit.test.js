/**
 * R03 WP4 附件模块单元测试（纯内存 fake DB + Mock storage，绝不连接 PostgreSQL / 腾讯云 COS）
 */
'use strict';

jest.mock('../config/db', () => ({
  pool: {
    query: jest.fn(async () => {
      throw new Error('单元测试禁止连接真实 PostgreSQL');
    }),
    connect: jest.fn(async () => {
      throw new Error('单元测试禁止连接真实 PostgreSQL');
    }),
    on: jest.fn(),
    end: jest.fn(async () => {}),
  },
  testConnection: jest.fn(async () => false),
  isConnected: jest.fn(() => false),
}));

const https = require('https');
const { EventEmitter } = require('events');
const express = require('express');
const request = require('supertest');

const {
  MockAttachmentStorage,
  CosXmlStorage,
  createStorageFromEnv,
  signCosAuthorization,
} = require('../services/attachmentStorage');
const {
  validateImageBuffer,
  buildObjectKey,
  uploadAttachment,
  bindAttachments,
  canViewBoundBusiness,
  getAttachmentDownloadUrl,
  cleanupOrphanAttachments,
} = require('../services/attachmentService');
const attachmentsRouterModule = require('../routes/mobileV1Attachments');
const { ATTACHMENT_MAX_BYTES, ERRORS } = require('../constants/r03Contracts');
const { getPermissionsForRole } = require('../middleware/auth');
const { pool: mockedPool } = require('../config/db');

const { createMobileAttachmentsRouter } = attachmentsRouterModule;

const JPG_BUFFER = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(100, 1)]);
const PNG_BUFFER = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(64, 2)]);

afterEach(() => {
  jest.restoreAllMocks();
});

function createFakeDb() {
  const state = {
    attachments: [],
    activities: [],
    // FIX01 WP-A：补齐 patrol/hazard 业务记录夹具，使业务记录存在性校验在 fake DB 中可真实执行（断言不变）
    gridInspectionRecords: [{ id: 77, town: '青山镇', is_deleted: false }],
    hazardRecords: [{ id: 77, town: '青山镇', is_deleted: false }],
    users: [{ id: 101, department: '青山镇片区' }, { id: 104, department: '青山镇片区' }],
    // FIX02 WP-A：补齐 employee 表员工有效状态与部门夹具（供 employee_induction 记录存在性/软删/乡镇校验真实过滤，断言不变）
    employees: [{ id: 2003, department: '青山镇片区', is_deleted: false }],
    queries: [],
    nextId: 1,
    insertErrorOnce: null,
  };

  const query = async (sql, params = []) => {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    state.queries.push({ sql: s, params });

    if (state.insertErrorOnce && /^INSERT INTO public\.biz_attachments/i.test(s)) {
      const err = state.insertErrorOnce;
      state.insertErrorOnce = null;
      throw err;
    }

    if (/^INSERT INTO public\.biz_attachments/i.test(s)) {
      const [
        slot, storage_provider, bucket, object_key, original_name,
        mime_type, size_bytes, sha256, uploader_user_id, uploader_employee_id,
      ] = params;
      if (state.attachments.some((r) => r.object_key === object_key)) {
        throw new Error('duplicate key value violates unique constraint "ux_biz_attachments_object_key"');
      }
      const now = new Date();
      const row = {
        id: String(state.nextId++),
        biz_type: null,
        biz_id: null,
        slot: slot == null ? null : slot,
        sort_no: 0,
        storage_provider,
        bucket,
        object_key,
        original_name,
        mime_type,
        size_bytes,
        sha256,
        width: null,
        height: null,
        status: 'staging',
        uploader_user_id,
        uploader_employee_id,
        legacy_feishu_file_token: null,
        legacy_source_base: null,
        migration_batch_id: null,
        bound_at: null,
        created_at: now,
        updated_at: now,
      };
      state.attachments.push(row);
      return {
        rows: [{
          id: row.id,
          status: row.status,
          size_bytes: row.size_bytes,
          mime_type: row.mime_type,
          sha256: row.sha256,
          slot: row.slot,
          created_at: row.created_at,
        }],
        rowCount: 1,
      };
    }

    if (/^SELECT \* FROM public\.biz_attachments WHERE id = ANY\(\$1::bigint\[\]\) FOR UPDATE$/i.test(s)) {
      const wanted = new Set((params[0] || []).map((v) => String(v)));
      const rows = state.attachments.filter((r) => wanted.has(String(r.id))).map((r) => ({ ...r }));
      return { rows, rowCount: rows.length };
    }

    if (/^SELECT \* FROM public\.biz_attachments WHERE id = \$1$/i.test(s)) {
      const found = state.attachments.find((r) => String(r.id) === String(params[0]));
      return { rows: found ? [{ ...found }] : [], rowCount: found ? 1 : 0 };
    }

    if (/^UPDATE public\.biz_attachments SET status='bound', biz_type=\$2, biz_id=\$3, slot=\$4, bound_at=now\(\), updated_at=now\(\) WHERE id=\$1$/i.test(s)) {
      const row = state.attachments.find((r) => String(r.id) === String(params[0]));
      if (row) {
        row.status = 'bound';
        row.biz_type = params[1];
        row.biz_id = params[2];
        row.slot = params[3];
        row.bound_at = new Date();
        row.updated_at = new Date();
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }

    if (/^UPDATE public\.biz_attachments SET status='orphan', updated_at=now\(\) WHERE id=\$1 AND status='staging'$/i.test(s)) {
      const row = state.attachments.find((r) => String(r.id) === String(params[0]) && r.status === 'staging');
      if (row) {
        row.status = 'orphan';
        row.updated_at = new Date();
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }

    if (/^SELECT \* FROM public\.biz_attachments WHERE status='staging' AND created_at < now\(\) - \(\$1::int \* interval '1 day'\) ORDER BY created_at ASC LIMIT \$2$/i.test(s)) {
      const cutoff = Date.now() - Number(params[0]) * 24 * 60 * 60 * 1000;
      const limit = Number(params[1]);
      const rows = state.attachments
        .filter((r) => r.status === 'staging' && new Date(r.created_at).getTime() < cutoff)
        .sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime())
        .slice(0, limit)
        .map((r) => ({ ...r }));
      return { rows, rowCount: rows.length };
    }

    if (/^SELECT submitter_user_id, submitter_employee_id, subject_employee_id FROM public\.training_activity_records WHERE id = \$1$/i.test(s)) {
      const rec = state.activities.find((a) => String(a.id) === String(params[0]));
      return {
        rows: rec ? [{
          submitter_user_id: rec.submitter_user_id,
          submitter_employee_id: rec.submitter_employee_id,
          subject_employee_id: rec.subject_employee_id,
        }] : [],
        rowCount: rec ? 1 : 0,
      };
    }

    if (/^SELECT \* FROM public\.grid_inspection_records WHERE id = \$1$/i.test(s)) {
      const found = state.gridInspectionRecords.find((r) => Number(r.id) === Number(params[0]));
      return { rows: found ? [{ ...found }] : [], rowCount: found ? 1 : 0 };
    }
    if (/^SELECT \* FROM public\.hazards WHERE id = \$1$/i.test(s)) {
      const found = state.hazardRecords.find((r) => Number(r.id) === Number(params[0]));
      return { rows: found ? [{ ...found }] : [], rowCount: found ? 1 : 0 };
    }
    if (/^SELECT id, department, is_deleted FROM public\.employee WHERE id = \$1$/i.test(s)) {
      const e = state.employees.find((x) => Number(x.id) === Number(params[0]));
      return { rows: e ? [{ id: e.id, department: e.department, is_deleted: e.is_deleted }] : [], rowCount: e ? 1 : 0 };
    }
    if (/^SELECT department FROM public\.users WHERE id = \$1$/i.test(s)) {
      const u = state.users.find((x) => Number(x.id) === Number(params[0]));
      return { rows: u ? [{ department: u.department }] : [], rowCount: u ? 1 : 0 };
    }

    throw new Error(`FakeDb 收到未预期的 SQL: ${s}`);
  };

  return { state, query };
}

function buildApp({ db, storage, env = 'test' }) {
  const app = express();
  app.use((req, res, next) => {
    const raw = req.headers['x-test-user'];
    if (raw) {
      const u = JSON.parse(Buffer.from(String(raw), 'base64').toString('utf8'));
      req.user = { id: u.id, username: u.username || `u${u.id}`, role: u.role, realName: u.username || 'u', jti: 'test-jti' };
      req.actor = {
        userId: u.id,
        employeeId: u.employeeId != null ? u.employeeId : null,
        employeeCode: '001',
        employeeName: u.username || 'u',
        role: u.role,
        username: u.username || 'u',
      };
    }
    next();
  });
  app.use('/api/mobile/v1/attachments', createMobileAttachmentsRouter({ db, storage, env }));
  return app;
}

function asUser(user) {
  return Buffer.from(JSON.stringify(user)).toString('base64');
}

describe('attachmentStorage — MockAttachmentStorage', () => {
  test('put/get/delete 语义正确，delete 幂等', async () => {
    const storage = new MockAttachmentStorage({ bucket: 'b-test', baseUrl: 'https://mock-cos.local' });
    expect(storage.provider).toBe('mock');
    expect(storage.bucket).toBe('b-test');
    expect(storage.objects).toBeInstanceOf(Map);

    await storage.put({ bucket: storage.bucket, key: 'hse/test/k.jpg', body: JPG_BUFFER, contentType: 'image/jpeg' });
    expect(storage.objects.get('hse/test/k.jpg').equals(JPG_BUFFER)).toBe(true);
    const got = await storage.get({ bucket: storage.bucket, key: 'hse/test/k.jpg' });
    expect(Buffer.isBuffer(got)).toBe(true);
    expect(got.equals(JPG_BUFFER)).toBe(true);

    await storage.delete({ bucket: storage.bucket, key: 'hse/test/k.jpg' });
    await storage.delete({ bucket: storage.bucket, key: 'hse/test/k.jpg' });
    expect(storage.objects.has('hse/test/k.jpg')).toBe(false);
  });

  test('getSignedUrl 生成带 Expires/Signature 的 URL，不含 secret，TTL 封顶 600 秒且记录到 calls', async () => {
    const storage = new MockAttachmentStorage();
    const url = await storage.getSignedUrl({ bucket: storage.bucket, key: 'hse/test/a.jpg' });
    expect(url).toContain('Expires=');
    expect(url).toContain('Signature=');
    expect(url).not.toContain(storage._signingSecret);
    const expiresAt = Number(new URL(url).searchParams.get('Expires'));
    const nowSec = Math.floor(Date.now() / 1000);
    expect(expiresAt).toBeGreaterThanOrEqual(nowSec + 599);
    expect(expiresAt).toBeLessThanOrEqual(nowSec + 601);

    const lastCall = storage.calls[storage.calls.length - 1];
    expect(lastCall.method).toBe('getSignedUrl');
    expect(lastCall.expiresInSeconds).toBe(600);

    await storage.getSignedUrl({ bucket: storage.bucket, key: 'hse/test/a.jpg', expiresInSeconds: 3600 });
    expect(storage.calls[storage.calls.length - 1].expiresInSeconds).toBe(600);
  });

  test('failNext 仅让下一次指定方法抛错一次', async () => {
    const storage = new MockAttachmentStorage();
    storage.failNext('put', new Error('mock put failed once'));
    await expect(storage.put({ bucket: storage.bucket, key: 'a', body: JPG_BUFFER })).rejects.toThrow('mock put failed once');
    await expect(storage.put({ bucket: storage.bucket, key: 'a', body: JPG_BUFFER })).resolves.toBeDefined();

    storage.failNext('delete', new Error('mock delete failed once'));
    await expect(storage.delete({ bucket: storage.bucket, key: 'a' })).rejects.toThrow('mock delete failed once');
    await expect(storage.delete({ bucket: storage.bucket, key: 'a' })).resolves.toBeDefined();
  });
});

describe('attachmentStorage — COS XML 签名 / 配置 / 工厂', () => {
  const creds = {
    secretId: 'AKIDExampleSecretId1234567890',
    secretKey: 'ExampleSecretKeyNeverInUrl0987654321',
    bucket: 'hse-private-1250000000',
    region: 'ap-shanghai',
  };

  test('signCosAuthorization 固定 nowSec 可复现、40 位 hex、不同 method/key 不同签名、不含 secretKey', () => {
    const base = {
      ...creds,
      method: 'GET',
      pathname: '/hse/test/2026/12/a.jpg',
      nowSec: 1700000000,
      expiresInSeconds: 600,
    };
    const r1 = signCosAuthorization(base);
    const r2 = signCosAuthorization(base);
    expect(r1.signature).toBe(r2.signature);
    expect(r1.signature).toMatch(/^[0-9a-f]{40}$/);
    expect(r1.authorization).toContain('q-sign-algorithm=sha1');
    expect(r1.authorization).toContain(`q-ak=${creds.secretId}`);
    expect(r1.authorization).toContain(`q-signature=${r1.signature}`);
    expect(r1.authorization).not.toContain(creds.secretKey);

    const rOtherMethod = signCosAuthorization({ ...base, method: 'PUT' });
    const rOtherKey = signCosAuthorization({ ...base, pathname: '/hse/test/2026/12/b.jpg' });
    expect(rOtherMethod.signature).not.toBe(r1.signature);
    expect(rOtherKey.signature).not.toBe(r1.signature);
  });

  test('缺 COS 凭证时构造不崩、首次调用 fail-closed 抛错（不回退 mock、不泄露密钥）', async () => {
    const cos = new CosXmlStorage({
      secretId: 'partial-id',
      secretKey: 'should-never-leak-key-123456',
      bucket: '',
      region: 'ap-shanghai',
    });
    expect(cos.provider).toBe('cos');
    await expect(cos.getSignedUrl({ bucket: cos.bucket, key: 'hse/test/a.jpg' }))
      .rejects.toThrow('COS 存储凭证未配置');
    await expect(cos.put({ key: 'hse/test/a.jpg', body: JPG_BUFFER, contentType: 'image/jpeg' }))
      .rejects.toThrow('COS 存储凭证未配置');

    try {
      await cos.get({ key: 'hse/test/a.jpg' });
      throw new Error('should have failed');
    } catch (err) {
      expect(err.message).toBe('COS 存储凭证未配置');
      expect(err.message).not.toContain('should-never-leak-key-123456');
    }
    expect(cos.objects).toBeUndefined();
  });

  test('对象键拒绝路径穿越（/ 开头、..、反斜杠）', async () => {
    const cos = new CosXmlStorage(creds);
    for (const badKey of ['/leading-slash.jpg', '../escape.jpg', 'hse/../escape.jpg', 'hse\\win.jpg', 'a\\..\\b']) {
      await expect(cos.getSignedUrl({ key: badKey })).rejects.toThrow();
      await expect(cos.put({ key: badKey, body: JPG_BUFFER })).rejects.toThrow();
      await expect(cos.get({ key: badKey })).rejects.toThrow();
      await expect(cos.delete({ key: badKey })).rejects.toThrow();
    }
  });

  test('CosXmlStorage.getSignedUrl 生成正确域名路径与签名参数，不含 SecretKey 且有效期 ≤600s', async () => {
    const cos = new CosXmlStorage(creds);
    const url = await cos.getSignedUrl({ key: 'hse/test/2026/12/pic.jpg', expiresInSeconds: 99999 });
    const u = new URL(url);
    expect(u.host).toBe(`${creds.bucket}.cos.${creds.region}.myqcloud.com`);
    expect(u.pathname).toBe('/hse/test/2026/12/pic.jpg');
    expect(u.searchParams.get('q-sign-algorithm')).toBe('sha1');
    expect(u.searchParams.get('q-ak')).toBe(creds.secretId);
    const keyTime = u.searchParams.get('q-key-time').split(';').map(Number);
    expect(keyTime[1] - keyTime[0]).toBeLessThanOrEqual(600);
    expect(url).not.toContain(creds.secretKey);
  });

  test('CosXmlStorage 通过 https.request 完成 put/get/delete（mock https，零网络）', async () => {
    const captured = [];
    const responses = [
      { statusCode: 200, headers: { etag: '"abc-etag"', 'x-cos-request-id': 'req-1' }, body: '' },
      { statusCode: 200, headers: {}, body: JPG_BUFFER },
      { statusCode: 404, headers: {}, body: 'NoSuchKey' },
    ];
    jest.spyOn(https, 'request').mockImplementation((options, cb) => {
      captured.push({ options });
      const req = new EventEmitter();
      const chunks = [];
      req.write = (chunk) => { chunks.push(Buffer.from(chunk)); return true; };
      req.end = () => {
        captured[captured.length - 1].body = Buffer.concat(chunks);
        process.nextTick(() => {
          const next = responses.shift();
          const res = new EventEmitter();
          res.statusCode = next.statusCode;
          res.headers = next.headers;
          cb(res);
          if (next.body && next.body.length) res.emit('data', Buffer.from(next.body));
          res.emit('end');
        });
      };
      req.setTimeout = () => req;
      req.destroy = (err) => { if (err) req.emit('error', err); };
      return req;
    });

    const cos = new CosXmlStorage(creds);
    const putRes = await cos.put({ key: 'hse/test/p.jpg', body: JPG_BUFFER, contentType: 'image/jpeg' });
    expect(putRes.etag).toBe('abc-etag');
    expect(captured[0].options.method).toBe('PUT');
    expect(captured[0].options.headers['Content-Type']).toBe('image/jpeg');
    expect(captured[0].options.headers.Authorization).toContain('q-signature=');
    expect(captured[0].options.headers.Authorization).not.toContain(creds.secretKey);

    const got = await cos.get({ key: 'hse/test/p.jpg' });
    expect(got.equals(JPG_BUFFER)).toBe(true);

    await expect(cos.delete({ key: 'hse/test/p.jpg' })).resolves.toBeDefined();
    expect(captured[2].options.method).toBe('DELETE');
  });

  test('CosXmlStorage 非 2xx 响应脱敏拒绝（不泄露 secretKey）', async () => {
    jest.spyOn(https, 'request').mockImplementation((options, cb) => {
      const req = new EventEmitter();
      req.write = () => true;
      req.end = () => {
        process.nextTick(() => {
          const res = new EventEmitter();
          res.statusCode = 403;
          res.headers = {};
          cb(res);
          res.emit('data', Buffer.from(`<Error>SignatureDoesNotMatch key=${creds.secretKey} ${'x'.repeat(500)}</Error>`));
          res.emit('end');
        });
      };
      req.setTimeout = () => req;
      req.destroy = () => {};
      return req;
    });
    const cos = new CosXmlStorage(creds);
    try {
      await cos.put({ key: 'hse/test/p.jpg', body: JPG_BUFFER, contentType: 'image/jpeg' });
      throw new Error('expected rejection');
    } catch (err) {
      expect(err.message).toContain('403');
      expect(err.message).not.toContain(creds.secretKey);
      expect(err.message.length).toBeLessThan(380);
    }
  });

  test('createStorageFromEnv 驱动选择：生产禁 mock，默认 cos 且惰性校验', () => {
    expect(() => createStorageFromEnv({ ATTACHMENT_STORAGE_DRIVER: 'mock', NODE_ENV: 'production' }))
      .toThrow();

    const prodAllowed = createStorageFromEnv({
      ATTACHMENT_STORAGE_DRIVER: 'mock',
      NODE_ENV: 'production',
      ALLOW_MOCK_STORAGE_IN_PROD: 'true',
    });
    expect(prodAllowed.provider).toBe('mock');

    const mockDev = createStorageFromEnv({ ATTACHMENT_STORAGE_DRIVER: 'mock', NODE_ENV: 'test', COS_BUCKET: 'dev-b' });
    expect(mockDev).toBeInstanceOf(MockAttachmentStorage);
    expect(mockDev.bucket).toBe('dev-b');

    const cos = createStorageFromEnv({});
    expect(cos).toBeInstanceOf(CosXmlStorage);
    expect(cos.provider).toBe('cos');
  });
});

describe('validateImageBuffer / buildObjectKey', () => {
  test('合法 JPG（.jpg/.jpeg）与 PNG 通过并返回规范元数据', () => {
    const jpg = validateImageBuffer({ buffer: JPG_BUFFER, originalName: '现场照片.JPG', mimetype: 'image/jpeg' });
    expect(jpg.ext).toBe('.jpg');
    expect(jpg.mimeType).toBe('image/jpeg');
    expect(jpg.sizeBytes).toBe(JPG_BUFFER.length);
    expect(jpg.sha256).toMatch(/^[0-9a-f]{64}$/);

    const jpg2 = validateImageBuffer({ buffer: JPG_BUFFER, originalName: 'a.jpeg', mimetype: 'image/jpeg' });
    expect(jpg2.ext).toBe('.jpg');

    const png = validateImageBuffer({ buffer: PNG_BUFFER, originalName: '图.png', mimetype: 'image/png' });
    expect(png.ext).toBe('.png');
    expect(png.mimeType).toBe('image/png');
  });

  test('空文件 / 非 Buffer 拒绝 400 ATTACHMENT_INVALID_TYPE', () => {
    for (const bad of [Buffer.alloc(0), null, undefined, 'not-a-buffer']) {
      try {
        validateImageBuffer({ buffer: bad, originalName: 'a.jpg', mimetype: 'image/jpeg' });
        throw new Error('should throw');
      } catch (err) {
        expect(err.httpStatus).toBe(400);
        expect(err.errorCode).toBe(ERRORS.ATTACHMENT_INVALID_TYPE);
      }
    }
  });

  test('超 5MB 抛 413 ATTACHMENT_TOO_LARGE', () => {
    const big = Buffer.alloc(ATTACHMENT_MAX_BYTES + 1, 1);
    big[0] = 0xff; big[1] = 0xd8; big[2] = 0xff;
    try {
      validateImageBuffer({ buffer: big, originalName: 'big.jpg', mimetype: 'image/jpeg' });
      throw new Error('should throw');
    } catch (err) {
      expect(err.httpStatus).toBe(413);
      expect(err.errorCode).toBe(ERRORS.ATTACHMENT_TOO_LARGE);
    }
  });

  test('伪造扩展名（MZ/脚本伪装 .jpg）与三重不一致全部拒绝', () => {
    const mz = Buffer.concat([Buffer.from('MZ', 'utf8'), Buffer.alloc(200, 0x90)]);
    const script = Buffer.from('#!/bin/sh\nrm -rf /\n', 'utf8');
    const cases = [
      { buffer: mz, originalName: 'evil.jpg', mimetype: 'image/jpeg' },
      { buffer: script, originalName: 'evil.jpg', mimetype: 'image/jpeg' },
      { buffer: PNG_BUFFER, originalName: 'a.jpg', mimetype: 'image/jpeg' },
      { buffer: PNG_BUFFER, originalName: 'a.png', mimetype: 'image/jpeg' },
      { buffer: JPG_BUFFER, originalName: 'a.png', mimetype: 'image/png' },
      { buffer: JPG_BUFFER, originalName: 'a.jpg', mimetype: 'image/png' },
      { buffer: JPG_BUFFER, originalName: 'a.gif', mimetype: 'image/jpeg' },
      { buffer: JPG_BUFFER, originalName: 'a.txt', mimetype: 'image/jpeg' },
      { buffer: JPG_BUFFER, originalName: 'a.jpg', mimetype: 'text/plain' },
    ];
    for (const c of cases) {
      try {
        validateImageBuffer(c);
        throw new Error(`should reject ${c.originalName} ${c.mimetype}`);
      } catch (err) {
        expect(err.httpStatus).toBe(400);
        expect(err.errorCode).toBe(ERRORS.ATTACHMENT_INVALID_TYPE);
      }
    }
  });

  test('buildObjectKey 格式规范且不包含用户输入，env 非法拒绝', () => {
    const key = buildObjectKey({
      env: 'test',
      ext: '.png',
      now: new Date(2026, 11, 23),
      uuid: '11111111-2222-4333-8444-555555555555',
    });
    expect(key).toBe('hse/test/2026/12/11111111-2222-4333-8444-555555555555.png');
    expect(() => buildObjectKey({ env: '../prod', ext: '.jpg' })).toThrow();
    expect(() => buildObjectKey({ env: 'PROD_X', ext: '.jpg' })).toThrow();
  });
});

describe('uploadAttachment — 上传、staging 元数据与补偿删除', () => {
  test('上传 JPG/PNG 成功进入 staging，object_key 不含原文件名，返回字符串 ID 与 600s 预览签名 URL', async () => {
    const db = createFakeDb();
    const storage = new MockAttachmentStorage({ bucket: 'private-bucket' });
    const actor = { userId: 101, employeeId: 1001 };

    const r1 = await uploadAttachment({
      db,
      storage,
      actor,
      file: { buffer: JPG_BUFFER, originalname: '现场隐患中文原图.jpg', mimetype: 'image/jpeg' },
      slot: 'scene',
      env: 'test',
    });

    expect(typeof r1.attachmentId).toBe('string');
    expect(r1.status).toBe('staging');
    expect(r1.size).toBe(JPG_BUFFER.length);
    expect(r1.sizeBytes).toBe(JPG_BUFFER.length);
    expect(r1.mimeType).toBe('image/jpeg');
    expect(r1.slot).toBe('scene');
    expect(r1.previewExpiresInSeconds).toBe(600);
    expect(r1).not.toHaveProperty('url');
    expect(r1.previewUrl).toContain('Expires=');
    expect(r1.previewUrl).toContain('Signature=');
    const expiresAt = Number(new URL(r1.previewUrl).searchParams.get('Expires'));
    expect(expiresAt - Math.floor(Date.now() / 1000)).toBeLessThanOrEqual(600);

    const row1 = db.state.attachments.find((r) => String(r.id) === r1.attachmentId);
    expect(row1.object_key).toMatch(/^hse\/test\/\d{4}\/\d{2}\/[0-9a-f-]{36}\.jpg$/);
    expect(row1.object_key).not.toContain('中文');
    expect(row1.biz_type).toBeNull();
    expect(row1.biz_id).toBeNull();
    expect(row1.uploader_user_id).toBe(101);
    expect(row1.uploader_employee_id).toBe(1001);
    expect(storage.objects.has(row1.object_key)).toBe(true);
    expect(storage.calls.find((c) => c.method === 'getSignedUrl').expiresInSeconds).toBe(600);

    const r2 = await uploadAttachment({
      db,
      storage,
      actor,
      file: { buffer: PNG_BUFFER, originalname: '照片.png', mimetype: 'image/png' },
      env: 'test',
    });
    const row2 = db.state.attachments.find((r) => String(r.id) === r2.attachmentId);
    expect(row2.object_key).toMatch(/^hse\/test\/\d{4}\/\d{2}\/[0-9a-f-]{36}\.png$/);
    expect(row2.mime_type).toBe('image/png');

    const r3 = await uploadAttachment({
      db,
      storage,
      actor,
      file: { buffer: JPG_BUFFER, originalname: `${'长'.repeat(120)}\r\ninject.jpg`, mimetype: 'image/jpeg' },
      slot: 'not-exist-slot',
      env: 'test',
    }).catch((e) => e);
    expect(r3.httpStatus).toBe(400);
    expect(r3.errorCode).toBe(ERRORS.ATTACHMENT_SLOT_INVALID);

    const r4 = await uploadAttachment({
      db,
      storage,
      actor,
      file: { buffer: JPG_BUFFER, originalname: `${'a'.repeat(210)}.jpg`, mimetype: 'image/jpeg' },
      env: 'test',
    });
    const row4 = db.state.attachments.find((r) => String(r.id) === r4.attachmentId);
    expect(row4.original_name.length).toBeLessThanOrEqual(200);
    expect(row4.original_name).not.toMatch(/[\r\n]/);
  });

  test('非法文件（伪造扩展名、魔数不符、超 5MB、空文件、非法槽位）在 storage.put 之前即拒绝', async () => {
    const db = createFakeDb();
    const storage = new MockAttachmentStorage();
    const actor = { userId: 101, employeeId: 1001 };
    const badFiles = [
      { file: { buffer: Buffer.from('MZ executable payload...', 'utf8'), originalname: 'evil.jpg', mimetype: 'image/jpeg' } },
      { file: { buffer: PNG_BUFFER, originalname: 'mismatch.jpg', mimetype: 'image/jpeg' } },
      { file: { buffer: Buffer.alloc(ATTACHMENT_MAX_BYTES + 1, 1), originalname: 'big.jpg', mimetype: 'image/jpeg' } },
      { file: { buffer: Buffer.alloc(0), originalname: 'empty.jpg', mimetype: 'image/jpeg' } },
      { file: { buffer: JPG_BUFFER, originalname: 'a.jpg', mimetype: 'image/jpeg' }, slot: 'hacker_slot' },
    ];
    for (const item of badFiles) {
      await expect(uploadAttachment({ db, storage, actor, env: 'test', ...item })).rejects.toBeDefined();
    }
    expect(storage.calls.filter((c) => c.method === 'put')).toHaveLength(0);
    expect(storage.objects.size).toBe(0);
    expect(db.state.attachments).toHaveLength(0);
  });

  test('DB INSERT 失败 → 补偿 storage.delete 删除对象，原错误上抛并挂 orphanObjectKey', async () => {
    const db = createFakeDb();
    const storage = new MockAttachmentStorage();
    const dbErr = new Error('simulated PG insert failure');
    db.state.insertErrorOnce = dbErr;

    let caught;
    try {
      await uploadAttachment({
        db,
        storage,
        actor: { userId: 101, employeeId: 1001 },
        file: { buffer: JPG_BUFFER, originalname: 'a.jpg', mimetype: 'image/jpeg' },
        env: 'test',
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBe(dbErr);
    expect(typeof caught.orphanObjectKey).toBe('string');
    expect(storage.objects.has(caught.orphanObjectKey)).toBe(false);
    expect(storage.objects.size).toBe(0);
    const delCall = storage.calls.find((c) => c.method === 'delete');
    expect(delCall).toBeDefined();
    expect(delCall.key).toBe(caught.orphanObjectKey);
    expect(db.state.attachments).toHaveLength(0);
  });

  test('DB INSERT 失败且补偿删除也失败 → 记录 console.error 但仍抛原 DB 错误并保留 orphanObjectKey', async () => {
    const db = createFakeDb();
    const storage = new MockAttachmentStorage();
    const dbErr = new Error('simulated PG insert failure 2');
    db.state.insertErrorOnce = dbErr;
    storage.failNext('delete', new Error('cos delete unavailable'));
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    await expect(uploadAttachment({
      db,
      storage,
      actor: { userId: 101, employeeId: 1001 },
      file: { buffer: JPG_BUFFER, originalname: 'a.jpg', mimetype: 'image/jpeg' },
      env: 'test',
    })).rejects.toBe(dbErr);

    expect(typeof dbErr.orphanObjectKey).toBe('string');
    expect(errSpy).toHaveBeenCalled();
    expect(storage.objects.has(dbErr.orphanObjectKey)).toBe(true);
  });
});

describe('bindAttachments / getAttachmentDownloadUrl — 绑定与越权防护', () => {
  const A = { id: 101, username: 'userA', role: 'production', employeeId: 1001 };
  const B = { id: 102, username: 'userB', role: 'viewer', employeeId: 2002 };
  const C = { id: 103, username: 'userC', role: 'viewer', employeeId: 2003 };
  const SUBJECT = { id: 105, username: 'subjectUser', role: 'viewer', employeeId: 3003 };
  const REVIEWER = { id: 104, username: 'hseMgr', role: 'hse_manager', employeeId: 2004 };

  async function setupStaging() {
    const db = createFakeDb();
    const storage = new MockAttachmentStorage({ bucket: 'private-b' });
    const uploaded = await uploadAttachment({
      db,
      storage,
      actor: { userId: A.id, employeeId: A.employeeId },
      file: { buffer: JPG_BUFFER, originalname: '培训签到.jpg', mimetype: 'image/jpeg' },
      slot: 'sign',
      env: 'test',
    });
    return { db, storage, aid: uploaded.attachmentId };
  }

  test('staging 仅上传者本人可见/可绑定，他人读取与绑定均 403', async () => {
    const { db, storage, aid } = await setupStaging();

    await expect(getAttachmentDownloadUrl({
      db, storage, user: B, employeeId: B.employeeId, attachmentId: aid,
    })).rejects.toMatchObject({ httpStatus: 403, errorCode: ERRORS.ATTACHMENT_FORBIDDEN });

    await expect(bindAttachments(db, {
      attachmentIds: [aid], bizType: 'training_activity', bizId: 501, userId: B.id,
    })).rejects.toMatchObject({ httpStatus: 403, errorCode: ERRORS.ATTACHMENT_FORBIDDEN });

    expect(db.state.attachments[0].status).toBe('staging');

    // A 本人 staging 可看
    const ownUrl = await getAttachmentDownloadUrl({
      db, storage, user: A, employeeId: A.employeeId, attachmentId: aid,
    });
    expect(ownUrl.url).toContain('Signature=');
  });

  test('绑定参数校验：重复 ID / 非法 ID / 非法业务类型 / 不存在附件 / 非法槽位', async () => {
    const { db, aid } = await setupStaging();
    await expect(bindAttachments(db, {
      attachmentIds: [aid, aid], bizType: 'training_activity', bizId: 501, userId: A.id,
    })).rejects.toMatchObject({ httpStatus: 400 });

    await expect(bindAttachments(db, {
      attachmentIds: ['abc'], bizType: 'training_activity', bizId: 501, userId: A.id,
    })).rejects.toMatchObject({ httpStatus: 400 });

    await expect(bindAttachments(db, {
      attachmentIds: [aid], bizType: 'unknown_biz', bizId: 501, userId: A.id,
    })).rejects.toMatchObject({ httpStatus: 400 });

    await expect(bindAttachments(db, {
      attachmentIds: ['999999'], bizType: 'training_activity', bizId: 501, userId: A.id,
    })).rejects.toMatchObject({ httpStatus: 404, errorCode: ERRORS.ATTACHMENT_NOT_FOUND });

    await expect(bindAttachments(db, {
      attachmentIds: [aid], bizType: 'training_activity', bizId: 501, userId: A.id,
      slotAssignments: { [aid]: 'invalid_slot' },
    })).rejects.toMatchObject({ httpStatus: 400, errorCode: ERRORS.ATTACHMENT_SLOT_INVALID });

    await expect(bindAttachments(db, {
      attachmentIds: [], bizType: 'training_activity', bizId: 501, userId: A.id,
    })).resolves.toEqual({ boundCount: 0, attachmentIds: [] });

    expect(db.state.attachments[0].status).toBe('staging');
  });

  test('绑定到 training_activity 成功（仅在传入 client 上 query、不 COMMIT），绑定后按业务关系与权限放行', async () => {
    expect(getPermissionsForRole(REVIEWER.role)).toContain('hse:mobile:activity:review');
    expect(getPermissionsForRole(C.role)).not.toContain('hse:mobile:activity:review');

    const { db, storage, aid } = await setupStaging();
    db.state.activities.push({
      id: 501,
      submitter_user_id: A.id,
      submitter_employee_id: A.employeeId,
      subject_employee_id: SUBJECT.employeeId,
    });

    const txClient = { query: jest.fn((sql, p) => db.query(sql, p)) };
    const bound = await bindAttachments(txClient, {
      attachmentIds: [Number(aid)],
      bizType: 'training_activity',
      bizId: 501,
      slotAssignments: { [aid]: 'scene' },
      userId: A.id,
    });
    expect(bound).toEqual({ boundCount: 1, attachmentIds: [aid] });
    expect(txClient.query).toHaveBeenCalled();
    expect(mockedPool.query).not.toHaveBeenCalled();
    expect(db.state.queries.some((q) => /FOR UPDATE/.test(q.sql))).toBe(true);
    expect(db.state.queries.some((q) => /^\s*(COMMIT|BEGIN)/i.test(q.sql))).toBe(false);

    const row = db.state.attachments[0];
    expect(row.status).toBe('bound');
    expect(row.biz_type).toBe('training_activity');
    expect(Number(row.biz_id)).toBe(501);
    expect(row.slot).toBe('scene');

    // 无关用户 C（viewer，非提交人/非对象/非上传者）→ 403 且无 url
    await expect(getAttachmentDownloadUrl({
      db, storage, user: C, employeeId: C.employeeId, attachmentId: aid,
    })).rejects.toMatchObject({ httpStatus: 403, errorCode: ERRORS.ATTACHMENT_FORBIDDEN });

    const app = buildApp({ db, storage });
    const resC = await request(app)
      .get(`/api/mobile/v1/attachments/${aid}/url`)
      .set('x-test-user', asUser(C));
    expect(resC.status).toBe(403);
    expect(resC.body.code).toBe(403);
    expect('url' in resC.body).toBe(false);
    expect(resC.body.data == null || !('url' in resC.body.data)).toBe(true);
    expect(JSON.stringify(resC.body)).not.toContain('Signature=');

    // 提交人 A → 200 + 预签名 URL（≤600s）
    const urlA = await getAttachmentDownloadUrl({
      db, storage, user: A, employeeId: A.employeeId, attachmentId: aid,
    });
    expect(urlA.attachmentId).toBe(aid);
    expect(urlA.expiresInSeconds).toBe(600);
    expect(urlA.expiresInSeconds).toBeLessThanOrEqual(600);
    expect(urlA.url).toContain('Signature=');
    expect(urlA.mimeType).toBe('image/jpeg');
    expect(urlA.sha256).toHaveLength(64);
    // DB 不存 URL
    expect(db.state.attachments[0]).not.toHaveProperty('url');
    expect(db.state.attachments[0]).not.toHaveProperty('preview_url');

    // 活动对象员工也可看
    const urlSubject = await getAttachmentDownloadUrl({
      db, storage, user: SUBJECT, employeeId: SUBJECT.employeeId, attachmentId: aid,
    });
    expect(urlSubject.url).toContain('Signature=');

    // 有 hse:mobile:activity:review 的 hse_manager → 200
    const resReviewer = await request(app)
      .get(`/api/mobile/v1/attachments/${aid}/url`)
      .set('x-test-user', asUser(REVIEWER));
    expect(resReviewer.status).toBe(200);
    expect(resReviewer.body.success).toBe(true);
    expect(resReviewer.body.data.url).toContain('Signature=');
    expect(resReviewer.body.data.expiresInSeconds).toBe(600);

    // 再次绑定已 bound 的附件 → 400 ATTACHMENT_INVALID_STATE
    await expect(bindAttachments(db, {
      attachmentIds: [aid], bizType: 'training_activity', bizId: 502, userId: A.id,
    })).rejects.toMatchObject({ httpStatus: 400, errorCode: ERRORS.ATTACHMENT_INVALID_STATE });

    // 他人 B 不能重复绑定/抢占 A 已 bound 的附件 → 拒绝
    await expect(bindAttachments(db, {
      attachmentIds: [aid], bizType: 'training_activity', bizId: 502, userId: B.id,
    })).rejects.toMatchObject({ errorCode: ERRORS.ATTACHMENT_FORBIDDEN });
    expect(db.state.attachments[0].biz_id).toBe(501);
  });

  test('无效/不存在 ID 与 deleted/orphan 状态返回 400/404 且响应中无 url 字段', async () => {
    const { db, storage, aid } = await setupStaging();
    const app = buildApp({ db, storage });

    const resBad = await request(app)
      .get('/api/mobile/v1/attachments/not-an-id/url')
      .set('x-test-user', asUser(A));
    expect(resBad.status).toBe(400);
    expect('url' in resBad.body).toBe(false);

    const res404 = await request(app)
      .get('/api/mobile/v1/attachments/999999/url')
      .set('x-test-user', asUser(A));
    expect(res404.status).toBe(404);
    expect(res404.body.errorCode).toBe(ERRORS.ATTACHMENT_NOT_FOUND);
    expect('url' in res404.body).toBe(false);

    db.state.attachments[0].status = 'deleted';
    await expect(getAttachmentDownloadUrl({
      db, storage, user: A, employeeId: A.employeeId, attachmentId: aid,
    })).rejects.toMatchObject({ httpStatus: 404, errorCode: ERRORS.ATTACHMENT_NOT_FOUND });

    db.state.attachments[0].status = 'orphan';
    await expect(getAttachmentDownloadUrl({
      db, storage, user: A, employeeId: A.employeeId, attachmentId: aid,
    })).rejects.toMatchObject({ httpStatus: 404, errorCode: ERRORS.ATTACHMENT_NOT_FOUND });
  });

  test('employee_induction / patrol / hazard 默认可见性收敛与 visibilityChecker 优先级', async () => {
    const db = createFakeDb();
    const baseRow = {
      id: '10',
      uploader_user_id: A.id,
      bucket: 'b',
      object_key: 'hse/test/k.jpg',
      mime_type: 'image/jpeg',
      sha256: 'a'.repeat(64),
      status: 'bound',
    };

    // employee_induction：本人 employeeId 可看，其他普通员工不可看，reviewer 可看
    const inductionRow = { ...baseRow, biz_type: 'employee_induction', biz_id: C.employeeId };
    expect(await canViewBoundBusiness({ db, user: C, employeeId: C.employeeId, row: inductionRow })).toBe(true);
    expect(await canViewBoundBusiness({ db, user: B, employeeId: B.employeeId, row: inductionRow })).toBe(false);
    expect(await canViewBoundBusiness({ db, user: REVIEWER, employeeId: REVIEWER.employeeId, row: inductionRow })).toBe(true);

    // patrol/hazard：uploader 本人可看，viewer 陌生人不可看，patrol/hazard reviewer 可看
    for (const bt of ['patrol', 'hazard']) {
      const r = { ...baseRow, biz_type: bt, biz_id: 77 };
      expect(await canViewBoundBusiness({ db, user: A, employeeId: A.employeeId, row: r })).toBe(true);
      expect(await canViewBoundBusiness({ db, user: C, employeeId: C.employeeId, row: r })).toBe(false);
      expect(await canViewBoundBusiness({ db, user: REVIEWER, employeeId: REVIEWER.employeeId, row: r })).toBe(true);
    }

    // 未知 biz_type fail-closed
    expect(await canViewBoundBusiness({ db, user: REVIEWER, employeeId: REVIEWER.employeeId, row: { ...baseRow, biz_type: 'other' } })).toBe(false);

    // visibilityChecker 优先
    db.state.attachments.push({ ...baseRow, biz_type: 'patrol', biz_id: 77 });
    const storage = new MockAttachmentStorage();
    const viaHook = await getAttachmentDownloadUrl({
      db, storage, user: C, employeeId: C.employeeId, attachmentId: '10',
      visibilityChecker: async () => true,
    });
    expect(viaHook.url).toContain('Signature=');
    await expect(getAttachmentDownloadUrl({
      db, storage, user: A, employeeId: A.employeeId, attachmentId: '10',
      visibilityChecker: async () => false,
    })).rejects.toMatchObject({ httpStatus: 403 });
  });
});

describe('路由 mobileV1Attachments — POST / 与默认导出安全性', () => {
  test('模块加载/默认导出 router 不因缺 COS 环境变量崩溃，也不触库', () => {
    expect(typeof attachmentsRouterModule).toBe('function');
    expect(Array.isArray(attachmentsRouterModule.stack)).toBe(true);
    expect(typeof createMobileAttachmentsRouter).toBe('function');
    expect(mockedPool.query).not.toHaveBeenCalled();
  });

  test('POST / 上传 JPG/PNG 成功返回 201，multipart 表单 slot 生效', async () => {
    const db = createFakeDb();
    const storage = new MockAttachmentStorage();
    const app = buildApp({ db, storage, env: 'test' });
    const user = { id: 201, role: 'production', employeeId: 2001 };

    const resJpg = await request(app)
      .post('/api/mobile/v1/attachments')
      .set('x-test-user', asUser(user))
      .field('slot', 'scene')
      .attach('file', JPG_BUFFER, { filename: '现场中文图.jpg', contentType: 'image/jpeg' });
    expect(resJpg.status).toBe(201);
    expect(resJpg.body.success).toBe(true);
    expect(typeof resJpg.body.data.attachmentId).toBe('string');
    expect(resJpg.body.data.status).toBe('staging');
    expect(resJpg.body.data.previewExpiresInSeconds).toBe(600);
    expect(resJpg.body.data).not.toHaveProperty('url');

    const resPng = await request(app)
      .post('/api/mobile/v1/attachments')
      .set('x-test-user', asUser(user))
      .attach('file', PNG_BUFFER, { filename: '培训图.png', contentType: 'image/png' });
    expect(resPng.status).toBe(201);
    expect(resPng.body.data.mimeType).toBe('image/png');
    expect(resPng.body.data.slot).toBeNull();

    expect(db.state.attachments).toHaveLength(2);
  });

  test('POST / 超 5MB 经 multer 或 buffer 校验返回 413 且绝不 put；伪造图片返回 400 且不 put', async () => {
    const db = createFakeDb();
    const storage = new MockAttachmentStorage();
    const app = buildApp({ db, storage, env: 'test' });
    const user = { id: 201, role: 'production', employeeId: 2001 };

    const bigBuf = Buffer.alloc(ATTACHMENT_MAX_BYTES + 1, 1);
    bigBuf[0] = 0xff; bigBuf[1] = 0xd8; bigBuf[2] = 0xff;
    const resBig = await request(app)
      .post('/api/mobile/v1/attachments')
      .set('x-test-user', asUser(user))
      .attach('file', bigBuf, { filename: 'big.jpg', contentType: 'image/jpeg' });
    expect(resBig.status).toBe(413);
    expect(resBig.body.errorCode).toBe(ERRORS.ATTACHMENT_TOO_LARGE);
    expect(resBig.body.message).toBe('图片大小不能超过 5MB');

    const resFake = await request(app)
      .post('/api/mobile/v1/attachments')
      .set('x-test-user', asUser(user))
      .attach('file', Buffer.from('MZ\r\n\x00\x03fake-exe-binary', 'utf8'), { filename: 'evil.jpg', contentType: 'image/jpeg' });
    expect(resFake.status).toBe(400);
    expect(resFake.body.errorCode).toBe(ERRORS.ATTACHMENT_INVALID_TYPE);

    const resEmpty = await request(app)
      .post('/api/mobile/v1/attachments')
      .set('x-test-user', asUser(user));
    expect(resEmpty.status).toBe(400);

    const resBadSlot = await request(app)
      .post('/api/mobile/v1/attachments')
      .set('x-test-user', asUser(user))
      .field('slot', 'bad_slot')
      .attach('file', JPG_BUFFER, { filename: 'ok.jpg', contentType: 'image/jpeg' });
    expect(resBadSlot.status).toBe(400);
    expect(resBadSlot.body.errorCode).toBe(ERRORS.ATTACHMENT_SLOT_INVALID);

    expect(storage.calls.filter((c) => c.method === 'put')).toHaveLength(0);
    expect(db.state.attachments).toHaveLength(0);
  });

  test('POST / 非 ContractError 内部错误返回 500 通用文案，不回传 SQL/堆栈/密钥', async () => {
    const db = createFakeDb();
    const storage = new MockAttachmentStorage();
    db.query = async () => {
      throw new Error('password=superSecretDbPassword123 SELECT * FROM secret');
    };
    const app = buildApp({ db, storage, env: 'test' });
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    const res = await request(app)
      .post('/api/mobile/v1/attachments')
      .set('x-test-user', asUser({ id: 201, role: 'production', employeeId: 2001 }))
      .attach('file', JPG_BUFFER, { filename: 'a.jpg', contentType: 'image/jpeg' });
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain('superSecretDbPassword123');
    expect(JSON.stringify(res.body)).not.toContain('SELECT * FROM secret');
    expect(storage.objects.size).toBe(0);
    expect(errSpy).not.toHaveBeenCalled(); // 补偿删除成功无需 error 日志
  });
});

describe('cleanupOrphanAttachments — 孤立附件清理', () => {
  test('仅清理超期 staging（删 COS + 标记 orphan），不动新 staging 与 bound，单行失败继续', async () => {
    const db = createFakeDb();
    const storage = new MockAttachmentStorage({ bucket: 'b-orphan' });
    const actor = { userId: 301, employeeId: 3001 };

    async function makeOne(name) {
      const r = await uploadAttachment({
        db,
        storage,
        actor,
        file: { buffer: JPG_BUFFER, originalname: name, mimetype: 'image/jpeg' },
        env: 'test',
      });
      return db.state.attachments.find((row) => String(row.id) === r.attachmentId);
    }

    const failFirst = await makeOne('fail-old.jpg'); // 9 天前（最先扫描，注入删除失败）
    const okOld = await makeOne('ok-old.jpg'); // 8 天前（应成功清理）
    const freshStaging = await makeOne('fresh.jpg'); // 刚上传（不应动）
    const oldBound = await makeOne('bound-old.jpg'); // 10 天前但已 bound（绝不动）

    const now = Date.now();
    failFirst.created_at = new Date(now - 9 * 24 * 3600 * 1000);
    okOld.created_at = new Date(now - 8 * 24 * 3600 * 1000);
    oldBound.created_at = new Date(now - 10 * 24 * 3600 * 1000);
    oldBound.status = 'bound';
    oldBound.biz_type = 'patrol';
    oldBound.biz_id = 9001;

    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    storage.failNext('delete', new Error('transient cos delete error'));

    const firstRun = await cleanupOrphanAttachments({ db, storage, olderThanDays: 7, batchSize: 200 });
    expect(firstRun).toEqual({ scanned: 2, markedOrphan: 1, failed: 1 });
    expect(failFirst.status).toBe('staging');
    expect(storage.objects.has(failFirst.object_key)).toBe(true);
    expect(okOld.status).toBe('orphan');
    expect(storage.objects.has(okOld.object_key)).toBe(false);
    expect(errSpy).toHaveBeenCalled();

    // 第二次重试，剩余的 9 天前 staging 也会被清理；bound 与新 staging 始终不动
    const secondRun = await cleanupOrphanAttachments({ db, storage, olderThanDays: 7, batchSize: 200 });
    expect(secondRun).toEqual({ scanned: 1, markedOrphan: 1, failed: 0 });
    expect(failFirst.status).toBe('orphan');
    expect(storage.objects.has(failFirst.object_key)).toBe(false);
    expect(freshStaging.status).toBe('staging');
    expect(storage.objects.has(freshStaging.object_key)).toBe(true);
    expect(oldBound.status).toBe('bound');
    expect(storage.objects.has(oldBound.object_key)).toBe(true);

    // 已标记 orphan 的行不会再次被扫出
    const thirdRun = await cleanupOrphanAttachments({ db, storage, olderThanDays: 7 });
    expect(thirdRun).toEqual({ scanned: 0, markedOrphan: 0, failed: 0 });
  });
});
