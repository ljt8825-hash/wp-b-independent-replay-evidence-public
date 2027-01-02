/**
 * HSE-R03-CLOSURE-FIX01 WP-A — 附件授权闭环单元测试（A4-1 ~ A4-10）
 *
 * 覆盖：
 *  - A1 业务类型权限不混用（patrol / hazard / training_activity / employee_induction 独立判定）
 *  - A2 具体业务记录存在性与乡镇归属范围（townOfDept 口径、users.department、全部 DB 异常 fail-closed）
 *  - A3 /uploads images、hazards 静态图片收紧（普通 JWT 需 归属 + 业务记录引用 + 业务/乡镇权限；
 *         st 能力令牌与管理员保留；/uploads/insurance 按 app.js 前置规则 401/403/410 不回归）
 *
 * 纯内存 mock ../config/db + MockAttachmentStorage + os.tmpdir() 独立目录（afterAll 清理），
 * 不连接真实 PostgreSQL / COS，不写入 server/uploads。
 */
'use strict';

process.env.JWT_SECRET = 'fix01-wpa-attachment-authz-jwt-secret-0123456789abcdef';
process.env.JWT_REFRESH_SECRET = 'fix01-wpa-attachment-authz-refresh-0123456789abcdef';
process.env.NODE_ENV = 'test';

jest.mock('../config/db', () => ({
  pool: {
    query: jest.fn((...args) => {
      if (typeof globalThis.__fix01WpaMockQuery === 'function') {
        return globalThis.__fix01WpaMockQuery(...args);
      }
      return Promise.reject(new Error('单元测试禁止连接真实 PostgreSQL（mock query 未初始化）'));
    }),
    connect: jest.fn(async () => {
      throw new Error('单元测试禁止连接真实 PostgreSQL');
    }),
    on: jest.fn(),
    end: jest.fn(async () => {}),
  },
  isConnected: jest.fn(() => false),
  testConnection: jest.fn(async () => false),
}));

const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');

const { authMiddleware, requireRole, getPermissionsForRole } = require('../middleware/auth');
const {
  createProtectedUploadsStatic,
  signUploadPathToken,
} = require('../middleware/uploadStaticAuth');
const { recordLocalOwnership, removeLocalOwnership } = require('../middleware/upload');
const { MockAttachmentStorage } = require('../services/attachmentStorage');
const {
  canViewBoundBusiness,
  getAttachmentDownloadUrl,
  bindAttachments,
  townOfDept,
  PATROL_REVIEW_PERMISSIONS,
  HAZARD_REVIEW_PERMISSIONS,
  ACTIVITY_REVIEW_PERMISSIONS,
} = require('../services/attachmentService');
const { createMobileAttachmentsRouter } = require('../routes/mobileV1Attachments');
const { ERRORS } = require('../constants/r03Contracts');

const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('fix01-jpg-payload', 'utf8')]);
const BMP = Buffer.concat([Buffer.from('BM', 'utf8'), Buffer.from('fix01-bmp-payload', 'utf8')]);
const PDF = Buffer.from('%PDF-1.4\nfix01-insurance-secret\n%%EOF\n', 'utf8');

// 测试用户（id / employee_id / department 覆盖多乡镇与角色矩阵）
const U = {
  ADMIN: { id: 1, username: 'admin', role: 'admin', real_name: '系统管理员', is_active: true, department: '安全环保部', employee_id: 9001 },
  SYSADMIN: { id: 2, username: 'sysadmin', role: 'system_admin', real_name: '超级管理员', is_active: true, department: '信息中心', employee_id: 9002 },
  HSE: { id: 3, username: 'hsemgr', role: 'hse_manager', real_name: 'HSE经理', is_active: true, department: '安全环保部', employee_id: 9003 },
  QS_TOWN: { id: 10, username: 'qs_manager', role: 'township_manager', real_name: '青山镇负责人', is_active: true, department: '青山镇片区', employee_id: 5010 },
  BD_TOWN: { id: 11, username: 'bd_manager', role: 'township_manager', real_name: '保店镇负责人', is_active: true, department: '保店镇', employee_id: 5011 },
  NO_DEPT: { id: 12, username: 'nodept', role: 'township_manager', real_name: '无部门负责人', is_active: true, department: null, employee_id: 5012 },
  PROD_QS: { id: 20, username: 'qs_worker', role: 'production', real_name: '青山镇生产员工', is_active: true, department: '青山镇二班', employee_id: 5020 },
  VIEWER_QS: { id: 30, username: 'qs_viewer', role: 'viewer', real_name: '青山镇查看者', is_active: true, department: '青山镇片区', employee_id: 5030 },
  BD_VIEWER: { id: 31, username: 'bd_viewer', role: 'viewer', real_name: '保店镇查看者', is_active: true, department: '保店镇', employee_id: 5031 },
  SUBJECT_VIEWER: { id: 32, username: 'subject_viewer', role: 'viewer', real_name: '受训对象', is_active: true, department: '保店镇', employee_id: 5999 },
  HAZ_REVIEWER_QS: { id: 40, username: 'hz_reviewer', role: 'township_manager', real_name: '青山隐患审核员', is_active: true, department: '青山镇片区', employee_id: 5040 },
};

function pgErr(code, message) {
  return Object.assign(new Error(message || `pg error ${code}`), { code });
}

function findUserRow(state, id) {
  return state.users.find((u) => Number(u.id) === Number(id)) || null;
}

