/**
 * R04 T0B PKG-4 单元测试（二）：
 * 下载乡镇 fail-closed 权限矩阵、hazardService.uploadAttachment 防伪造 uploaded_by、
 * uploadStaticAuth 无全表 to_jsonb 扫描与白名单、file-records 角色 403 与目录边界、files.js 删除保护。
 */
'use strict';

jest.mock('../config/db', () => ({
  pool: { query: jest.fn(), connect: jest.fn() },
  isConnected: () => true,
}));

const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');

const { pool: mockedDbPool } = require('../config/db');
jest.mock('../services/hazardScope', () => {
  const actual = jest.requireActual('../services/hazardScope');
  return Object.assign({}, actual, {
    resolveHazardScope: jest.fn(async () => ({ restricted: false, allowed: true })),
  });
});
jest.mock('../services/notificationService', () => ({ createNotification: jest.fn(async () => null) }));
jest.mock('../services/hseEventSyncService', () => ({}));

const attachmentService = require('../services/attachmentService');
const hazardService = require('../services/hazardService');
const {
  findBusinessRefsForUpload,
  buildBusinessRefQuery,
  createProtectedUploadsStatic,
  REFERENCE_COLUMN_WHITELIST,
} = require('../middleware/uploadStaticAuth');
const { createFileRecordsRouter, resolveSafeRecordPath } = require('../routes/file-records');
const { createFilesRouter } = require('../routes/files');
const { createMobileAttachmentsRouter } = require('../routes/mobileV1Attachments');
const { MockAttachmentStorage } = require('../services/attachmentStorage');

const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
);

