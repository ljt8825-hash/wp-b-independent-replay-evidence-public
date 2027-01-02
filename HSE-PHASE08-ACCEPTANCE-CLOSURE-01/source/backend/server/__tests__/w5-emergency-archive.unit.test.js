/**
 * W5 — 事故结构迁移 / 应急档案 / 安全档案 单元测试（mock pool，不连库）
 *
 * 覆盖：
 *  1. 下载路径穿越拒绝（403）
 *  2. 受限角色越权下载 403（本人上传放行）
 *  3. 文件版本列表 / 新增版本（document_versions 真实表）
 *  4. 应急演练评估 / 问题整改 / 参与人员字段读写
 *  5. 事故 schema-not-ready → 503 SCHEMA_NOT_READY 响应
 */
const path = require('path');
const fs = require('fs');

// 审计写入不参与断言，统一静默
jest.mock('../routes/audit', () => ({ auditLog: jest.fn().mockResolvedValue(undefined) }));

function mockPool(queryImpl) {
  const pool = {
    query: jest.fn(queryImpl),
    connect: jest.fn(),
    end: jest.fn(),
  };
  jest.doMock('../config/db', () => ({
    pool,
    isConnected: jest.fn(() => true),
  }));
  return pool;
}

describe('W5 · 安全档案下载安全', () => {
  beforeEach(() => jest.resetModules());

  test('路径穿越（../）被拒绝并返回 403', () => {
    mockPool(jest.fn());
    const svc = require('../services/documentService');
    let error;
    try {
      svc.resolveDownloadPath('../../../../Windows/win.ini');
    } catch (e) {
      error = e;
    }
    expect(error).toBeDefined();
    expect(error.statusCode).toBe(403);
    expect(error.code).toBe('FORBIDDEN');
  });

  test('上传根目录内的文件可通过路径校验', () => {
    mockPool(jest.fn());
    const svc = require('../services/documentService');
    const inside = path.resolve(__dirname, '../uploads/documents/demo.pdf');
    expect(svc.resolveDownloadPath(inside)).toBe(inside);
  });

  test('受限角色下载他人文件 → 403；本人文件放行', async () => {
    const fileRow = {
      id: 10,
      file_path: path.resolve(__dirname, '../uploads/documents/demo.pdf'),
      original_name: 'demo.pdf',
      file_size: 3,
      mime_type: 'application/pdf',
      uploaded_by: 'someone_else',
      source_type: null,
      source_id: null,
      metadata: null,
      is_deleted: false,
    };
    mockPool(jest.fn().mockResolvedValue({ rows: [fileRow] }));
    const svc = require('../services/documentService');
    const req = { user: { id: 1, username: 'me', role: 'grid_inspector' } };
    const res = { setHeader: jest.fn() };

    await expect(svc.downloadFile(req, res, 10)).rejects.toMatchObject({
      statusCode: 403,
      code: 'FORBIDDEN',
    });

    fileRow.uploaded_by = 'me';
    const svc2 = require('../services/documentService');
    // 文件不存在时返回 null，但访问控制已通过（不会 403）
    await expect(svc2.downloadFile(req, res, 10)).resolves.toBeNull();
  });

  test('特权角色保持全量访问', async () => {
    mockPool(jest.fn());
    const svc = require('../services/documentService');
    const ok = await svc.canAccessFile(
      { uploaded_by: 'other', metadata: null, source_type: null, source_id: null },
      { username: 'admin', role: 'hse_manager' },
    );
    expect(ok).toBe(true);
  });
});