function createMockDb() {
  const state = {
    users: Object.values(U).map((u) => ({ ...u })),
    // FIX02 WP-A：补齐 employee 表记录（由测试用户 employee_id/department 派生，支持真实 SQL 过滤而非预设布尔结果）
    employees: Object.values(U)
      .filter((u) => u.employee_id != null)
      .map((u) => ({ id: u.employee_id, department: u.department, is_deleted: false })),
    attachments: [],
    trainingActivities: [
      { id: 501, submitter_user_id: 20, submitter_employee_id: 5020, subject_employee_id: 5999, town: '青山镇', submitter_dept: '青山镇片区' },
      { id: 502, submitter_user_id: 888, submitter_employee_id: 8888, subject_employee_id: 9999, town: '青山镇', submitter_dept: '青山镇片区' },
      { id: 503, submitter_user_id: 887, submitter_employee_id: 8887, subject_employee_id: 9998, town: null, submitter_dept: '保店镇片区' },
    ],
    patrolRecords: [
      { id: 701, town: '青山镇', area_team: '青山镇片区', is_deleted: false, images: ['/uploads/images/patrol_qs_legit.jpg', 'patrol_ref_only.jpg'] },
      { id: 702, town: '保店镇', area_team: '保店镇', is_deleted: false, images: [] },
      { id: 703, area_team: null, department: null, is_deleted: false, images: [] },
      { id: 704, town: '', department: '', is_deleted: false, images: [] },
      { id: 705, town: '青山镇', is_deleted: true, images: ['deleted_patrol.jpg'] },
    ],
    hazardRecords: [
      { id: 801, town: '青山镇', is_deleted: false, images: ['hz_qs_801.jpg', 'hz_legit_801.jpg', 'viewer_owned_bound.jpg'] },
      { id: 802, town: '保店镇', is_deleted: false, images: [] },
      { id: 803, town: '青山镇', is_deleted: true, images: ['hz_deleted_static.jpg'] },
    ],
    uploadLogs: [],
    auditRows: [],
    blacklisted: new Set(),
    queries: [],
    unexpectedQueries: [],
    missingTables: new Set(),
    failUserDept: false, // false | '42P01' | 'plain'
    failTraining: false, // false | '42P01' | 'plain'
    failPatrolTable: false, // false | '42P01' | 'plain'
    failHazardTable: false, // false | '42P01' | 'plain'
    failRefs: false, // false | true（全部业务引用查询抛 42P01） | 'plain'
    refsOverride: null, // { patrol?: rows, hazard?: rows } 模拟引用检索命中但按 id 复查不存在等场景
  };

  const tableFailure = (flag) => {
    if (flag === 'plain') return new Error('Connection terminated unexpectedly');
    return pgErr('42P01', 'relation does not exist');
  };

  const query = async (sql, params = []) => {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    state.queries.push({ sql: s, params });

    if (/^SELECT id, department, is_deleted FROM public\.employee WHERE id = \$1$/i.test(s)) {
      const e = state.employees.find((x) => Number(x.id) === Number(params[0]));
      return { rows: e ? [{ id: e.id, department: e.department, is_deleted: e.is_deleted }] : [], rowCount: e ? 1 : 0 };
    }

    // 1. 审计写入（writeFileAuditLog）
    if (/^INSERT INTO (public\.)?sys_operation_log\b/i.test(s)) {
      state.auditRows.push({
        user_id: params[0],
        username: params[1],
        action: params[2],
        module: params[3],
        status_code: params[6],
        detail: params[7] != null ? JSON.parse(params[7]) : null,
      });
      return { rows: [], rowCount: 1 };
    }

    // 2. 上传归属查询（lookupFileOwnership 来源 1：sys_operation_log 中服务端 file_upload 审计）
    if (/^SELECT user_id, username FROM sys_operation_log\b/i.test(s) && s.includes("detail->>'subDir'")) {
      const subDir = params[2];
      const filename = params[3];
      const manual = state.uploadLogs.filter((l) => l.subDir === subDir && l.filename === filename);
      const fromAudit = state.auditRows
        .filter((l) => l.module === 'files' && l.action === 'file_upload' && l.detail && l.detail.subDir === subDir && l.detail.filename === filename)
        .map((l) => ({ user_id: l.user_id, username: l.username }));
      const all = [...manual, ...fromAudit];
      return { rows: all.length ? [{ ...all[all.length - 1] }] : [], rowCount: all.length ? 1 : 0 };
    }

    // 3. JWT 黑名单
    if (/^SELECT 1 FROM token_blacklist/i.test(s)) {
      const hit = state.blacklisted.has(String(params[0]));
      return { rows: hit ? [{ '?column?': 1 }] : [], rowCount: hit ? 1 : 0 };
    }

    // 4. 用户 department 查询（必须放在通用 users 查询之前）
    if (/^SELECT department FROM public\.users WHERE id = \$1$/i.test(s)) {
      if (state.failUserDept) throw tableFailure(state.failUserDept);
      const u = findUserRow(state, params[0]);
      return u
        ? { rows: [{ department: u.department != null ? u.department : null }], rowCount: 1 }
        : { rows: [], rowCount: 0 };
    }

    // 5. verifyBearerJwt / authMiddleware 的用户状态查询（列清单与生产 SQL 完全一致）
    if (/^SELECT id, username, role, real_name, is_active FROM users WHERE id = \$1$/i.test(s)) {
      const u = findUserRow(state, params[0]);
      return u
        ? {
            rows: [{ id: u.id, username: u.username, role: u.role, real_name: u.real_name, is_active: u.is_active }],
            rowCount: 1,
          }
        : { rows: [], rowCount: 0 };
    }

    // 6. biz_attachments 元数据与绑定
    if (/^SELECT \* FROM public\.biz_attachments WHERE id = \$1$/i.test(s)) {
      const found = state.attachments.find((r) => String(r.id) === String(params[0]));
      return { rows: found ? [{ ...found }] : [], rowCount: found ? 1 : 0 };
    }
    if (/^SELECT \* FROM public\.biz_attachments WHERE id = ANY\(\$1::bigint\[\]\) FOR UPDATE$/i.test(s)) {
      const wanted = new Set((params[0] || []).map(String));
      const rows = state.attachments.filter((r) => wanted.has(String(r.id))).map((r) => ({ ...r }));
      return { rows, rowCount: rows.length };
    }
    if (/^UPDATE public\.biz_attachments SET status='bound'/i.test(s)) {
      const row = state.attachments.find((r) => String(r.id) === String(params[0]));
      if (row) {
        row.status = 'bound';
        row.biz_type = params[1];
        row.biz_id = params[2];
        row.slot = params[3];
        row.bound_at = new Date();
      }
      return { rows: [], rowCount: row ? 1 : 0 };
    }

    // 7. training_activity_records 乡镇查询
    if (/^SELECT town, submitter_dept FROM public\.training_activity_records WHERE id = \$1$/i.test(s)) {
      if (state.failTraining) throw tableFailure(state.failTraining);
      const rec = state.trainingActivities.find((r) => Number(r.id) === Number(params[0]));
      return {
        rows: rec ? [{ town: rec.town != null ? rec.town : null, submitter_dept: rec.submitter_dept != null ? rec.submitter_dept : null }] : [],
        rowCount: rec ? 1 : 0,
      };
    }

    // 8. training_activity_records 参与者查询（精确 SQL，与生产及不可改旧测试一致）
    if (/^SELECT submitter_user_id, submitter_employee_id, subject_employee_id FROM public\.training_activity_records WHERE id = \$1$/i.test(s)) {
      if (state.failTraining) throw tableFailure(state.failTraining);
      const rec = state.trainingActivities.find((r) => Number(r.id) === Number(params[0]));
      return {
        rows: rec
          ? [{
              submitter_user_id: rec.submitter_user_id,
              submitter_employee_id: rec.submitter_employee_id,
              subject_employee_id: rec.subject_employee_id,
            }]
          : [],
        rowCount: rec ? 1 : 0,
      };
    }

    // 9. 静态文件名业务引用检索（position($1 in to_jsonb(h)::text)）
    if (/^SELECT \* FROM public\.grid_inspection_records h WHERE position\(\$1 in to_jsonb\(h\)::text\) > 0 LIMIT 20$/i.test(s)) {
      if (state.failRefs === true || state.failRefs === '42P01') throw tableFailure('42P01');
      if (state.failRefs === 'plain') throw tableFailure('plain');
      if (state.missingTables.has('public.grid_inspection_records')) throw tableFailure('42P01');
      if (state.refsOverride && state.refsOverride.patrol) {
        const rows = state.refsOverride.patrol.map((r) => ({ ...r }));
        return { rows, rowCount: rows.length };
      }
      const needle = String(params[0]);
      const rows = state.patrolRecords.filter((r) => JSON.stringify(r).includes(needle)).map((r) => ({ ...r }));
      return { rows, rowCount: rows.length };
    }
    if (/^SELECT \* FROM public\.hazards h WHERE position\(\$1 in to_jsonb\(h\)::text\) > 0 LIMIT 20$/i.test(s)) {
      if (state.failRefs === true || state.failRefs === '42P01') throw tableFailure('42P01');
      if (state.failRefs === 'plain') throw tableFailure('plain');
      if (state.missingTables.has('public.hazards')) throw tableFailure('42P01');
      if (state.refsOverride && state.refsOverride.hazard) {
        const rows = state.refsOverride.hazard.map((r) => ({ ...r }));
        return { rows, rowCount: rows.length };
      }
      const needle = String(params[0]);
      const rows = state.hazardRecords.filter((r) => JSON.stringify(r).includes(needle)).map((r) => ({ ...r }));
      return { rows, rowCount: rows.length };
    }

    // 10. patrol / hazard 具体业务记录按 id 查询（fail-closed 42P01 模拟）
    if (/^SELECT \* FROM public\.grid_inspection_records WHERE id = \$1$/i.test(s)) {
      if (state.failPatrolTable || state.missingTables.has('public.grid_inspection_records')) {
        throw tableFailure(state.failPatrolTable || '42P01');
      }
      const rec = state.patrolRecords.find((r) => Number(r.id) === Number(params[0]));
      return { rows: rec ? [{ ...rec }] : [], rowCount: rec ? 1 : 0 };
    }
    if (/^SELECT \* FROM public\.hazards WHERE id = \$1$/i.test(s)) {
      if (state.failHazardTable || state.missingTables.has('public.hazards')) {
        throw tableFailure(state.failHazardTable || '42P01');
      }
      const rec = state.hazardRecords.find((r) => Number(r.id) === Number(params[0]));
      return { rows: rec ? [{ ...rec }] : [], rowCount: rec ? 1 : 0 };
    }

    // 11. lookupFileOwnership 的其他候选来源默认无记录
    if (/\bFROM document_files\b/i.test(s) || /\bFROM file_records\b/i.test(s)) {
      return { rows: [], rowCount: 0 };
    }

    state.unexpectedQueries.push(s);
    throw new Error(`MockDb 收到未预期的 SQL: ${s}`);
  };

  return { state, query: jest.fn(query) };
}