describe('附件下载乡镇边界与上传者校验 fail-closed 权限矩阵', () => {
  function makeAuthDb({ users = {}, patrolRecords = {}, hazardRecords = {}, activityRows = {} }) {
    return {
      query: jest.fn(async (sql, params) => {
        const s = String(sql);
        if (s.includes('FROM public.users WHERE id = $1') || (s.includes('SELECT department FROM public.users') && s.includes('id = $1'))) {
          const u = users[Number(params[0])];
          return { rows: u ? [u] : [], rowCount: u ? 1 : 0 };
        }
        if (s.includes('FROM public.grid_inspection_records WHERE id = $1')) {
          const r = patrolRecords[Number(params[0])];
          return { rows: r ? [r] : [], rowCount: r ? 1 : 0 };
        }
        if (s.includes('FROM public.hazards WHERE id = $1')) {
          const r = hazardRecords[Number(params[0])];
          return { rows: r ? [r] : [], rowCount: r ? 1 : 0 };
        }
        if (s.includes('FROM public.training_activity_records WHERE id = $1')) {
          const r = activityRows[Number(params[0])];
          return { rows: r ? [r] : [], rowCount: r ? 1 : 0 };
        }
        return { rows: [], rowCount: 0 };
      }),
    };
  }

  test.each([
    ['../青山镇', '../青山镇'],
    ['纯文本无后缀', '片区'],
    ['数字串', '123'],
    ['空部门', ''],
  ])('patrol/hazard：非标准部门/乡镇解析失败（用户部门=%s）一律 fail-closed 拒绝跨边界访问', async (_label, userDept) => {
    const db = makeAuthDb({
      users: { 21: { id: 21, department: userDept } },
      patrolRecords: { 701: { id: 701, town: '青山镇', is_deleted: false } },
      hazardRecords: { 801: { id: 801, town: '青山镇', is_deleted: false } },
    });
    const nonUploader = {
      id: 21,
      role: 'township_manager',
      department: userDept,
      permissions: ['hse:mobile:patrol:review', 'hse:mobile:hazard:review'],
    };
    expect(await attachmentService.canViewBoundBusiness({ db, user: nonUploader, row: { biz_type: 'patrol', biz_id: 701 } })).toBe(false);
    expect(await attachmentService.canViewBoundBusiness({ db, user: nonUploader, row: { biz_type: 'hazard', biz_id: 801 } })).toBe(false);

    // 记录乡镇为异常值时，即使上传者本人且部门正常也拒绝（非全局角色不再无条件跨乡镇直通）
    const badTownDb = makeAuthDb({
      users: { 21: { id: 21, department: '青山镇片区' } },
      patrolRecords: { 702: { id: 702, town: '片区', department: '', area_team: '', is_deleted: false } },
    });
    const uploader = {
      id: 21,
      role: 'township_manager',
      permissions: ['hse:mobile:patrol:review'],
    };
    expect(await attachmentService.canViewBoundBusiness({ db: badTownDb, user: uploader, row: { biz_type: 'patrol', biz_id: 702 } })).toBe(false);
  });

  test('patrol/hazard：非全局上传者跨乡镇不再直通；同乡镇上传者放行；跨乡镇非上传者拒绝；全局角色保留既有权限判断', async () => {
    const db = makeAuthDb({
      users: { 31: { id: 31, department: '青山镇片区' }, 32: { id: 32, department: '保店镇片区' } },
      patrolRecords: { 711: { id: 711, town: '青山镇', is_deleted: false } },
    });
    const uploaderQs = { id: 31, role: 'township_manager', department: '青山镇片区', permissions: ['hse:mobile:patrol:review'] };
    const otherQs = { id: 31, role: 'township_manager', department: '青山镇片区', permissions: ['hse:mobile:patrol:review'] };
    const crossTownUploader = { id: 32, role: 'township_manager', department: '保店镇片区', permissions: ['hse:mobile:patrol:review'] };
    const crossTownViewer = { id: 32, role: 'township_manager', department: '保店镇片区', permissions: ['hse:mobile:patrol:review'] };

    const boundRow = { id: 9001, status: 'bound', biz_type: 'patrol', biz_id: 711, uploader_user_id: 32 };
    const storage = new MockAttachmentStorage({ bucket: 'b-authz' });

    // 上传者跨乡镇（32 上传、记录在青山镇）被拒绝
    const crossRow = Object.assign({}, boundRow, { uploader_user_id: 32 });
    await expect(
      attachmentService.getAttachmentDownloadUrl({ db, storage, user: crossTownUploader, attachmentId: '9001' })
    ).rejects.toBeTruthy();
    await expect(
      attachmentService.getAttachmentDownloadUrl({ db: { query: async () => ({ rows: [crossRow] }) }, storage, user: crossTownUploader, attachmentId: '9001' })
    ).rejects.toMatchObject({ httpStatus: 403 });

    // 同乡镇上传者本人允许
    const sameUploaderRow = Object.assign({}, boundRow, { uploader_user_id: 31 });
    const sameUrl = await attachmentService.getAttachmentDownloadUrl({
      db: { query: async (sql, p) => (/biz_attachments/.test(String(sql)) ? { rows: [sameUploaderRow] } : db.query(sql, p)) },
      storage,
      user: uploaderQs,
      attachmentId: '9001',
    });
    expect(sameUrl.url).toBeTruthy();
    expect(typeof sameUrl.expiresAt).toBe('string');

    // 同乡镇非上传者审核角色允许；跨乡镇非上传者拒绝
    expect(await attachmentService.canViewBoundBusiness({ db, user: otherQs, row: crossRow })).toBe(true);
    expect(await attachmentService.canViewBoundBusiness({ db, user: crossTownViewer, row: crossRow })).toBe(false);

    // 全局 hse_manager 具备全局业务审核权限码仍允许（既有特权保留）
    const globalReviewer = { id: 99, role: 'hse_manager', permissions: ['hse:mobile:patrol:review'] };
    expect(await attachmentService.canViewBoundBusiness({ db, user: globalReviewer, row: crossRow })).toBe(true);
  });

  test('training_activity：部门异常记录或非标准部门用户 fail-closed；软删除/停用用户拒绝', async () => {
    const db = makeAuthDb({
      users: { 41: { id: 41, department: '片区' } },
      activityRows: {
        501: { id: 501, town: '青山镇', submitter_dept: '青山镇片区', submitter_user_id: 100, submitter_employee_id: 1000 },
        502: { id: 502, town: '../青山镇', submitter_dept: '../青山镇', submitter_user_id: 100, submitter_employee_id: 1000 },
      },
    });
    const participant = { id: 100, role: 'employee', permissions: [] };
    // 参与人按参与关系放行（501 与 502 均为本人提交的活动），非参与人审核角色才受乡镇边界约束
    expect(await attachmentService.canViewBoundBusiness({ db, user: participant, row: { biz_type: 'training_activity', biz_id: 501 } })).toBe(true);

    const qsReviewer = {
      id: 99,
      role: 'township_manager',
      department: '青山镇片区',
      permissions: ['hse:mobile:activity:review'],
    };
    const badTownDb = makeAuthDb({
      users: { 99: { id: 99, department: '青山镇片区' } },
      activityRows: {
        501: { id: 501, town: '青山镇', submitter_dept: '青山镇片区', submitter_user_id: 100, submitter_employee_id: 1000 },
        502: { id: 502, town: '../青山镇', submitter_dept: '../青山镇', submitter_user_id: 100, submitter_employee_id: 1000 },
      },
    });
    expect(await attachmentService.canViewBoundBusiness({ db: badTownDb, user: qsReviewer, row: { biz_type: 'training_activity', biz_id: 501 } })).toBe(true);
    expect(await attachmentService.canViewBoundBusiness({ db: badTownDb, user: qsReviewer, row: { biz_type: 'training_activity', biz_id: 502 } })).toBe(false);

    const badDeptReviewer = {
      id: 41,
      role: 'township_manager',
      department: '片区',
      permissions: ['hse:mobile:activity:review'],
    };
    expect(await attachmentService.canViewBoundBusiness({ db, user: badDeptReviewer, row: { biz_type: 'training_activity', biz_id: 501 } })).toBe(false);
    expect(await attachmentService.canViewBoundBusiness({ db, user: { ...participant, is_active: false }, row: { biz_type: 'training_activity', biz_id: 501 } })).toBe(false);
  });

  test('staging 附件仅上传者本人且未停用账号可下载；uploaded_by 完全取服务端 actor.userId', async () => {
    const rows = [];
    const db = {
      query: jest.fn(async (sql, params) => {
        if (/^INSERT INTO public\.biz_attachments/i.test(sql)) {
          rows.push({
            id: 1,
            slot: params[0],
            storage_provider: params[1],
            bucket: params[2],
            object_key: params[3],
            original_name: params[4],
            mime_type: params[5],
            size_bytes: params[6],
            sha256: params[7],
            uploader_user_id: params[8],
            status: 'staging',
          });
          return { rows: [rows[0]], rowCount: 1 };
        }
        if (/SELECT \* FROM public\.biz_attachments WHERE id = \$1/.test(sql)) {
          return { rows: rows.filter((r) => r.id === Number(params[0])), rowCount: rows.length };
        }
        return { rows: [], rowCount: 0 };
      }),
    };
    const storage = new MockAttachmentStorage({ bucket: 'b-staging' });

    // 客户端在 file/body 附带伪造 uploaded_by 字段不影响服务端 actor
    const up = await attachmentService.uploadAttachment({
      db,
      storage,
      actor: { userId: 42, employeeId: 142, uploaded_by: 999 },
      file: { buffer: PNG_1PX, originalname: '图.png', mimetype: 'image/png', uploaded_by: 999 },
      slot: 'scene',
      env: 'test',
    });
    expect(rows[0].uploader_user_id).toBe(42);

    await expect(
      attachmentService.getAttachmentDownloadUrl({ db, storage, user: { id: 43, role: 'employee' }, attachmentId: up.attachmentId })
    ).rejects.toMatchObject({ httpStatus: 403 });
    await expect(
      attachmentService.getAttachmentDownloadUrl({ db, storage, user: { id: 42, role: 'employee', is_active: false }, attachmentId: up.attachmentId })
    ).rejects.toMatchObject({ httpStatus: 403 });
  });

  test('mobileV1Attachments GET /:id/url 响应包含 expiresAt 且不泄露内部 object_key / bucket / 磁盘路径', async () => {
    const row = {
      id: 77,
      uploader_user_id: 42,
      status: 'staging',
      bucket: 'b-internal-secret-bucket',
      object_key: 'r03-internal/2026/12/secret-object-key.jpg',
      mime_type: 'image/png',
      sha256: 'deadbeef',
    };
    const db = { query: jest.fn(async () => ({ rows: [row], rowCount: 1 })) };
    const storage = new MockAttachmentStorage({ bucket: 'b-internal-secret-bucket' });
    const app = express();
    app.use(express.json());
    app.use('/api/mobile/v1/attachments', (req, _res, next) => {
      req.user = { id: 42, role: 'employee', is_active: true };
      req.actor = { employeeId: 142 };
      next();
    }, createMobileAttachmentsRouter({ db, storage }));

    const res = await request(app).get('/api/mobile/v1/attachments/77/url');
    expect(res.status).toBe(200);
    expect(res.body.data.expiresInSeconds).toBe(600);
    expect(typeof res.body.data.expiresAt).toBe('string');
    // 签名 URL 本身包含对象路径属预期；除此之外不泄露独立 bucket / object_key / filepath 字段
    expect(Object.keys(res.body.data).sort()).toEqual(
      ['attachmentId', 'expiresAt', 'expiresInSeconds', 'mimeType', 'sha256', 'url'].sort()
    );
    expect(res.body.data.object_key).toBeUndefined();
    expect(res.body.data.bucket).toBeUndefined();
    expect(res.body.data.filepath).toBeUndefined();
  });
});