describe('W5 · 安全档案版本（document_versions）', () => {
  beforeEach(() => jest.resetModules());

  test('版本列表按 file_id 查询并映射为驼峰', async () => {
    const fileRow = {
      id: 8, uploaded_by: 'admin', metadata: null, source_type: null, source_id: null,
    };
    const versionRows = [
      {
        id: 2, file_id: 8, version_number: 'v2', version_description: '修订',
        storage_name: 'b.pdf', file_path: '/uploads/b.pdf', file_size: 20,
        is_latest: true, status: 'active', created_by: 'admin', created_at: '2026-12-04T00:00:00Z',
      },
      {
        id: 1, file_id: 8, version_number: 'v1', version_description: null,
        storage_name: 'a.pdf', file_path: '/uploads/a.pdf', file_size: 10,
        is_latest: false, status: 'active', created_by: 'admin', created_at: '2026-12-01T00:00:00Z',
      },
    ];
    const pool = mockPool(
      jest.fn()
        .mockResolvedValueOnce({ rows: [fileRow] })
        .mockResolvedValueOnce({ rows: versionRows }),
    );
    const svc = require('../services/documentService');
    const list = await svc.getFileVersions(8, { username: 'admin', role: 'admin' });
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({ versionNumber: 'v2', isLatest: true, fileId: 8 });
    expect(pool.query.mock.calls[1][0]).toContain('document_versions');
  });

  test('上传新版本：写入版本表、切换 is_latest、同步主文件指针', async () => {
    const fileRow = {
      id: 8, uploaded_by: 'admin', metadata: null, source_type: null, source_id: null,
    };
    const inserted = {
      id: 3, file_id: 8, version_number: 'v3', version_description: '补充附件',
      storage_name: 'c.pdf', file_path: __filename, file_size: 1,
      is_latest: true, status: 'active', created_by: 'admin', created_at: '2026-12-04T00:00:00Z',
    };
    const client = {
      query: jest.fn()
        .mockResolvedValueOnce({ rows: [] })          // BEGIN
        .mockResolvedValueOnce({ rows: [fileRow] })   // SELECT ... FOR UPDATE
        .mockResolvedValueOnce({ rows: [] })          // 旧版本 is_latest=false
        .mockResolvedValueOnce({ rows: [inserted] })  // INSERT version
        .mockResolvedValueOnce({ rows: [] })          // UPDATE document_files
        .mockResolvedValueOnce({ rows: [] }),         // COMMIT
      release: jest.fn(),
    };
    const pool = mockPool(jest.fn());
    pool.connect.mockResolvedValue(client);
    const svc = require('../services/documentService');

    const result = await svc.uploadFileVersion({
      fileId: 8,
      file: { path: __filename, filename: 'c.pdf', size: 1 },
      body: { versionNumber: 'v3', versionDescription: '补充附件' },
      user: { id: 1, username: 'admin', role: 'admin' },
      fileUrl: '/uploads/c.pdf',
    });

    expect(result).toMatchObject({ versionNumber: 'v3', isLatest: true });
    expect(fs.existsSync(__filename)).toBe(true);
    expect(client.query.mock.calls[3][0]).toContain('INSERT INTO document_versions');
    expect(client.query.mock.calls[4][0]).toContain('UPDATE document_files');
    expect(client.release).toHaveBeenCalled();
  });
});