function jwtFor(user, extraClaims = {}) {
  return jwt.sign(
    { type: 'access', id: user.id, username: user.username, role: user.role, ...extraClaims },
    process.env.JWT_SECRET,
    { expiresIn: '1h', jwtid: crypto.randomUUID() }
  );
}

function bearer(user, extraClaims) {
  return `Bearer ${jwtFor(user, extraClaims)}`;
}

function bodyEquals(res, buf) {
  return Buffer.isBuffer(res.body) && res.body.equals(buf);
}

function headerAs(user) {
  return Buffer.from(JSON.stringify(user)).toString('base64');
}

function resetMutableDbFlags(state) {
  state.missingTables = new Set();
  state.failUserDept = false;
  state.failTraining = false;
  state.failPatrolTable = false;
  state.failHazardTable = false;
  state.failRefs = false;
  state.refsOverride = null;
  state.queries.length = 0;
  state.unexpectedQueries.length = 0;
}

let tmpDir;
let mockDb;
let db;
let storage;
let jwtMobileApp; // 真实 authMiddleware（req.user 无 permissions）
let headerMobileApp; // 支持显式 user.permissions 注入（验证最小权限收敛）
let staticApp; // /uploads/insurance（完全复刻 app.js 259-277）+ 受控 /uploads 静态中间件
let localOwnershipKeys = [];

function seedAttachment({ id, status = 'bound', bizType = 'patrol', bizId = 701, uploaderUserId = 20, ext = '.jpg' }) {
  const mimeType = ext === '.png' ? 'image/png' : 'image/jpeg';
  const row = {
    id: String(id),
    biz_type: bizType,
    biz_id: bizId,
    slot: 'scene',
    storage_provider: 'mock',
    bucket: storage.bucket,
    object_key: `hse/test/fix01/${id}${ext}`,
    original_name: `file-${id}${ext}`,
    mime_type: mimeType,
    size_bytes: JPG.length,
    sha256: crypto.createHash('sha256').update(`${id}`).digest('hex'),
    status,
    uploader_user_id: uploaderUserId,
    uploader_employee_id: null,
    created_at: new Date(),
  };
  mockDb.state.attachments.push(row);
  storage.objects.set(row.object_key, Buffer.from(JPG));
  return row;
}

function ownFile(relPosix, user) {
  const [subDir, ...rest] = relPosix.split('/');
  const filename = rest.join('/');
  recordLocalOwnership({ baseDir: tmpDir, subDir, filename, user });
  localOwnershipKeys.push({ subDir, filename });
}

function writeStatic(relPosix, buf = JPG) {
  const p = path.join(tmpDir, relPosix);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, buf);
}

beforeAll(() => {
  tmpDir = path.resolve(fs.mkdtempSync(path.join(os.tmpdir(), 'fix01-att-authz-')));
  mockDb = createMockDb();
  db = { query: mockDb.query };
  storage = new MockAttachmentStorage();
  globalThis.__fix01WpaMockQuery = mockDb.query;

  // 通用附件夹具
  seedAttachment({ id: '1001', bizType: 'patrol', bizId: 701, uploaderUserId: 20 });
  seedAttachment({ id: '1002', bizType: 'hazard', bizId: 801, uploaderUserId: 20 });
  seedAttachment({ id: '1003', bizType: 'hazard', bizId: 801, uploaderUserId: 99 });
  seedAttachment({ id: '1004', bizType: 'training_activity', bizId: 501, uploaderUserId: 20 });
  seedAttachment({ id: '1005', bizType: 'training_activity', bizId: 502, uploaderUserId: 888 });
  seedAttachment({ id: '1006', bizType: 'training_activity', bizId: 99999, uploaderUserId: 20 });
  seedAttachment({ id: '1007', bizType: 'patrol', bizId: 70999, uploaderUserId: 20 });
  seedAttachment({ id: '1008', bizType: 'hazard', bizId: 80999, uploaderUserId: 99 });
  seedAttachment({ id: '1009', bizType: 'patrol', bizId: 703, uploaderUserId: 20 });
  seedAttachment({ id: '1010', bizType: 'patrol', bizId: 704, uploaderUserId: 20 });
  seedAttachment({ id: '1011', bizType: 'patrol', bizId: 705, uploaderUserId: 20 });
  seedAttachment({ id: '1012', bizType: 'employee_induction', bizId: 5030, uploaderUserId: 99 });

  // JWT 版移动端附件 app（req.user 经 authMiddleware 白名单构造，绝不含 permissions）
  jwtMobileApp = express();
  jwtMobileApp.use(express.json());
  jwtMobileApp.use('/api', authMiddleware);
  jwtMobileApp.use((req, res, next) => {
    if (req.user) {
      const u = findUserRow(mockDb.state, req.user.id);
      req.actor = {
        userId: Number(req.user.id),
        employeeId: u && u.employee_id != null ? u.employee_id : null,
        username: req.user.username,
        role: req.user.role,
      };
    }
    next();
  });
  jwtMobileApp.use('/api/mobile/v1/attachments', createMobileAttachmentsRouter({ db, storage, env: 'test' }));

  // 显式 permissions 注入版 app（单测验证权限码精确边界，模拟自定义最小权限主体）
  headerMobileApp = express();
  headerMobileApp.use(express.json());
  headerMobileApp.use((req, res, next) => {
    const raw = req.headers['x-test-user'];
    if (raw) {
      const u = JSON.parse(Buffer.from(String(raw), 'base64').toString('utf8'));
      req.user = {
        id: u.id,
        username: u.username || `u${u.id}`,
        role: u.role,
        realName: u.username || 'u',
        jti: 'header-test-jti',
      };
      if (u.department !== undefined) req.user.department = u.department;
      if (Array.isArray(u.permissions)) req.user.permissions = u.permissions;
      req.actor = {
        userId: u.id,
        employeeId: u.employeeId != null ? u.employeeId : null,
        username: req.user.username,
        role: u.role,
      };
    }
    next();
  });
  headerMobileApp.use('/api/mobile/v1/attachments', createMobileAttachmentsRouter({ db, storage, env: 'test' }));

  // 静态文件磁盘夹具（全部位于 os.tmpdir() 隔离目录）
  writeStatic('hazards/hz_orphan.jpg', JPG);
  writeStatic('hazards/hz_owner_unbound.jpg', JPG);
  writeStatic('images/hz_named_but_viewer.jpg', JPG);
  writeStatic('hazards/hz_deleted_static.jpg', JPG);
  writeStatic('images/no_owner.jpg', JPG);
  writeStatic('images/no_ref.jpg', JPG);
  writeStatic('images/ref_missing_record.jpg', JPG);
  writeStatic('images/refs_42p01.jpg', JPG);
  writeStatic('images/deleted_ref_static.jpg', JPG);
  writeStatic('images/patrol_qs_legit.jpg', JPG);
  writeStatic('images/viewer_owned_bound.jpg', JPG);
  writeStatic('hazards/hz_legit_801.jpg', JPG);
  writeStatic('hazards/hz_for_42p01.jpg', JPG);
  writeStatic('images/e_test.bmp', BMP);
  writeStatic('insurance/secret.pdf', PDF);

  // 使部分文件名在业务记录 JSON 中可被引用检索命中
  mockDb.state.hazardRecords.push({ id: 806, town: '青山镇', is_deleted: false, images: ['viewer_owned_bound.jpg'] });

  staticApp = express();
  // 与 app.js 第 259-277 行保持完全一致的前置拦截（在通用 /uploads 之前）
  staticApp.use(
    '/uploads/insurance',
    authMiddleware,
    requireRole('admin', 'hse_manager'),
    (req, res, next) => {
      if (decodeURIComponent(req.path).includes('..')) {
        return res.status(400).json({ success: false, code: 400, message: '非法路径' });
      }
      next();
    },
    (req, res) => {
      res.status(410).json({
        success: false,
        code: 410,
        message: '静态直链已终止，请通过受保护接口获取保单文件',
      });
    }
  );
  staticApp.use('/uploads', createProtectedUploadsStatic({ baseDir: tmpDir, db }));
});