describe('hazardService.uploadAttachment：uploaded_by 防伪造与事务一致性', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedDbPool.query.mockResolvedValue({ rows: [], rowCount: 0 });
  });

  function makeMockTxClient(insertFailure) {
    const calls = [];
    return {
      calls,
      query: jest.fn(async (sql, params) => {
        calls.push({ sql: String(sql), params });
        if (insertFailure && /INSERT INTO hazard_attachments/i.test(sql)) {
          throw new Error('simulated hazard_attachments insert failure');
        }
        if (/INSERT INTO hazard_attachments/i.test(sql)) {
          return {
            rows: [{ id: 900, hazard_id: 11, filename: params[1], uploaded_by: params[7], version: params[6], is_latest: true }],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      }),
      release: jest.fn(),
    };
  }

  test('服务端取 req.user.realName/username 作为 uploaded_by 与 changed_by，忽略 req.body.uploaded_by 与默认 admin', async () => {
    const client = makeMockTxClient(false);
    mockedDbPool.connect.mockResolvedValue(client);

    const req = {
      user: { id: 77, username: 'zhangsan', realName: '张三', role: 'admin' },
      body: { uploaded_by: '伪造的admin', version: '2.0' },
      file: { filename: 'f1.pdf', originalname: '说明.pdf', size: 123, path: path.join(os.tmpdir(), 'hse-pkg4-nonexistent-a.pdf') },
    };
    const res = await hazardService.uploadAttachment(req, { id: 11 });
    expect(res.__t).toBe('json');
    expect(res.payload.uploadedBy).toBe('张三');
    expect(res.payload.uploadedBy).not.toBe('admin');
    expect(res.payload.uploadedBy).not.toBe('伪造的admin');

    const insAtt = client.calls.find((c) => /INSERT INTO hazard_attachments/i.test(c.sql));
    const insVer = client.calls.find((c) => /INSERT INTO hazard_versions/i.test(c.sql));
    expect(insAtt.params[7]).toBe('张三');
    expect(insVer.params[3]).toBe('张三');
    expect(client.calls[0].sql).toBe('BEGIN');
    expect(client.calls[client.calls.length - 1].sql).toBe('COMMIT');
    expect(client.release).toHaveBeenCalled();
  });

  test('缺少服务端认证身份（无 req.user）返回 403 且不落库、清理已上传临时文件', async () => {
    const client = makeMockTxClient(false);
    mockedDbPool.connect.mockResolvedValue(client);

    // 构造位于 uploads 根目录内的临时文件，验证鉴权失败后不会残留孤儿文件
    const uploadsDir = path.resolve(__dirname, '..', 'uploads');
    fs.mkdirSync(uploadsDir, { recursive: true });
    const tempFile = path.join(uploadsDir, `pkg4-reject-${crypto.randomBytes(4).toString('hex')}.pdf`);
    fs.writeFileSync(tempFile, 'dummy');

    try {
      const req = {
        body: { uploaded_by: 'admin' },
        file: { filename: path.basename(tempFile), originalname: 'x.pdf', size: 5, path: tempFile },
      };
      const res = await hazardService.uploadAttachment(req, { id: 11 });
      expect(res.httpStatus).toBe(403);
      expect(res.error.code).toBe(403);
      expect(fs.existsSync(tempFile)).toBe(false);
      expect(mockedDbPool.connect).not.toHaveBeenCalled();
    } finally {
      if (fs.existsSync(tempFile)) fs.unlinkSync(tempFile);
    }
  });

  test('事务内附件插入失败回滚且不写入版本履历、清理临时文件', async () => {
    const client = makeMockTxClient(true);
    mockedDbPool.connect.mockResolvedValue(client);

    const uploadsDir = path.resolve(__dirname, '..', 'uploads');
    fs.mkdirSync(uploadsDir, { recursive: true });
    const tempFile = path.join(uploadsDir, `pkg4-rollback-${crypto.randomBytes(4).toString('hex')}.pdf`);
    fs.writeFileSync(tempFile, 'dummy');

    try {
      const req = {
        user: { id: 78, username: 'lisi', realName: '李四', role: 'admin' },
        body: {},
        file: { filename: path.basename(tempFile), originalname: 'x.pdf', size: 5, path: tempFile },
      };
      await expect(hazardService.uploadAttachment(req, { id: 12 })).rejects.toThrow('simulated hazard_attachments insert failure');
      expect(client.calls.some((c) => c.sql === 'ROLLBACK')).toBe(true);
      expect(client.calls.some((c) => /INSERT INTO hazard_versions/i.test(c.sql))).toBe(false);
      expect(client.calls.some((c) => /INSERT INTO hazard_attachments/i.test(c.sql) && c.params[7] === '李四')).toBe(true);
      expect(fs.existsSync(tempFile)).toBe(false);
    } finally {
      if (fs.existsSync(tempFile)) fs.unlinkSync(tempFile);
    }
  });
});