describe('W5 · 应急演练评估 / 问题整改 / 参与人员', () => {
  beforeEach(() => jest.resetModules());

  test('演练元数据标记可往返编解码，remark 对前端剥离', () => {
    mockPool(jest.fn());
    const svc = require('../services/emergencyService');
    const meta = {
      participants: [{ name: '张三', role: '指挥' }],
      evaluation: { score: 90, level: '优秀', summary: '组织有序' },
      issues: [{ description: '通讯不畅', status: 'open' }],
    };
    const encoded = svc.encodeDrillMeta('原有备注', meta);
    expect(encoded).toContain('[W5-DRILL-META]');
    expect(svc.decodeDrillMeta(encoded)).toMatchObject(meta);
    expect(svc.stripDrillMeta(encoded)).toBe('原有备注');
    expect(svc.formatDrillRow({ id: 1, remark: encoded }).evaluation.score).toBe(90);
  });

  test('内存模式写入评估/整改/参与人员后详情可读回', async () => {
    jest.doMock('../config/db', () => ({
      pool: { query: jest.fn(), connect: jest.fn() },
      isConnected: jest.fn(() => false),
    }));
    const svc = require('../services/emergencyService');
    const created = await svc.drillCreate(
      { name: '消防演练', drillType: '实战演练', drillDate: '2026-12-04' },
      { userId: 1, username: 'admin' },
    );
    const id = created.payload.id;

    await svc.drillParticipantsUpdate(id, {
      participants: [{ name: '李四', role: '队员' }, { name: '王五' }],
    }, { userId: 1, username: 'admin' });
    await svc.drillEvaluationUpdate(id, {
      score: 88, level: '良好', summary: '响应及时', evaluator: 'admin',
    }, { userId: 1, username: 'admin' });
    await svc.drillIssuesUpdate(id, {
      issues: [{ description: '疏散标识不足', responsible: '安全科', deadline: '2026-12-20', status: 'rectifying' }],
    }, { userId: 1, username: 'admin' });

    const detail = await svc.drillDetail(id);
    expect(detail.payload.participantsDetail).toHaveLength(2);
    expect(detail.payload.participants).toBe(2);
    expect(detail.payload.evaluation).toMatchObject({ score: 88, level: '良好' });
    expect(detail.payload.issues[0]).toMatchObject({
      description: '疏散标识不足', status: 'rectifying',
    });
  });

  test('非法评估得分/非数组问题返回 validation-error', async () => {
    jest.doMock('../config/db', () => ({
      pool: { query: jest.fn(), connect: jest.fn() },
      isConnected: jest.fn(() => false),
    }));
    const svc = require('../services/emergencyService');
    const badScore = await svc.drillEvaluationUpdate(1, { score: 120, summary: 'x' });
    expect(badScore.__t).toBe('validation-error');
    const badIssues = await svc.drillIssuesUpdate(1, { issues: 'not-array' });
    expect(badIssues.__t).toBe('validation-error');
  });
});

describe('W5 · 事故结构未就绪统一 503', () => {
  beforeEach(() => {
    jest.resetModules();
    jest.unmock('../services/accidentService');
  });

  test('缺表时 requireRuntimeSchema 返回 schema-not-ready 描述符', async () => {
    mockPool(jest.fn().mockResolvedValue({
      rows: [{ table_name: 'accidents', column_name: 'id' }],
    }));
    const svc = require('../services/accidentService');
    const gate = await svc.requireRuntimeSchema();
    expect(gate.__t).toBe('schema-not-ready');
    expect(gate.missingTables).toEqual(
      expect.arrayContaining(['accident_rectifications']),
    );
  });

  test('controller 将 schema-not-ready 解释为 HTTP 503 + code=SCHEMA_NOT_READY', async () => {
    jest.doMock('../services/accidentService', () => ({
      accidentList: jest.fn().mockResolvedValue({
        __t: 'schema-not-ready',
        missingTables: ['accident_rectifications'],
        missingColumns: ['accidents.investigator'],
        message: '数据库结构未就绪',
      }),
    }));
    const ctl = require('../controllers/accidentController');
    const json = jest.fn();
    const res = {
      status: jest.fn().mockReturnThis(),
      json,
    };
    await ctl.list({ query: {}, user: { id: 1 } }, res);
    expect(res.status).toHaveBeenCalledWith(503);
    expect(json.mock.calls[0][0]).toMatchObject({
      code: 'SCHEMA_NOT_READY',
      data: {
        missingTables: ['accident_rectifications'],
        missingColumns: ['accidents.investigator'],
      },
    });
  });

  test('历史中英混用状态归一：pending/closed/已结案', () => {
    mockPool(jest.fn());
    const svc = require('../services/accidentService');
    expect(svc.normalizeStatus('pending')).toBe('reported');
    expect(svc.normalizeStatus('closed')).toBe('closed');
    expect(svc.normalizeStatus('已结案')).toBe('closed');
    expect(svc.normalizeStatus('处理中')).toBe('processing');
  });
});