beforeEach(() => {
  resetMutableDbFlags(mockDb.state);
});

afterAll(() => {
  delete globalThis.__fix01WpaMockQuery;
  for (const k of localOwnershipKeys) removeLocalOwnership(tmpDir, k.subDir, k.filename);
  if (tmpDir && tmpDir.startsWith(path.resolve(os.tmpdir()))) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

describe('FIX01 WP-A 附件授权闭环（A4-1 ~ A4-10）', () => {
  test('A4-1 合法巡查审核权限+本乡镇归属读 patrol bound 附件允许（含同乡镇隐患审核正向对照）', async () => {
    expect(PATROL_REVIEW_PERMISSIONS).toEqual(['hse:mobile:patrol:review']);
    expect(getPermissionsForRole('township_manager')).toContain('hse:mobile:patrol:review');

    // QS_TOWN（township_manager，青山镇片区）非上传者，持 patrol:review 且与 patrol 701（青山镇）同乡镇
    const allow = await canViewBoundBusiness({
      db, user: U.QS_TOWN, employeeId: U.QS_TOWN.employee_id,
      row: { biz_type: 'patrol', biz_id: 701, uploader_user_id: 20 },
    });
    expect(allow).toBe(true);

    // 真实 JWT + authMiddleware HTTP 链路：200 + 预签名 URL
    const res = await request(jwtMobileApp)
      .get('/api/mobile/v1/attachments/1001/url')
      .set('Authorization', bearer(U.QS_TOWN));
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ attachmentId: '1001', mimeType: 'image/jpeg' });
    expect(res.body.data.url).toContain('Signature=');
    expect(res.body.data.expiresInSeconds).toBeLessThanOrEqual(600);

    // 正向对照：持 hse:mobile:hazard:review 的非全局乡镇审核者读同乡镇 hazard 允许，跨乡镇拒绝
    const hzQsReviewer = { ...U.HAZ_REVIEWER_QS, permissions: ['hse:mobile:hazard:review'] };
    expect(HAZARD_REVIEW_PERMISSIONS).toContain('hse:mobile:hazard:review');
    const okHz = await canViewBoundBusiness({
      db, user: hzQsReviewer, employeeId: hzQsReviewer.employee_id,
      row: { biz_type: 'hazard', biz_id: 801, uploader_user_id: 20 },
    });
    expect(okHz).toBe(true);

    const urlHz = await getAttachmentDownloadUrl({
      db, storage, user: hzQsReviewer, employeeId: hzQsReviewer.employee_id, attachmentId: '1002',
    });
    expect(urlHz.url).toContain('Signature=');

    const crossTownHzReviewer = {
      ...U.BD_TOWN, department: '保店镇', permissions: ['hse:mobile:hazard:review'],
    };
    // BD_TOWN users.department 为保店镇，即使覆盖内存 department，也必须以 DB users.department 为准
    expect(await canViewBoundBusiness({
      db, user: crossTownHzReviewer, employeeId: U.BD_TOWN.employee_id,
      row: { biz_type: 'hazard', biz_id: 801, uploader_user_id: 20 },
    })).toBe(false);

    expect(mockDb.state.unexpectedQueries).toEqual([]);
  });

  test('A4-2 只有巡查审核权限读取隐患附件拒绝（非上传者与上传者本人、真实角色权限与 JWT 声明注入防护）', async () => {
    // 1) 纯最小权限集合 permissions=['hse:mobile:patrol:review']（记录乡镇与自身乡镇一致也拒绝跨业务）
    const patrolOnly = { id: 10, role: 'township_manager', department: '青山镇片区', permissions: ['hse:mobile:patrol:review'] };
    expect(await canViewBoundBusiness({
      db, user: patrolOnly, employeeId: 5010,
      row: { biz_type: 'hazard', biz_id: 801, uploader_user_id: 99 },
    })).toBe(false);

    // 即使附件 uploader_user_id 就是其本人，只要仅有巡查审核权限、无隐患权限，bound 后依然拒绝
    expect(await canViewBoundBusiness({
      db, user: patrolOnly, employeeId: 5010,
      row: { biz_type: 'hazard', biz_id: 801, uploader_user_id: 10 },
    })).toBe(false);

    await expect(getAttachmentDownloadUrl({
      db, storage, user: { ...patrolOnly, id: 10 }, employeeId: 5010, attachmentId: '1003',
    })).rejects.toMatchObject({ httpStatus: 403, errorCode: ERRORS.ATTACHMENT_FORBIDDEN });
    await expect(getAttachmentDownloadUrl({
      db, storage, user: { ...patrolOnly, id: 20, permissions: ['hse:mobile:patrol:review'] }, attachmentId: '1002',
    })).rejects.toMatchObject({ httpStatus: 403 });

    // HTTP 链路（显式最小权限）：非上传者与本人上传均 403
    const httpNonOwner = await request(headerMobileApp)
      .get('/api/mobile/v1/attachments/1003/url')
      .set('x-test-user', headerAs(patrolOnly));
    expect(httpNonOwner.status).toBe(403);
    expect(httpNonOwner.text).not.toContain('Signature=');

    const httpSelfUploaded = await request(headerMobileApp)
      .get('/api/mobile/v1/attachments/1002/url')
      .set('x-test-user', headerAs({ ...patrolOnly, id: 20 }));
    expect(httpSelfUploaded.status).toBe(403);
    expect(httpSelfUploaded.text).not.toContain('Signature=');

    // 无权限时 fail-fast：不应去查 hazards 表
    expect(mockDb.state.queries.some((q) => q.sql.startsWith('SELECT * FROM public.hazards'))).toBe(false);

    // 2) 真实角色权限：township_manager 真实持有 patrol:review，但不持有任何 hazard review 权限 → HTTP 403
    expect(getPermissionsForRole('township_manager')).toContain('hse:mobile:patrol:review');
    expect(getPermissionsForRole('township_manager')).not.toContain('hse:mobile:hazard:review');
    expect(getPermissionsForRole('township_manager')).not.toContain('hse:hazard:review');
    const realRoleRes = await request(jwtMobileApp)
      .get('/api/mobile/v1/attachments/1003/url')
      .set('Authorization', bearer(U.QS_TOWN));
    expect(realRoleRes.status).toBe(403);
    expect(realRoleRes.text).not.toContain('Signature=');

    // 3) 安全验证：客户端在 JWT payload 中自报 permissions 声明不会进入 req.user（服务端白名单构造）
    const injectedJwt = await request(jwtMobileApp)
      .get('/api/mobile/v1/attachments/1003/url')
      .set('Authorization', bearer(U.QS_TOWN, { permissions: ['hse:mobile:hazard:review', 'hse:hazard:review', '*'] }));
    expect(injectedJwt.status).toBe(403);
    expect(mockDb.state.unexpectedQueries).toEqual([]);
  });

  test('A4-3 只有隐患审核权限读取巡查附件拒绝（含 uploader 本人与 admin 受限权限仍类型隔离）', async () => {
    const hazardPerms = ['hse:mobile:hazard:review', 'hse:hazard:review'];

    // 非上传者仅持隐患审核权限：读同乡镇 patrol 701 也拒绝
    const hzOnlyTown = { id: 10, role: 'township_manager', department: '青山镇片区', permissions: hazardPerms };
    expect(await canViewBoundBusiness({
      db, user: hzOnlyTown, employeeId: 5010,
      row: { biz_type: 'patrol', biz_id: 701, uploader_user_id: 99 },
    })).toBe(false);

    // uploader 本人仅持隐患审核权限：已 bound patrol 附件同样拒绝
    expect(await canViewBoundBusiness({
      db, user: hzOnlyTown, employeeId: 5010,
      row: { biz_type: 'patrol', biz_id: 701, uploader_user_id: 10 },
    })).toBe(false);

    await expect(getAttachmentDownloadUrl({
      db, storage, user: { ...hzOnlyTown, id: 20 }, employeeId: 5010, attachmentId: '1001',
    })).rejects.toMatchObject({ httpStatus: 403 });

    const httpNonOwner = await request(headerMobileApp)
      .get('/api/mobile/v1/attachments/1001/url')
      .set('x-test-user', headerAs({ ...hzOnlyTown, id: 99 }));
    expect(httpNonOwner.status).toBe(403);
    expect(httpNonOwner.text).not.toContain('Signature=');

    const httpUploader = await request(headerMobileApp)
      .get('/api/mobile/v1/attachments/1001/url')
      .set('x-test-user', headerAs({ ...hzOnlyTown, id: 20 }));
    expect(httpUploader.status).toBe(403);

    // 即使服务端 role 为全局 admin，只要明确限定 permissions 仅含隐患审核权限，跨业务巡查依然拒绝
    expect(await canViewBoundBusiness({
      db, user: { id: 1, role: 'admin', permissions: hazardPerms },
      row: { biz_type: 'patrol', biz_id: 701, uploader_user_id: 1 },
    })).toBe(false);
    const adminCross = await request(headerMobileApp)
      .get('/api/mobile/v1/attachments/1001/url')
      .set('x-test-user', headerAs({ id: 1, role: 'admin', permissions: hazardPerms }));
    expect(adminCross.status).toBe(403);

    // 正向对照：同一组隐患审核权限读同乡镇 hazard 允许，证明权限码本身有效、仅跨类型被拒绝
    expect(await canViewBoundBusiness({
      db, user: hzOnlyTown, employeeId: 5010,
      row: { biz_type: 'hazard', biz_id: 801, uploader_user_id: 99 },
    })).toBe(true);
    const adminOwnType = await request(headerMobileApp)
      .get('/api/mobile/v1/attachments/1002/url')
      .set('x-test-user', headerAs({ id: 1, role: 'admin', permissions: hazardPerms }));
    expect(adminOwnType.status).toBe(200);
    expect(mockDb.state.unexpectedQueries).toEqual([]);
  });

  test('A4-4 绑定业务记录不存在拒绝（含 uploader/admin、42P01 undefined_table 与无 code 连接异常 fail-closed）', async () => {
    // 1) training_activity 记录不存在（biz_id=99999）：非参与者、上传者本人、admin 全部 403
    for (const u of [U.QS_TOWN, U.PROD_QS, U.ADMIN]) {
      const res = await request(jwtMobileApp)
        .get('/api/mobile/v1/attachments/1006/url')
        .set('Authorization', bearer(u));
      expect(res.status).toBe(403);
      expect(res.body.errorCode).toBe(ERRORS.ATTACHMENT_FORBIDDEN);
      expect(res.text).not.toContain('Signature=');
    }

    // 2) patrol / hazard 记录不存在（非全局审核者严格查库核对记录存在）
    const patMiss = await request(jwtMobileApp)
      .get('/api/mobile/v1/attachments/1007/url')
      .set('Authorization', bearer(U.QS_TOWN));
    expect(patMiss.status).toBe(403);

    const hzMiss = await request(headerMobileApp)
      .get('/api/mobile/v1/attachments/1008/url')
      .set('x-test-user', headerAs({ id: 10, role: 'township_manager', permissions: ['hse:mobile:hazard:review'] }));
    expect(hzMiss.status).toBe(403);

    // 3) 42P01（undefined_table）异常：全部 fail-closed 403，绝不向上抛 500 或放行
    mockDb.state.missingTables.add('public.grid_inspection_records');
    mockDb.state.missingTables.add('public.hazards');
    expect(await canViewBoundBusiness({
      db, user: U.QS_TOWN, employeeId: 5010, row: { biz_type: 'patrol', biz_id: 701, uploader_user_id: 20 },
    })).toBe(false);
    expect(await canViewBoundBusiness({
      db, user: { id: 10, role: 'township_manager', permissions: ['hse:mobile:hazard:review'] },
      row: { biz_type: 'hazard', biz_id: 801, uploader_user_id: 20 },
    })).toBe(false);

    const pg42p01Http = await request(jwtMobileApp)
      .get('/api/mobile/v1/attachments/1001/url')
      .set('Authorization', bearer(U.QS_TOWN));
    expect(pg42p01Http.status).toBe(403);
    expect(pg42p01Http.text).not.toContain('Signature=');
    resetMutableDbFlags(mockDb.state);

    // 4) 无 code 普通异常（如 pg 的 'Connection terminated unexpectedly'）：不得误判 fail-open
    mockDb.state.failPatrolTable = 'plain';
    expect(await canViewBoundBusiness({
      db, user: U.QS_TOWN, employeeId: 5010, row: { biz_type: 'patrol', biz_id: 701, uploader_user_id: 20 },
    })).toBe(false);
    const plainConnHttp = await request(jwtMobileApp)
      .get('/api/mobile/v1/attachments/1001/url')
      .set('Authorization', bearer(U.QS_TOWN));
    expect(plainConnHttp.status).toBe(403);
    resetMutableDbFlags(mockDb.state);

    // 5) training_activity 查询抛 42P01 或无 code 异常：提交人本人与 admin 也 fail-closed 403
    for (const mode of ['42P01', 'plain']) {
      mockDb.state.failTraining = mode;
      for (const u of [U.PROD_QS, U.ADMIN]) {
        const res = await request(jwtMobileApp)
          .get('/api/mobile/v1/attachments/1004/url')
          .set('Authorization', bearer(u));
        expect(res.status).toBe(403);
        expect(res.text).not.toContain('Signature=');
      }
      resetMutableDbFlags(mockDb.state);
    }
    expect(mockDb.state.unexpectedQueries).toEqual([]);
  });

  test('A4-5 有正确模块权限但不属于授权乡镇或记录范围拒绝（含归属字段缺失、软删与 department 查询异常）', async () => {
    // 1) 跨乡镇 patrol：BD_TOWN（users.department='保店镇'，有 patrol:review）读青山镇 701 → 403（真实 JWT）
    const crossPat = await request(jwtMobileApp)
      .get('/api/mobile/v1/attachments/1001/url')
      .set('Authorization', bearer(U.BD_TOWN));
    expect(crossPat.status).toBe(403);
    expect(crossPat.text).not.toContain('Signature=');

    // 2) 跨乡镇 hazard：BD_TOWN + hazard:review 权限读青山镇 hazard 801 → 拒绝
    expect(await canViewBoundBusiness({
      db, user: { ...U.BD_TOWN, permissions: ['hse:mobile:hazard:review'] }, employeeId: 5011,
      row: { biz_type: 'hazard', biz_id: 801, uploader_user_id: 20 },
    })).toBe(false);
    expect(await canViewBoundBusiness({
      db, user: { ...U.BD_TOWN, permissions: ['hse:hazard:review'] }, employeeId: 5011,
      row: { biz_type: 'hazard', biz_id: 801, uploader_user_id: 20 },
    })).toBe(false);

    // 3) training_activity 乡镇边界：非参与者持 activity:view 的同乡镇允许、跨乡镇 403；town 缺失时回退 submitter_dept
    const qsSameTownAct = await request(jwtMobileApp)
      .get('/api/mobile/v1/attachments/1005/url')
      .set('Authorization', bearer(U.QS_TOWN));
    expect(qsSameTownAct.status).toBe(200);
    expect(qsSameTownAct.body.data.url).toContain('Signature=');

    // production 持 hse:mobile:activity:view 且 department='青山镇二班'（townOfDept → 青山镇）也可读同乡镇
    const prodSameTownAct = await request(jwtMobileApp)
      .get('/api/mobile/v1/attachments/1005/url')
      .set('Authorization', bearer(U.PROD_QS));
    expect(prodSameTownAct.status).toBe(200);

    const bdCrossTownAct = await request(jwtMobileApp)
      .get('/api/mobile/v1/attachments/1005/url')
      .set('Authorization', bearer(U.BD_TOWN));
    expect(bdCrossTownAct.status).toBe(403);

    // 无 activity:view / review 权限的非参与者（viewer）拒绝，且无需触发补充乡镇查询
    mockDb.state.queries.length = 0;
    const viewerNoPerm = await request(jwtMobileApp)
      .get('/api/mobile/v1/attachments/1005/url')
      .set('Authorization', bearer(U.VIEWER_QS));
    expect(viewerNoPerm.status).toBe(403);
    const bizFollowupSql = mockDb.state.queries.map((q) => q.sql).filter((s) => !s.includes('token_blacklist') && !s.includes('biz_attachments') && !s.startsWith('SELECT id, username'));
    expect(bizFollowupSql).toEqual([
      'SELECT submitter_user_id, submitter_employee_id, subject_employee_id FROM public.training_activity_records WHERE id = $1',
    ]);

    // submitter_dept 回退：记录 503 town=null, submitter_dept='保店镇片区' → 保店镇；QS_TOWN（青山镇）拒绝
    seedAttachment({ id: '1013', bizType: 'training_activity', bizId: 503, uploaderUserId: 887 });
    const act503Cross = await request(jwtMobileApp)
      .get('/api/mobile/v1/attachments/1013/url')
      .set('Authorization', bearer(U.QS_TOWN));
    expect(act503Cross.status).toBe(403);
    const act503Same = await request(jwtMobileApp)
      .get('/api/mobile/v1/attachments/1013/url')
      .set('Authorization', bearer(U.BD_TOWN));
    expect(act503Same.status).toBe(200);

    // 4) patrol 记录缺失可判定归属范围字段（town/area_team/department 均为空）→ 非全局审核者拒绝
    for (const id of ['1009', '1010']) {
      const res = await request(jwtMobileApp)
        .get(`/api/mobile/v1/attachments/${id}/url`)
        .set('Authorization', bearer(U.QS_TOWN));
      expect(res.status).toBe(403);
    }

    // 5) 用户 department 为空且无班/片区归属 → 无法匹配乡镇 → 拒绝
    const noDeptRes = await request(jwtMobileApp)
      .get('/api/mobile/v1/attachments/1001/url')
      .set('Authorization', bearer(U.NO_DEPT));
    expect(noDeptRes.status).toBe(403);

    // 6) 业务记录软删除（is_deleted=true）→ 非全局审核者拒绝
    const deletedPat = await request(jwtMobileApp)
      .get('/api/mobile/v1/attachments/1011/url')
      .set('Authorization', bearer(U.QS_TOWN));
    expect(deletedPat.status).toBe(403);

    // 7) users.department 查询异常（42P01 与无 code 连接错误）→ fail-closed 403（含培训同乡镇查看路径）
    for (const mode of ['42P01', 'plain']) {
      mockDb.state.failUserDept = mode;
      const rPat = await request(jwtMobileApp)
        .get('/api/mobile/v1/attachments/1001/url')
        .set('Authorization', bearer(U.QS_TOWN));
      expect(rPat.status).toBe(403);

      const rAct = await request(jwtMobileApp)
        .get('/api/mobile/v1/attachments/1005/url')
        .set('Authorization', bearer(U.QS_TOWN));
      expect(rAct.status).toBe(403);
      resetMutableDbFlags(mockDb.state);
    }
    expect(mockDb.state.unexpectedQueries).toEqual([]);
  });

  test('A4-6 未识别业务类型一律拒绝（含 __proto__/constructor/大小写/空值，uploader 与 admin 均 403）', async () => {
    const badTypes = ['other', 'patrol_hazard', '__proto__', 'constructor', 'toString', 'PATROL', null, ''];
    for (let i = 0; i < badTypes.length; i++) {
      const bt = badTypes[i];
      const id = String(1100 + i);
      seedAttachment({ id, bizType: bt, bizId: 701, uploaderUserId: 20 });

      expect(await canViewBoundBusiness({
        db, user: U.PROD_QS, employeeId: 5020, row: { biz_type: bt, biz_id: 701, uploader_user_id: 20 },
      })).toBe(false);
      expect(await canViewBoundBusiness({
        db, user: U.ADMIN, employeeId: 9001, row: { biz_type: bt, biz_id: 701, uploader_user_id: 1 },
      })).toBe(false);

      const resOwner = await request(jwtMobileApp)
        .get(`/api/mobile/v1/attachments/${id}/url`)
        .set('Authorization', bearer(U.PROD_QS));
      expect(resOwner.status).toBe(403);
      expect(resOwner.text).not.toContain('Signature=');

      const resAdmin = await request(jwtMobileApp)
        .get(`/api/mobile/v1/attachments/${id}/url`)
        .set('Authorization', bearer(U.ADMIN));
      expect(resAdmin.status).toBe(403);
      expect(resAdmin.text).not.toContain('Signature=');
    }

    // biz_type 字段缺失（undefined）同样 default 拒绝
    expect(await canViewBoundBusiness({
      db, user: U.ADMIN, row: { biz_id: 701, uploader_user_id: 1 },
    })).toBe(false);
    expect(mockDb.state.unexpectedQueries).toEqual([]);
  });

  test('A4-7 staging 本人可预览且不构成跨业务旁路（他人 403、不可绑定、bound 后按业务权限判定）', async () => {
    seedAttachment({ id: '2001', status: 'staging', bizType: null, bizId: null, uploaderUserId: 20 });

    // 上传者本人 staging 可预览（200 + 预签名 URL）
    const own = await request(jwtMobileApp)
      .get('/api/mobile/v1/attachments/2001/url')
      .set('Authorization', bearer(U.PROD_QS));
    expect(own.status).toBe(200);
    expect(own.body.data.url).toContain('Signature=');

    // 任何非上传者（包括审核者 hse_manager、乡镇审核员、admin、其他普通用户）staging 一律 403
    for (const u of [U.QS_TOWN, U.HSE, U.ADMIN, U.SYSADMIN, U.VIEWER_QS]) {
      const r = await request(jwtMobileApp)
        .get('/api/mobile/v1/attachments/2001/url')
        .set('Authorization', bearer(u));
      expect(r.status).toBe(403);
      expect(r.text).not.toContain('Signature=');
    }

    // 他人不能绑定该 staging 附件（service 层强校验）
    await expect(bindAttachments(db, {
      attachmentIds: ['2001'], bizType: 'hazard', bizId: 801, userId: U.QS_TOWN.id,
    })).rejects.toMatchObject({ httpStatus: 403 });
    expect(mockDb.state.attachments.find((r) => r.id === '2001').status).toBe('staging');

    // 上传者本人绑定到 hazard 801 后：访问规则切换到 bound 业务规则
    const bound = await bindAttachments(db, {
      attachmentIds: ['2001'], bizType: 'hazard', bizId: 801, userId: U.PROD_QS.id,
    });
    expect(bound.boundCount).toBe(1);
    expect(mockDb.state.attachments.find((r) => r.id === '2001').status).toBe('bound');

    // 上传者本人持 hazard 域权限（production 持 hse:mobile:hazard:view）→ 仍可读
    const ownAfterBound = await request(jwtMobileApp)
      .get('/api/mobile/v1/attachments/2001/url')
      .set('Authorization', bearer(U.PROD_QS));
    expect(ownAfterBound.status).toBe(200);

    // 上传者本人若只有巡查权限（无隐患权限），bound 到隐患后不再凭 uploader 身份无条件放行 → 403
    const crossBizUploader = await request(headerMobileApp)
      .get('/api/mobile/v1/attachments/2001/url')
      .set('x-test-user', headerAs({ id: 20, role: 'production', permissions: ['hse:mobile:patrol:review'] }));
    expect(crossBizUploader.status).toBe(403);

    // 他人非上传者（viewer 无隐患权限）→ 403
    const otherAfterBound = await request(jwtMobileApp)
      .get('/api/mobile/v1/attachments/2001/url')
      .set('Authorization', bearer(U.VIEWER_QS));
    expect(otherAfterBound.status).toBe(403);

    // 已删除 / orphan / 不存在元数据一律 404（语义不变）
    const delRow = seedAttachment({ id: '2002', status: 'deleted', bizType: 'patrol', bizId: 701, uploaderUserId: 20 });
    expect(delRow.status).toBe('deleted');
    expect((await request(jwtMobileApp).get('/api/mobile/v1/attachments/2002/url').set('Authorization', bearer(U.PROD_QS))).status).toBe(404);
    expect((await request(jwtMobileApp).get('/api/mobile/v1/attachments/299999/url').set('Authorization', bearer(U.PROD_QS))).status).toBe(404);
    expect(mockDb.state.unexpectedQueries).toEqual([]);
  });

  test('A4-8 普通有效 JWT 用户直接访问隐患静态图片不得放行（孤儿/有归属未绑业务/viewer 有归属有引用仍 403）', async () => {
    // 1) 孤儿文件（无归属无业务引用）：viewer / production 有效 JWT 直接访问 hazards/ 静态图片 → 403，匿名 → 401
    for (const u of [U.VIEWER_QS, U.PROD_QS, U.QS_TOWN]) {
      const r = await request(staticApp)
        .get('/uploads/hazards/hz_orphan.jpg')
        .set('Authorization', bearer(u));
      expect(r.status).toBe(403);
      expect(r.headers['content-type']).toContain('application/json');
      expect(r.headers['content-disposition']).toBeUndefined();
      expect(bodyEquals(r, JPG)).toBe(false);
    }
    const anon = await request(staticApp).get('/uploads/hazards/hz_orphan.jpg');
    expect(anon.status).toBe(401);
    expect(anon.headers['content-type']).toContain('application/json');

    // 2) 用户是上传归属人（recordLocalOwnership 命中）且有隐患 view 权限，但文件未绑定任何业务记录 → 仍 403
    ownFile('hazards/hz_owner_unbound.jpg', U.PROD_QS);
    const ownedUnbound = await request(staticApp)
      .get('/uploads/hazards/hz_owner_unbound.jpg')
      .set('Authorization', bearer(U.PROD_QS));
    expect(ownedUnbound.status).toBe(403);
    expect(ownedUnbound.headers['content-type']).toContain('application/json');
    expect(bodyEquals(ownedUnbound, JPG)).toBe(false);

    // 3) viewer 是上传归属人且文件被同乡镇 hazard 业务记录引用，但 viewer 只有 PC hse:hazard:view（无移动端权限）→ 403
    expect(getPermissionsForRole('viewer')).toContain('hse:hazard:view');
    ownFile('images/viewer_owned_bound.jpg', U.VIEWER_QS);
    const viewerOwnedBound = await request(staticApp)
      .get('/uploads/images/viewer_owned_bound.jpg')
      .set('Authorization', bearer(U.VIEWER_QS));
    expect(viewerOwnedBound.status).toBe(403);
    expect(bodyEquals(viewerOwnedBound, JPG)).toBe(false);

    // 4) 业务记录已软删（is_deleted=true）→ 静态引用检索直接剔除，上传归属人读也 403
    ownFile('hazards/hz_deleted_static.jpg', U.PROD_QS);
    const deletedRef = await request(staticApp)
      .get('/uploads/hazards/hz_deleted_static.jpg')
      .set('Authorization', bearer(U.PROD_QS));
    expect(deletedRef.status).toBe(403);

    // 5) JWT payload 自报 permissions/role 声明不能影响 verifyBearerJwt（角色与权限均按库中记录与白名单字段）
    const forgedClaim = await request(staticApp)
      .get('/uploads/hazards/hz_orphan.jpg')
      .set('Authorization', bearer(U.VIEWER_QS, { role: 'admin', permissions: ['*'] }));
    // verifyBearerJwt 从 users 表取 role=viewer，不会被 payload.role='admin' 提权
    expect(forgedClaim.status).toBe(403);
  });

  test('A4-9 静态图片未绑定业务记录/查不到归属/业务记录不存在或 42P01 表不存在默认 403', async () => {
    // 请求者 PROD_QS（production，有 patrol/hazard 域 view 权限）作为合法上传归属人时，下列任一条件缺失仍 403
    // a) 业务记录引用了文件名（patrol 701 images 含 patrol_ref_only.jpg 的同类：no_owner.jpg 不在引用中？）
    // 这里单独构造：patrol 701 引用 'no_owner.jpg'，唯独缺归属 → 403；管理员可读 200 证明文件确实存在
    mockDb.state.patrolRecords[0].images.push('no_owner.jpg');
    const noOwner = await request(staticApp)
      .get('/uploads/images/no_owner.jpg')
      .set('Authorization', bearer(U.PROD_QS));
    expect(noOwner.status).toBe(403);
    expect(bodyEquals(noOwner, JPG)).toBe(false);
    const adminOnNoOwner = await request(staticApp)
      .get('/uploads/images/no_owner.jpg')
      .set('Authorization', bearer(U.ADMIN));
    expect(adminOnNoOwner.status).toBe(200);

    // b) 有归属但任何业务记录都未引用该文件名 → 403（未绑定业务记录默认拒绝）
    ownFile('images/no_ref.jpg', U.PROD_QS);
    const noRef = await request(staticApp)
      .get('/uploads/images/no_ref.jpg')
      .set('Authorization', bearer(U.PROD_QS));
    expect(noRef.status).toBe(403);
    expect(bodyEquals(noRef, JPG)).toBe(false);

    // c) 引用检索命中 biz_id=77777，但按 id 查具体业务记录不存在（rows=[]）→ 非上传者乡镇审核者 403
    mockDb.state.refsOverride = { patrol: [{ id: 77777, town: '青山镇' }] };
    ownFile('images/ref_missing_record.jpg', U.PROD_QS);
    const refMissing = await request(staticApp)
      .get('/uploads/images/ref_missing_record.jpg')
      .set('Authorization', bearer(U.QS_TOWN));
    expect(refMissing.status).toBe(403);
    expect(bodyEquals(refMissing, JPG)).toBe(false);
    resetMutableDbFlags(mockDb.state);

    // d) 业务引用查询表不存在 42P01（images/ 目录同时查 patrol 与 hazard 表）→ 默认 403（即使归属人是本人）
    ownFile('images/refs_42p01.jpg', U.PROD_QS);
    mockDb.state.refsOverride = null;
    // refs_42p01.jpg 本身未被其他表引用，且模拟两表 position 查询均抛 42P01
    mockDb.state.failRefs = '42P01';
    const refs42p01 = await request(staticApp)
      .get('/uploads/images/refs_42p01.jpg')
      .set('Authorization', bearer(U.PROD_QS));
    expect(refs42p01.status).toBe(403);
    expect(bodyEquals(refs42p01, JPG)).toBe(false);

    // 无 code 连接异常同样 fail-closed 403
    mockDb.state.failRefs = 'plain';
    const refsPlain = await request(staticApp)
      .get('/uploads/images/refs_42p01.jpg')
      .set('Authorization', bearer(U.PROD_QS));
    expect(refsPlain.status).toBe(403);
    resetMutableDbFlags(mockDb.state);

    // e) hazards/ 目录单表 hazards 抛 42P01（即使该文件在内存 hazardRecords 中被引用）→ 普通 JWT 归属人仍 403
    // 将 hz_for_42p01.jpg 加入一条临时未删除 hazard 记录的 images，再令 hazards 表查询抛 42P01
    mockDb.state.hazardRecords.push({ id: 899, town: '青山镇', is_deleted: false, images: ['hz_for_42p01.jpg'] });
    ownFile('hazards/hz_for_42p01.jpg', U.PROD_QS);
    mockDb.state.missingTables.add('public.hazards');
    const hz42p01 = await request(staticApp)
      .get('/uploads/hazards/hz_for_42p01.jpg')
      .set('Authorization', bearer(U.PROD_QS));
    expect(hz42p01.status).toBe(403);
    expect(bodyEquals(hz42p01, JPG)).toBe(false);
    resetMutableDbFlags(mockDb.state);

    // f) 非上传者普通用户（跨乡镇 viewer）即使文件已绑定他乡镇业务记录也一律 403
    ownFile('images/patrol_qs_legit.jpg', U.PROD_QS);
    const crossViewer = await request(staticApp)
      .get('/uploads/images/patrol_qs_legit.jpg')
      .set('Authorization', bearer(U.BD_VIEWER));
    expect(crossViewer.status).toBe(403);
    expect(mockDb.state.unexpectedQueries).toEqual([]);
  });

  test('A4-10 合法归属与权限、同乡镇非上传审核者、st 能力令牌保留，/uploads/insurance 前置 401/403/410 不回归', async () => {
    // 1) 上传者本人 + 对应隐患业务权限 + 真实存在且未删除的 hazard 业务记录引用 → 200 inline
    ownFile('hazards/hz_legit_801.jpg', U.PROD_QS);
    const legitHz = await request(staticApp)
      .get('/uploads/hazards/hz_legit_801.jpg')
      .set('Authorization', bearer(U.PROD_QS));
    expect(legitHz.status).toBe(200);
    expect(legitHz.headers['content-type']).toBe('image/jpeg');
    expect(legitHz.headers['content-disposition']).toContain('inline');
    expect(legitHz.headers['x-content-type-options']).toBe('nosniff');
    expect(bodyEquals(legitHz, JPG)).toBe(true);

    // 2) 非上传审核者（真实 JWT、DB role=township_manager 持 hse:mobile:patrol:review）：
    //    同乡镇 QS_TOWN 读归属为 PROD_QS 且被青山镇 patrol 701 引用的 images 图片 → 200；跨乡镇 BD_TOWN → 403
    ownFile('images/patrol_qs_legit.jpg', U.PROD_QS);
    const reviewerSameTown = await request(staticApp)
      .get('/uploads/images/patrol_qs_legit.jpg')
      .set('Authorization', bearer(U.QS_TOWN));
    expect(reviewerSameTown.status).toBe(200);
    expect(bodyEquals(reviewerSameTown, JPG)).toBe(true);

    const reviewerCrossTown = await request(staticApp)
      .get('/uploads/images/patrol_qs_legit.jpg')
      .set('Authorization', bearer(U.BD_TOWN));
    expect(reviewerCrossTown.status).toBe(403);
    expect(bodyEquals(reviewerCrossTown, JPG)).toBe(false);

    // 3) 管理员路径保留：安全图片可读，bmp 仍强制 attachment + nosniff；非图片目录规则不受 WP-A 改动影响
    const adminBmp = await request(staticApp)
      .get('/uploads/images/e_test.bmp')
      .set('Authorization', bearer(U.ADMIN));
    expect(adminBmp.status).toBe(200);
    expect(adminBmp.headers['content-type']).toBe('image/bmp');
    expect(adminBmp.headers['content-disposition']).toContain('attachment');
    expect(bodyEquals(adminBmp, BMP)).toBe(true);

    // 4) st 签名路径令牌路径保留（适配 <img>）：有效 st 200；篡改路径 / 伪造签名 / 过期一律 401
    const st = signUploadPathToken({ path: 'images/patrol_qs_legit.jpg', expiresInSeconds: 120 });
    const viaSt = await request(staticApp).get(`/uploads/images/patrol_qs_legit.jpg?st=${encodeURIComponent(st)}`);
    expect(viaSt.status).toBe(200);
    expect(viaSt.headers['content-disposition']).toContain('inline');
    expect(bodyEquals(viaSt, JPG)).toBe(true);

    const wrongPathSt = await request(staticApp).get(`/uploads/images/no_owner.jpg?st=${encodeURIComponent(st)}`);
    expect(wrongPathSt.status).toBe(401);
    const forgedSt = await request(staticApp).get('/uploads/images/patrol_qs_legit.jpg?st=forged.token');
    expect(forgedSt.status).toBe(401);

    const nowSec = Math.floor(Date.now() / 1000);
    const expBody = Buffer.from(JSON.stringify({ p: 'images/patrol_qs_legit.jpg', iat: nowSec - 400, exp: nowSec - 100 })).toString('base64url');
    const expSig = crypto.createHmac('sha256', process.env.JWT_SECRET).update(expBody).digest('base64url');
    const expiredSt = await request(staticApp).get(`/uploads/images/patrol_qs_legit.jpg?st=${expBody}.${expSig}`);
    expect(expiredSt.status).toBe(401);

    // 5) /uploads/insurance 前置拦截不回归（磁盘上存在真实 secret.pdf，绝不 fall through 到静态服务）
    const insAnon = await request(staticApp).get('/uploads/insurance/secret.pdf');
    expect(insAnon.status).toBe(401);
    expect(bodyEquals(insAnon, PDF)).toBe(false);

    const insAdmin = await request(staticApp).get('/uploads/insurance/secret.pdf').set('Authorization', bearer(U.ADMIN));
    expect(insAdmin.status).toBe(410);
    expect(insAdmin.body.code).toBe(410);

    const insHse = await request(staticApp).get('/uploads/insurance/secret.pdf').set('Authorization', bearer(U.HSE));
    expect(insHse.status).toBe(410);

    for (const u of [U.PROD_QS, U.VIEWER_QS, U.QS_TOWN]) {
      const r = await request(staticApp).get('/uploads/insurance/secret.pdf').set('Authorization', bearer(u));
      expect(r.status).toBe(403);
      expect(bodyEquals(r, PDF)).toBe(false);
    }

    // st 对 insurance 也无效（前置 authMiddleware 只认 Bearer JWT）
    const insSt = signUploadPathToken('insurance/secret.pdf');
    const insViaSt = await request(staticApp).get(`/uploads/insurance/secret.pdf?st=${encodeURIComponent(insSt)}`);
    expect(insViaSt.status).toBe(401);
    expect(mockDb.state.unexpectedQueries).toEqual([]);
  });

  test('补充：employee_induction 与 training_activity 参与者/全局角色边界、townOfDept 口径自检', async () => {
    // employee_induction：本人 employeeId 可看；其他普通员工不可看；持 activity:review 的管理角色可看
    expect((await request(jwtMobileApp).get('/api/mobile/v1/attachments/1012/url').set('Authorization', bearer(U.VIEWER_QS))).status).toBe(200);
    expect((await request(jwtMobileApp).get('/api/mobile/v1/attachments/1012/url').set('Authorization', bearer(U.PROD_QS))).status).toBe(403);
    expect((await request(jwtMobileApp).get('/api/mobile/v1/attachments/1012/url').set('Authorization', bearer(U.HSE))).status).toBe(200);

    // training_activity：提交人、受训对象本人（即使异乡镇 viewer）、全局角色（记录存在前提）允许
    expect((await request(jwtMobileApp).get('/api/mobile/v1/attachments/1004/url').set('Authorization', bearer(U.PROD_QS))).status).toBe(200);
    expect((await request(jwtMobileApp).get('/api/mobile/v1/attachments/1004/url').set('Authorization', bearer(U.SUBJECT_VIEWER))).status).toBe(200);
    expect((await request(jwtMobileApp).get('/api/mobile/v1/attachments/1004/url').set('Authorization', bearer(U.SYSADMIN))).status).toBe(200);

    // 持 activity:review 的非全局角色也必须受乡镇范围约束（不能跨乡镇审核查看非参与者记录）
    expect(ACTIVITY_REVIEW_PERMISSIONS).toEqual(['hse:mobile:activity:review']);
    expect(await canViewBoundBusiness({
      db, user: { ...U.BD_TOWN, permissions: ['hse:mobile:activity:review'] },
      row: { biz_type: 'training_activity', biz_id: 502 },
    })).toBe(false);

    // visibilityChecker 显式注入优先级保持兼容（上层显式可信可见性钩子）
    expect(await canViewBoundBusiness({
      db, user: U.VIEWER_QS, row: { biz_type: 'patrol', biz_id: 701 }, visibilityChecker: async () => true,
    })).toBe(true);
    expect(await canViewBoundBusiness({
      db, user: U.ADMIN, row: { biz_type: 'patrol', biz_id: 701 }, visibilityChecker: async () => false,
    })).toBe(false);

    // townOfDept 与 activityService 同口径
    expect(townOfDept('青山镇片区')).toBe('青山镇');
    expect(townOfDept('青山镇二班')).toBe('青山镇');
    expect(townOfDept('保店镇12班')).toBe('保店镇');
    expect(townOfDept('保店镇')).toBe('保店镇');
    expect(townOfDept(null)).toBe('');
    expect(mockDb.state.unexpectedQueries).toEqual([]);
  });
});