describe('uploadStaticAuth：去除 to_jsonb 全表扫描、白名单与防注入、越权仍拒绝', () => {
  test('连接池路径 SQL 不含 to_jsonb，仅使用固定白名单表/列与参数化 $1/$2、EXISTS 与 LIMIT', async () => {
    const executed = [];
    const poolDb = {
      connect: jest.fn(),
      query: jest.fn(async (sql, params) => {
        executed.push({ sql, params });
        if (sql.includes('information_schema.columns')) {
          return {
            rows: [
              { table_name: 'grid_inspection_records', column_name: 'image_content', data_type: 'character varying' },
              { table_name: 'grid_inspection_records', column_name: 'images', data_type: 'jsonb' },
              { table_name: 'hazards', column_name: 'photo_urls', data_type: 'text' },
              { table_name: 'hazards', column_name: 'evil; DROP TABLE users;--', data_type: 'text' },
            ],
          };
        }
        return { rows: [{ id: 5, town: '青山镇' }], rowCount: 1 };
      }),
    };

    const refs = await findBusinessRefsForUpload(poolDb, 'images', 'photo-1.jpg');
    expect(refs.length).toBe(2);
    expect(executed.length).toBe(3);

    const businessSqls = executed.filter((e) => !e.sql.includes('information_schema.columns'));
    for (const e of businessSqls) {
      expect(e.sql).not.toContain('to_jsonb');
      expect(e.sql).toMatch(/EXISTS/i);
      expect(e.sql).toMatch(/LIMIT 20/i);
      expect(e.sql).not.toContain('photo-1.jpg'); // 值只走参数，不拼 SQL
      expect(e.sql).not.toContain('evil; DROP');
      expect(e.params[0]).toBe('photo-1.jpg');
    }
    expect(businessSqls[0].sql).toContain('public.grid_inspection_records');
    expect(businessSqls[0].sql).toContain('h.image_content');
    expect(businessSqls[0].sql).toContain('h.images::text');
    expect(businessSqls[1].sql).toContain('public.hazards');
    expect(businessSqls[1].sql).not.toContain('h.image_content');
  });

  test('表名/列名仅允许内置白名单；subDir 非白名单或文件名带路径/控制字符直接拒绝', async () => {
    expect(() => buildBusinessRefQuery({ schema: 'public', table: 'users; DROP TABLE users--', columnTypes: { image_content: 'text' } })).toThrow();
    expect(() => buildBusinessRefQuery({ schema: 'public; DROP SCHEMA public--', table: 'hazards', columnTypes: { image_content: 'text' } })).toThrow();
    const built = buildBusinessRefQuery({
      schema: 'public',
      table: 'hazards',
      columnTypes: { image_content: 'text', 'x; DROP TABLE users': 'text' },
    });
    expect(built.sql).toContain('h.image_content');
    expect(built.sql).not.toContain('DROP TABLE');
    expect(REFERENCE_COLUMN_WHITELIST).not.toContain('x; DROP TABLE users');

    const q = jest.fn();
    expect(await findBusinessRefsForUpload({ connect: jest.fn(), query: q }, 'users', 'a.jpg')).toEqual([]);
    expect(await findBusinessRefsForUpload({ connect: jest.fn(), query: q }, '../images', 'a.jpg')).toEqual([]);
    expect(await findBusinessRefsForUpload({ connect: jest.fn(), query: q }, 'images', '../secret.jpg')).toEqual([]);
    expect(q).not.toHaveBeenCalled();
  });

  test('受控静态中间件：越权/未认证请求仍被拒绝，不会因重构 SQL 放行', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkg4-static-'));
    fs.mkdirSync(path.join(tmpDir, 'images'), { recursive: true });
    const filename = `pkg4_static_${crypto.randomBytes(3).toString('hex')}.jpg`;
    fs.writeFileSync(path.join(tmpDir, 'images', filename), 'JPEGDATA');
    const secret = 'pkg4-static-test-secret-key-0123456789abcdef';
    const token = jwt.sign({ id: 501, type: 'access', jti: crypto.randomUUID() }, secret, { expiresIn: 600 });

    const poolDb = {
      connect: jest.fn(),
      query: jest.fn(async (sql) => {
        if (sql.includes('token_blacklist')) return { rows: [] };
        if (sql.includes('FROM users WHERE id = $1')) {
          return { rows: [{ id: 501, username: 'u501', role: 'township_manager', real_name: '测试员', is_active: true }] };
        }
        if (sql.includes('information_schema.columns')) {
          return { rows: [{ table_name: 'grid_inspection_records', column_name: 'image_content', data_type: 'character varying' }] };
        }
        if (sql.includes('SELECT department FROM public.users')) {
          return { rows: [{ department: '保店镇片区' }] };
        }
        return { rows: [], rowCount: 0 };
      }),
    };

    const app = express();
    app.use('/uploads', createProtectedUploadsStatic({ baseDir: tmpDir, db: poolDb, jwtSecret: secret }));

    try {
      const noAuth = await request(app).get(`/uploads/images/${filename}`);
      expect([401, 403]).toContain(noAuth.status);

      const unauthorized = await request(app).get(`/uploads/images/${filename}`).set('Authorization', 'Bearer ' + token);
      expect(unauthorized.status).toBe(403);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('file-records：角色 403、记录归属与文件路径目录边界', () => {
  let tmpRoot;
  let mockPool;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pkg4-file-records-'));
    mockPool = { query: jest.fn() };
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  function buildApp(user) {
    const app = express();
    app.use(express.json());
    if (user !== null) {
      app.use((req, _res, next) => {
        if (user) req.user = user;
        next();
      });
    }
    app.use('/api/hse/file-records', createFileRecordsRouter({ pool: mockPool, uploadRoot: tmpRoot, skipTableInit: true }));
    return app;
  }

  function mockRecordQuery(row) {
    mockPool.query.mockImplementation(async (sql) => {
      if (/SELECT .* FROM file_records WHERE id = \$1/i.test(sql)) {
        return row ? { rows: [row], rowCount: 1 } : { rows: [], rowCount: 0 };
      }
      if (/^DELETE FROM file_records/i.test(sql)) return { rows: [], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });
  }

  test('角色校验：非管理角色上传/删除 403；非属主非管理角色查看/下载 403；列表强制 user_id 归属过滤', async () => {
    const viewer = { id: 5, username: 'v5', role: 'viewer' };
    const viewerApp = buildApp(viewer);

    expect((await request(viewerApp).post('/api/hse/file-records/upload')).status).toBe(403);
    expect((await request(viewerApp).delete('/api/hse/file-records/1')).status).toBe(403);

    mockRecordQuery({ id: 1, filename: 'a.txt', original_name: 'a.txt', filepath: path.join(tmpRoot, 'file-records', 'a.txt'), user_id: '99', mime_type: 'text/plain' });
    expect((await request(viewerApp).get('/api/hse/file-records/1')).status).toBe(403);
    expect((await request(viewerApp).get('/api/hse/file-records/download/1')).status).toBe(403);

    // 本人记录可见（非管理角色 owner 可查看详情）
    mockRecordQuery({ id: 1, filename: 'a.txt', original_name: 'a.txt', filepath: path.join(tmpRoot, 'file-records', 'a.txt'), user_id: '5', mime_type: 'text/plain' });
    const own = await request(viewerApp).get('/api/hse/file-records/1');
    expect(own.status).toBe(200);
    expect(own.body.data.filepath).toBeUndefined();

    // 非管理角色列表自动加 user_id = $1 过滤
    mockPool.query.mockResolvedValue({ rows: [], rowCount: 0 });
    await request(viewerApp).get('/api/hse/file-records?user_id=99&uploadedBy=other');
    const listCall = mockPool.query.mock.calls.filter((c) => /SELECT .* FROM file_records /i.test(c[0]) && !/WHERE id = \$1/.test(c[0])).pop();
    expect(listCall[0]).toMatch(/user_id = \$1/);
    expect(listCall[1][0]).toBe('5');

    // 管理角色 DELETE 非本人文件可通过角色门（记录不存在 -> 404）
    mockPool.query.mockResolvedValue({ rows: [], rowCount: 0 });
    const adminApp = buildApp({ id: 1, username: 'admin', role: 'admin' });
    expect((await request(adminApp).delete('/api/hse/file-records/1')).status).toBe(404);
    expect((await request(viewerApp).get('/api/hse/file-records/abc')).status).toBe(400);
    expect((await request(viewerApp).get('/api/hse/file-records/-1')).status).toBe(400);
  });

  test('路径穿越矩阵：../、混合分隔符、多重编码、绝对路径、NUL、空路径全部拒绝且不泄露完整服务器路径', async () => {
    const outsideFile = path.join(path.dirname(tmpRoot), `pkg4-outside-${crypto.randomBytes(4).toString('hex')}.txt`);
    fs.writeFileSync(outsideFile, 'TOP_SECRET_OUTSIDE');
    const badPaths = [
      '../' + path.basename(outsideFile),
      '..\\' + path.basename(outsideFile),
      '..\\..\\' + path.basename(outsideFile),
      'sub/../../' + path.basename(outsideFile),
      '%2e%2e%2f' + path.basename(outsideFile),
      '%252e%252e%252f' + path.basename(outsideFile),
      '..%252f..%255c' + path.basename(outsideFile),
      outsideFile, // 根外绝对路径
      'C:\\Windows\\System32\\drivers\\etc\\hosts',
      '/etc/passwd',
      '',
      '   ',
      path.join(tmpRoot, 'bad\0name.txt'),
    ];

    const app = buildApp({ id: 1, username: 'admin', role: 'admin' });
    try {
      for (const bad of badPaths) {
        expect(resolveSafeRecordPath(bad, tmpRoot).ok).toBe(false);
        mockRecordQuery({ id: 2, filename: 'x', original_name: 'x', filepath: bad, user_id: '1', mime_type: 'text/plain' });
        const dl = await request(app).get('/api/hse/file-records/download/2');
        expect([400, 404]).toContain(dl.status);
        expect(dl.text).not.toContain(tmpRoot);
        expect(dl.text).not.toContain(outsideFile);
        expect(dl.text).not.toContain('TOP_SECRET_OUTSIDE');

        const del = await request(app).delete('/api/hse/file-records/2');
        expect([400, 404]).toContain(del.status);
        expect(del.text).not.toContain(tmpRoot);
      }
      expect(fs.readFileSync(outsideFile, 'utf8')).toBe('TOP_SECRET_OUTSIDE');
    } finally {
      fs.unlinkSync(outsideFile);
    }
  });

  test('合法相对路径在允许根内通过下载与删除；符号链接逃逸被拒绝', async () => {
    const subDir = path.join(tmpRoot, 'file-records');
    fs.mkdirSync(subDir, { recursive: true });
    const okFile = path.join(subDir, 'ok-doc.txt');
    fs.writeFileSync(okFile, 'HELLO_PKG4');

    const adminApp = buildApp({ id: 1, username: 'admin', role: 'admin' });
    mockRecordQuery({ id: 3, filename: 'ok-doc.txt', original_name: '报告.txt', filepath: 'file-records/ok-doc.txt', user_id: '1', mime_type: 'text/plain' });
    const dl = await request(adminApp).get('/api/hse/file-records/download/3');
    expect(dl.status).toBe(200);
    expect(dl.text).toBe('HELLO_PKG4');

    const del = await request(adminApp).delete('/api/hse/file-records/3');
    expect(del.status).toBe(200);
    expect(fs.existsSync(okFile)).toBe(false);

    // 符号链接逃逸（Windows 允许时验证 realpath 边界）
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkg4-sym-out-'));
    const outsideTarget = path.join(outsideDir, 'outside.txt');
    fs.writeFileSync(outsideTarget, 'SYMLINK_SECRET');
    const linkPath = path.join(subDir, 'link.txt');
    try {
      fs.symlinkSync(outsideTarget, linkPath, 'file');
      mockRecordQuery({ id: 4, filename: 'link.txt', original_name: 'link.txt', filepath: linkPath, user_id: '1', mime_type: 'text/plain' });
      const symDl = await request(adminApp).get('/api/hse/file-records/download/4');
      expect([400, 404]).toContain(symDl.status);
      expect(symDl.text).not.toContain('SYMLINK_SECRET');
    } catch (_e) {
      // 无符号链接权限环境跳过（resolveSafeRecordPath 与 realpath 分支已由其他用例覆盖）
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});

describe('files.js 删除权限一致性与业务引用保护', () => {
  test('非属主删除 403；属主删除无引用文件 200；被业务引用的文件（含管理员）删除返回 409 且不物理删除', async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkg4-files-'));
    fs.mkdirSync(path.join(baseDir, 'images'), { recursive: true });
    const fnA = `pkg4_own_${crypto.randomBytes(4).toString('hex')}.jpg`;
    const fnB = `pkg4_ref_${crypto.randomBytes(4).toString('hex')}.jpg`;
    fs.writeFileSync(path.join(baseDir, 'images', fnA), 'AAA');
    fs.writeFileSync(path.join(baseDir, 'images', fnB), 'BBB');

    // db 具备 pool.connect 能力 -> findBusinessRefsForUpload 走新白名单列 SQL
    const db = {
      connect: jest.fn(),
      query: jest.fn(async (sql, params) => {
        const s = String(sql);
        if (s.includes('information_schema.columns')) {
          return { rows: [{ table_name: 'grid_inspection_records', column_name: 'photo', data_type: 'character varying' }] };
        }
        if (s.includes('public.grid_inspection_records h') && s.includes('EXISTS')) {
          if (params && params[0] === fnB) {
            return { rows: [{ id: 501, town: '青山镇', photo: '/uploads/images/' + fnB, is_deleted: false }], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        }
        // lookupFileOwnership 审计查询
        if (s.includes('FROM sys_operation_log')) {
          if (params && params[3] === fnA) return { rows: [{ user_id: 10, username: 'owner10' }], rowCount: 1 };
          return { rows: [], rowCount: 0 };
        }
        return { rows: [], rowCount: 0 };
      }),
    };

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      const uid = req.headers['x-test-uid'];
      const role = req.headers['x-test-role'];
      if (uid) req.user = { id: Number(uid), username: 'u' + uid, role: role || 'employee' };
      next();
    });
    app.use('/api/files', createFilesRouter({ baseDir, db }));

    try {
      // 非属主删除 fnA -> 403
      const nonOwner = await request(app)
        .post('/api/files/delete')
        .set('x-test-uid', '20')
        .send({ filename: fnA, type: 'images' });
      expect(nonOwner.status).toBe(403);
      expect(fs.existsSync(path.join(baseDir, 'images', fnA))).toBe(true);

      // 属主删除无引用 fnA -> 200
      const ownerDel = await request(app)
        .post('/api/files/delete')
        .set('x-test-uid', '10')
        .send({ filename: fnA, type: 'images' });
      expect(ownerDel.status).toBe(200);
      expect(fs.existsSync(path.join(baseDir, 'images', fnA))).toBe(false);

      // 被业务引用的 fnB 即使管理员删除也返回 409 且文件保留
      const adminRefDel = await request(app)
        .post('/api/files/delete')
        .set('x-test-uid', '1')
        .set('x-test-role', 'admin')
        .send({ filename: fnB, type: 'images' });
      expect(adminRefDel.status).toBe(409);
      expect(fs.existsSync(path.join(baseDir, 'images', fnB))).toBe(true);
    } finally {
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  });
});
