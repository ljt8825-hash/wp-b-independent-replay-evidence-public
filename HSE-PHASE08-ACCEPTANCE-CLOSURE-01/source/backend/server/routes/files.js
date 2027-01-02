'use strict';

const express = require('express');
const multer = require('multer');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const { success, error } = require('../middleware/response');
const { authMiddleware } = require('../middleware/auth');
const { findBusinessRefsForUpload } = require('../middleware/uploadStaticAuth');
const {
  UPLOAD_CONFIG,
  IMAGE_MAX_SIZE,
  DOCUMENT_MAX_SIZE,
  createFileFilter,
  validateUploadedBuffer,
  fixFilenameEncoding,
  recordLocalOwnership,
  removeLocalOwnership,
  lookupFileOwnership,
  writeFileAuditLog,
  isOwnershipMatch,
} = require('../middleware/upload');
const {
  DEFAULT_UPLOAD_LIMITS,
  HARD_MAX_CLIENT_COUNT,
  resolveUploadLimits,
  sendUploadError,
  createUploadConcurrencyLimiter,
} = require('../middleware/uploadConcurrency');
const {
  createBoundedMemoryStorage,
  cleanupUploadContext,
  getUploadResourceStats,
} = require('../middleware/uploadBoundedStorage');

const ADMIN_ROLES = new Set(['admin', 'system_admin', 'hse_manager']);
// 兼容存量测试对 ../middleware/upload 的部分 jest.mock（未导出 UPLOAD_CONFIG/IMAGE_MAX_SIZE 等常量时仍可加载本路由）
const FALLBACK_BASE_DIR = path.resolve(__dirname, '..', 'uploads');
const IMAGE_LIMIT_BYTES = IMAGE_MAX_SIZE || 5 * 1024 * 1024;
const DOC_LIMIT_BYTES = DOCUMENT_MAX_SIZE || 20 * 1024 * 1024;

// busboy 在累计字节“恰好等于” limits.fileSize 时也会触发 limit 事件并截断；
// 给 busboy 流式截断阈值 +1 字节余量，使恰好等于 maxSize 的文件可完整读完，
// 而 maxSize+1 字节即被流式截断；业务层仍严格按 size <= maxSize 二次硬校验，绝不放宽实际上限。
const FILE_TRUNCATION_SLACK_BYTES = 1;

// 严格文件名白名单：仅服务端生成的安全文件名（无 / \ .. 空格 特殊字符）
const SAFE_FILENAME_RE = /^[A-Za-z0-9_-]+\.(jpg|jpeg|png|gif|webp|bmp|pdf|doc|docx|xls|xlsx|xlsm|csv)$/i;

// type → 固定服务端子目录映射（字典对象冻结 + hasOwnProperty 校验，防 __proto__ 污染与目录穿越）
const SUBDIR_TYPE_MAP = Object.freeze({
  images: 'images',
  image: 'images',
  hazards: 'hazards',
  hazard: 'hazards',
  documents: 'documents',
  document: 'documents',
  excel: 'excel',
  default: 'default',
});

const MULTI_TYPE_MAP = Object.freeze({
  image: { subDir: 'images', type: 'image', maxSize: IMAGE_LIMIT_BYTES },
  hazard: { subDir: 'hazards', type: 'image', maxSize: IMAGE_LIMIT_BYTES },
  document: { subDir: 'documents', type: 'document', maxSize: DOC_LIMIT_BYTES },
  excel: { subDir: 'excel', type: 'excel', maxSize: DOC_LIMIT_BYTES },
});

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isAdminRole(role) {
  return typeof role === 'string' && ADMIN_ROLES.has(role);
}

function isStrictSafeFilename(filename) {
  if (typeof filename !== 'string' || !filename || filename.length > 200) return false;
  if (filename.includes('..') || /[\/\\%\0]/.test(filename)) return false;
  return SAFE_FILENAME_RE.test(filename);
}

function isPathInside(baseDir, candidate) {
  const rel = path.relative(baseDir, candidate);
  return Boolean(rel) && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

function buildRelativeUploadUrl(subDir, filename) {
  return `/uploads/${subDir}/${filename}`;
}

function mapMulterError(err, { singleMaxSize, maxFiles } = {}) {
  const code = err && (err.code || err.errorCode);
  if (code === 'BATCH_SIZE_EXCEEDED') {
    return { status: 413, code: 'BATCH_SIZE_EXCEEDED', message: '上传文件总大小超过批次限制' };
  }
  if (code === 'LIMIT_FILE_SIZE') {
    if (singleMaxSize) {
      return {
        status: 413,
        code: 'LIMIT_FILE_SIZE',
        message: `文件大小超过限制（最大 ${Math.round(singleMaxSize / 1024 / 1024)}MB）`,
      };
    }
    return { status: 413, code: 'LIMIT_FILE_SIZE', message: '单个文件大小超过 20MB 限制' };
  }
  if (code === 'LIMIT_FILE_COUNT') {
    return { status: 413, code: 'LIMIT_FILE_COUNT', message: `文件数量超过上限（最多 ${maxFiles || 9} 个）` };
  }
  if (code === 'UPLOAD_STREAM_CLOSED' || (err && err.name === 'MulterError' && code === 'LIMIT_UNEXPECTED_FILE')) {
    return { status: 400, code: 'LIMIT_UNEXPECTED_FILE', message: '上传文件字段不符合要求' };
  }
  if (code === 'INVALID_MULTIPART' || code === 'UPLOAD_STREAM_ERROR') {
    return { status: 400, code: 'INVALID_MULTIPART', message: '上传表单数据格式无效' };
  }
  // fileFilter 拒绝（扩展名/MIME 非白名单）、非 multipart 结构错误等统一返回 400，不回显 err.message 原文
  return { status: 400, code: 'FILE_TYPE_OR_FORM_INVALID', message: '文件类型或上传表单格式不符合要求' };
}

function createFilesRouter(options = {}) {
  const router = express.Router();
  const baseDir = path.resolve(options.baseDir || (UPLOAD_CONFIG && UPLOAD_CONFIG.baseDir) || FALLBACK_BASE_DIR);
  const limits = resolveUploadLimits(options.uploadLimits);
  const concurrencyGate = createUploadConcurrencyLimiter(limits);
  const boundedStorage = createBoundedMemoryStorage({ batchMaxBytes: limits.batchMaxBytes });

  let processingActive = 0;
  let processingPeak = 0;

  const getDb = () => {
    if (options.db) return options.db;
    try {
      return require('../config/db').pool;
    } catch (e) {
      return null;
    }
  };

  const audit = async (req, user, action, statusCode, reason, extraDetail) => {
    await writeFileAuditLog(getDb(), {
      user: user || (req && req.user) || { id: 0, username: 'anonymous' },
      action,
      description: reason ? `${action}: ${reason}` : action,
      statusCode,
      detail: { scope: 'api_files', ...(extraDetail || {}), ...(reason ? { reason } : {}) },
      req,
    });
  };

  // 独立挂载时同样强制认证（在 app.js 中已被 /api authMiddleware 认证时直接复用 req.user）
  router.use((req, res, next) => {
    if (req.user && req.user.id != null) return next();
    return authMiddleware(req, res, next);
  });

  const requireRolesWithAudit = (roles) => async (req, res, next) => {
    if (!req.user || req.user.id == null) {
      return res.status(401).json(error(401, '请先登录'));
    }
    if (!roles.includes(req.user.role)) {
      await audit(req, req.user, 'file_upload_denied', 403, `角色 ${req.user.role} 无权上传该类文件`);
      return res.status(403).json(error(403, '权限不足，无法执行此操作'));
    }
    return next();
  };

  // (a) Content-Length 前置阻断：进入 multer 之前检查请求体总字节数，超限立即 413 并 drain
  const contentLengthGuard = (req, res, next) => {
    const raw = req.headers && req.headers['content-length'];
    if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
      const s = String(raw).trim();
      if (!/^\d+$/.test(s)) {
        return sendUploadError(res, 400, 'INVALID_CONTENT_LENGTH', '无效的 Content-Length 请求头', req);
      }
      const len = Number(s);
      if (!Number.isSafeInteger(len) || len > limits.maxBatchBodyBytes) {
        return sendUploadError(res, 413, 'BATCH_SIZE_EXCEEDED', '上传请求体总大小超过限制', req);
      }
    }
    return next();
  };

  // 错误拒绝统一收口：先同步清理缓冲与 WeakMap 状态（不等待审计 IO），再写审计并返回稳定 JSON
  const rejectAndAudit = async (req, res, status, code, message, reasonForAudit, extraDetail) => {
    cleanupUploadContext(req, 'error', code);
    try {
      if (!req.complete && typeof req.resume === 'function') req.resume();
    } catch (_) {}
    try {
      await audit(req, req.user, 'file_upload_denied', status, reasonForAudit || message, extraDetail);
    } catch (auditErr) {
      console.error('[Files] 拒绝上传审计异常:', auditErr && auditErr.message);
    }
    return sendUploadError(res, status, code, message, req);
  };

  // 统一执行 multer 并管理 processingActive / 并发槽位释放（覆盖正常、错误、客户端中断）
  const runGuardedUpload = (req, res, uploaderMiddleware, handler) => {
    processingActive += 1;
    if (processingActive > processingPeak) processingPeak = processingActive;
    let finishedProcessing = false;
    const finishProcessing = () => {
      if (finishedProcessing) return;
      finishedProcessing = true;
      processingActive -= 1;
      concurrencyGate.release(req);
    };
    res.once('close', finishProcessing);

    return uploaderMiddleware(req, res, (err) => {
      if (err) {
        try { if (typeof req.resume === 'function') req.resume(); } catch (_) {}
      }
      Promise.resolve()
        .then(() => handler(err))
        .catch((handlerErr) => {
          console.error('[Files] 上传处理异常:', handlerErr && handlerErr.message);
          cleanupUploadContext(req, 'error', 'UPLOAD_INTERNAL_ERROR');
          if (!res.headersSent && !res.writableEnded && !res.destroyed && !req.aborted) {
            sendUploadError(res, 500, 'UPLOAD_INTERNAL_ERROR', '文件上传失败', req);
          }
        })
        .finally(() => {
          cleanupUploadContext(req);
          finishProcessing();
        });
      return undefined;
    });
  };

  const makeStoredFilename = (originalname) => {
    const ext = path.extname(String(originalname || '')).toLowerCase();
    return `${Date.now()}_${crypto.randomBytes(8).toString('hex')}${ext}`;
  };

  // 校验全部通过后一次性落盘（固定 subDir，绝不接收客户端目录名）
  const persistValidatedBuffer = async (subDir, originalname, buffer) => {
    const targetDir = path.resolve(baseDir, subDir);
    if (!isPathInside(baseDir, targetDir)) {
      throw new Error('上传目标目录越界');
    }
    const storedName = makeStoredFilename(originalname);
    const targetPath = path.resolve(targetDir, storedName);
    if (path.dirname(targetPath) !== targetDir || !isPathInside(baseDir, targetPath)) {
      throw new Error('上传文件路径越界');
    }
    await fs.promises.mkdir(targetDir, { recursive: true });
    await fs.promises.writeFile(targetPath, buffer, { flag: 'wx' });
    return storedName;
  };

  const buildSingleUploader = (type, maxSize) => multer({
    storage: boundedStorage,
    limits: {
      fileSize: maxSize + FILE_TRUNCATION_SLACK_BYTES,
      files: 1,
      fields: limits.maxFields,
      fieldSize: limits.fieldSize,
      parts: Math.max(12, limits.maxFields + 2),
    },
    fileFilter: typeof createFileFilter === 'function' ? createFileFilter(type) : ((req, file, cb) => cb(null, true)),
  }).single('file');

  const registerSingleUpload = (routePath, { subDir, type, maxSize, roles, emptyMessage }) => {
    const middlewares = [];
    if (roles) middlewares.push(requireRolesWithAudit(roles));
    middlewares.push(contentLengthGuard);
    middlewares.push(concurrencyGate.middleware);

    const singleUploader = buildSingleUploader(type, maxSize);

    middlewares.push((req, res) => runGuardedUpload(req, res, singleUploader, async (err) => {
      if (req.aborted || (res.destroyed && !res.writableEnded)) {
        cleanupUploadContext(req, 'aborted', 'CLIENT_ABORTED');
        return undefined;
      }
      if (err) {
        const mapped = mapMulterError(err, { singleMaxSize: maxSize, maxFiles: 1 });
        return rejectAndAudit(req, res, mapped.status, mapped.code, mapped.message, mapped.message, { subDir });
      }

      if (!req.file || !req.file.buffer) {
        return rejectAndAudit(req, res, 400, 'EMPTY_FILE', emptyMessage || '请上传文件', emptyMessage || '未收到文件', { subDir });
      }

      const originalName = fixFilenameEncoding(req.file.originalname);
      const mimetype = req.file.mimetype;
      const size = req.file.size != null ? req.file.size : req.file.buffer.length;
      if (size <= 0 || req.file.buffer.length === 0) {
        return rejectAndAudit(req, res, 400, 'EMPTY_FILE', '上传文件不能为空', '空文件', { subDir });
      }
      if (size > maxSize || req.file.buffer.length > maxSize) {
        return rejectAndAudit(
          req,
          res,
          413,
          'LIMIT_FILE_SIZE',
          `文件大小超过限制（最大 ${Math.round(maxSize / 1024 / 1024)}MB）`,
          '文件大小超限',
          { subDir }
        );
      }

      const check = validateUploadedBuffer(req.file.buffer, originalName, type, mimetype);
      if (!check.valid) {
        return rejectAndAudit(req, res, 400, 'FILE_CONTENT_INVALID', check.error, check.error, { subDir });
      }

      const buffer = req.file.buffer;
      const storedName = await persistValidatedBuffer(subDir, originalName, buffer);
      recordLocalOwnership({ baseDir, subDir, filename: storedName, user: req.user });

      await writeFileAuditLog(getDb(), {
        user: req.user,
        action: 'file_upload',
        description: '上传文件成功',
        statusCode: 200,
        detail: { subDir, filename: storedName, originalName, size, mimetype },
        req,
      });

      const responseData = {
        filename: storedName,
        originalName,
        size,
        mimetype,
        url: buildRelativeUploadUrl(subDir, storedName),
      };
      cleanupUploadContext(req, 'success', null);

      // 注意：绝不返回服务器绝对路径 path 字段
      return res.json(success(responseData, '上传成功'));
    }));

    router.post(routePath, ...middlewares);
  };

  registerSingleUpload('/upload/image', {
    subDir: 'images',
    type: 'image',
    maxSize: IMAGE_LIMIT_BYTES,
    emptyMessage: '请上传图片文件',
  });

  registerSingleUpload('/upload/document', {
    subDir: 'documents',
    type: 'document',
    maxSize: DOC_LIMIT_BYTES,
    emptyMessage: '请上传文档文件',
  });

  registerSingleUpload('/upload/insurance', {
    subDir: 'insurance',
    type: 'insurance',
    maxSize: DOC_LIMIT_BYTES,
    roles: ['admin', 'system_admin', 'hse_manager'],
    emptyMessage: '请上传保险单文件',
  });

  registerSingleUpload('/upload/hazard', {
    subDir: 'hazards',
    type: 'image',
    maxSize: IMAGE_LIMIT_BYTES,
    emptyMessage: '请上传隐患照片',
  });

  // 批量上传：受控内存先解析 multipart（彻底规避 req.body.type 字段顺序陷阱），
  // 再按服务端白名单字典确定 type/subDir/大小上限，全部文件校验通过后一次性写盘。
  const multiUploader = multer({
    storage: boundedStorage,
    limits: {
      fileSize: DOC_LIMIT_BYTES + FILE_TRUNCATION_SLACK_BYTES,
      files: limits.maxFiles,
      fields: limits.maxFields,
      fieldSize: limits.fieldSize,
      parts: limits.maxParts,
    },
    fileFilter: (req, file, cb) => cb(null, true),
  }).array('files', limits.maxFiles);

  router.post(
    '/upload/multi',
    contentLengthGuard,
    concurrencyGate.middleware,
    (req, res) => runGuardedUpload(req, res, multiUploader, async (err) => {
      if (req.aborted || (res.destroyed && !res.writableEnded)) {
        cleanupUploadContext(req, 'aborted', 'CLIENT_ABORTED');
        return undefined;
      }
      if (err) {
        const mapped = mapMulterError(err, { maxFiles: limits.maxFiles });
        return rejectAndAudit(req, res, mapped.status, mapped.code, mapped.message, mapped.message, { endpoint: 'multi' });
      }

      const rawType = req.body && req.body.type != null ? String(req.body.type).trim() : '';
      const typeKey = rawType === '' ? 'image' : rawType;
      if (!hasOwn(MULTI_TYPE_MAP, typeKey)) {
        return rejectAndAudit(
          req,
          res,
          400,
          'INVALID_UPLOAD_TYPE',
          '不支持的批量上传类型（支持 image/document/excel/hazard）',
          `非法批量上传类型: ${String(typeKey).slice(0, 50)}`,
          { type: String(typeKey).slice(0, 50) }
        );
      }

      const cfg = MULTI_TYPE_MAP[typeKey];
      const parsedCount = parseInt(req.body && req.body.maxCount, 10);
      // maxCount 客户端硬上限始终 ≤9（HARD_MAX_CLIENT_COUNT），不可被 req.body 放大
      const maxCount = Math.min(
        Math.max(1, Number.isFinite(parsedCount) ? parsedCount : 5),
        HARD_MAX_CLIENT_COUNT,
        limits.maxFiles
      );

      const incoming = Array.isArray(req.files) ? req.files : [];
      if (incoming.length === 0) {
        return rejectAndAudit(req, res, 400, 'EMPTY_FILE', '请上传文件', '未上传文件', { subDir: cfg.subDir });
      }
      if (incoming.length > maxCount) {
        return rejectAndAudit(
          req,
          res,
          400,
          'MAX_COUNT_EXCEEDED',
          `文件数量超过限制（最多 ${maxCount} 个）`,
          `文件数量 ${incoming.length} 超过 maxCount=${maxCount}`,
          { subDir: cfg.subDir }
        );
      }

      // 先完整校验所有文件：任一失败则整批拒绝，且不向磁盘写入任何文件/创建任何目录
      const validated = [];
      for (const f of incoming) {
        const originalName = fixFilenameEncoding(f.originalname);
        const size = f.size != null ? f.size : (f.buffer ? f.buffer.length : 0);
        if (!f.buffer || size <= 0 || f.buffer.length === 0) {
          return rejectAndAudit(req, res, 400, 'EMPTY_FILE', '上传文件不能为空', '空文件', { subDir: cfg.subDir });
        }
        if (size > cfg.maxSize || f.buffer.length > cfg.maxSize) {
          return rejectAndAudit(
            req,
            res,
            413,
            'LIMIT_FILE_SIZE',
            '文件大小超过限制（图片 ≤5MB，文档/Excel ≤20MB）',
            `文件大小超限: ${originalName}`,
            { subDir: cfg.subDir }
          );
        }
        const check = validateUploadedBuffer(f.buffer, originalName, cfg.type, f.mimetype);
        if (!check.valid) {
          return rejectAndAudit(
            req,
            res,
            400,
            'FILE_CONTENT_INVALID',
            check.error,
            check.error,
            { subDir: cfg.subDir, originalName }
          );
        }
        validated.push({ originalName, size, mimetype: f.mimetype, buffer: f.buffer });
      }

      const out = [];
      for (const item of validated) {
        const storedName = await persistValidatedBuffer(cfg.subDir, item.originalName, item.buffer);
        recordLocalOwnership({ baseDir, subDir: cfg.subDir, filename: storedName, user: req.user });
        await writeFileAuditLog(getDb(), {
          user: req.user,
          action: 'file_upload',
          description: '批量上传文件成功',
          statusCode: 200,
          detail: { subDir: cfg.subDir, filename: storedName, originalName: item.originalName, size: item.size, mimetype: item.mimetype },
          req,
        });
        out.push({
          filename: storedName,
          originalName: item.originalName,
          size: item.size,
          mimetype: item.mimetype,
          url: buildRelativeUploadUrl(cfg.subDir, storedName),
        });
      }

      cleanupUploadContext(req, 'success', null);
      return res.json(success({ count: out.length, files: out }, '上传成功'));
    })
  );

  router.post('/delete', async (req, res) => {
    try {
      const body = req.body || {};
      const filename = body.filename;
      const rawType = body.type == null || body.type === '' ? 'default' : String(body.type);
      const type = rawType.trim();

      if (!hasOwn(SUBDIR_TYPE_MAP, type)) {
        await audit(req, req.user, 'file_delete_denied', 400, `非法文件类型: ${type}`, { type });
        return res.status(400).json(error(400, '无效的文件类型'));
      }
      if (!isStrictSafeFilename(filename)) {
        await audit(req, req.user, 'file_delete_denied', 400, '非法文件名或路径穿越尝试', { filename: String(filename || '').slice(0, 100) });
        return res.status(400).json(error(400, '非法文件名'));
      }

      const subDir = SUBDIR_TYPE_MAP[type];
      const targetDir = path.resolve(baseDir, subDir);
      const filePath = path.resolve(targetDir, filename);
      if (path.dirname(filePath) !== targetDir || !isPathInside(baseDir, filePath)) {
        await audit(req, req.user, 'file_delete_denied', 400, '路径解析越界', { subDir });
        return res.status(400).json(error(400, '非法文件路径'));
      }

      // 权限校验：仅上传者本人或管理员；查不到归属时普通用户 fail-closed 拒绝
      // 归属/管理角色一致性：非管理员必须归属匹配（fail-closed），管理员可删但仍受业务引用保护约束
      if (!isAdminRole(req.user.role)) {
        const owner = await lookupFileOwnership({ db: getDb(), baseDir, subDir, filename });
        if (!owner || !isOwnershipMatch(req.user, owner)) {
          await audit(req, req.user, 'file_delete_denied', 403, '非所属用户删除拒绝', { subDir, filename });
          return res.status(403).json(error(403, '无权删除该文件'));
        }
      }

      // 与私有附件/受控静态一致的业务引用保护：被巡查/隐患业务引用的文件禁止物理删除（防引用悬挂）
      if (subDir === 'images' || subDir === 'hazards') {
        let refs = [];
        try {
          refs = await findBusinessRefsForUpload(getDb(), subDir, filename);
        } catch (_refErr) {
          await audit(req, req.user, 'file_delete_denied', 409, '文件业务引用检查失败', { subDir });
          return res.status(409).json({ ...error(409, '文件引用状态检查失败，暂不可删除'), errorCode: 'FILE_REF_CHECK_FAILED' });
        }
        if (Array.isArray(refs) && refs.length > 0) {
          await audit(req, req.user, 'file_delete_denied', 409, '文件仍被业务记录引用，拒绝物理删除', { subDir, refCount: refs.length });
          return res.status(409).json({ ...error(409, '文件已被业务记录引用，不能直接删除'), errorCode: 'FILE_IN_USE' });
        }
      }

      let lstat;
      try {
        lstat = await fs.promises.lstat(filePath);
      } catch (e) {
        if (e && e.code === 'ENOENT') return res.status(404).json(error(404, '文件不存在'));
        return res.status(400).json(error(400, '文件不存在或不可访问'));
      }
      if (!lstat.isFile() || lstat.isSymbolicLink()) {
        await audit(req, req.user, 'file_delete_denied', 403, '目标非普通文件或为符号链接', { subDir });
        return res.status(403).json(error(403, '禁止删除该目标'));
      }

      await fs.promises.unlink(filePath);
      removeLocalOwnership(baseDir, subDir, filename);

      await audit(req, req.user, 'file_delete', 200, '删除文件成功', { subDir, filename });
      return res.json(success(null, '删除成功'));
    } catch (err) {
      console.error('[Files] 删除文件异常:', err && err.code ? err.code : (err && err.name ? err.name : 'Error'));
      if (!res.headersSent) return res.status(500).json(error(500, '删除失败'));
      return undefined;
    }
  });

  router.get('/download/:type/:filename', async (req, res) => {
    try {
      const { type, filename } = req.params;

      // 保险附件不从此通用下载通道流出（统一走 /api/insurance 记录 ID 受保护接口）
      if (String(type).toLowerCase() === 'insurance') {
        await audit(req, req.user, 'file_download_denied', 403, '保险附件禁止通用下载', { type });
        return res.status(403).json(error(403, '保险文件请通过受保护的保险记录接口获取'));
      }
      if (!hasOwn(SUBDIR_TYPE_MAP, type)) {
        await audit(req, req.user, 'file_download_denied', 400, `非法下载类型: ${type}`, { type: String(type || '').slice(0, 50) });
        return res.status(400).json(error(400, '无效的文件类型'));
      }
      if (!isStrictSafeFilename(filename)) {
        await audit(req, req.user, 'file_download_denied', 400, '非法文件名或路径穿越尝试', { filename: String(filename || '').slice(0, 100) });
        return res.status(400).json(error(400, '非法文件名'));
      }

      const subDir = SUBDIR_TYPE_MAP[type];
      const targetDir = path.resolve(baseDir, subDir);
      const filePath = path.resolve(targetDir, filename);
      if (path.dirname(filePath) !== targetDir || !isPathInside(baseDir, filePath)) {
        await audit(req, req.user, 'file_download_denied', 400, '路径解析越界', { subDir });
        return res.status(400).json(error(400, '非法文件路径'));
      }

      // 权限先于存在性检查，避免向越权用户泄露文件是否存在
      if (!isAdminRole(req.user.role)) {
        const owner = await lookupFileOwnership({ db: getDb(), baseDir, subDir, filename });
        if (!owner || !isOwnershipMatch(req.user, owner)) {
          await audit(req, req.user, 'file_download_denied', 403, '非所属用户下载拒绝', { subDir, filename });
          return res.status(403).json(error(403, '无权下载该文件'));
        }
      }

      let lstat;
      try {
        lstat = await fs.promises.lstat(filePath);
      } catch (e) {
        if (e && e.code === 'ENOENT') return res.status(404).json(error(404, '文件不存在'));
        return res.status(400).json(error(400, '文件不可访问'));
      }
      if (!lstat.isFile() || lstat.isSymbolicLink()) {
        await audit(req, req.user, 'file_download_denied', 403, '目标非普通文件或为符号链接', { subDir });
        return res.status(403).json(error(403, '禁止下载该目标'));
      }

      const actualExt = path.extname(filename).toLowerCase();
      let downloadName = filename;
      if (req.query && typeof req.query.name === 'string' && req.query.name.trim()) {
        const candidate = path.basename(req.query.name.trim()).replace(/[\r\n"]/g, '');
        if (candidate && path.extname(candidate).toLowerCase() === actualExt) {
          downloadName = candidate.slice(0, 150);
        }
      }

      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
      res.setHeader('Cache-Control', 'private, no-store');

      await audit(req, req.user, 'file_download', 200, '下载文件', { subDir, filename });

      res.download(filePath, downloadName, (err) => {
        if (err && !res.headersSent) {
          res.status(500).json(error(500, '文件下载失败'));
        }
      });
      return undefined;
    } catch (err) {
      console.error('[Files] 下载文件异常:', err && err.message);
      if (!res.headersSent) return res.status(500).json(error(500, '文件下载失败'));
      return undefined;
    }
  });

  // next(err) 异常兜底：释放并发槽位、清理内存与缓冲引用，绝不回显 stack 或绝对路径
  router.use((err, req, res, next) => {
    concurrencyGate.release(req);
    cleanupUploadContext(req, 'error', (err && err.code) || 'UPLOAD_INTERNAL_ERROR');
    if (res.headersSent || res.writableEnded || res.destroyed) return next(err);
    const rawStatus = err && Number(err.httpStatus || err.status);
    const status = Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus < 600 ? rawStatus : 500;
    if (status === 500) {
      return sendUploadError(res, 500, 'UPLOAD_INTERNAL_ERROR', '文件处理失败', req);
    }
    return sendUploadError(res, status, 'UPLOAD_REQUEST_ERROR', '文件请求处理失败', req);
  });

  // 供运维/测试读取进程内上传并发与内存缓冲实时状态
  router.getUploadConcurrencyStats = () => ({
    ...concurrencyGate.getStats(),
    processingActive,
    processingPeak,
  });
  router.getUploadResourceStats = getUploadResourceStats;
  router.uploadLimits = Object.freeze({ ...limits });

  return router;
}

const router = createFilesRouter();

module.exports = router;
module.exports.createFilesRouter = createFilesRouter;
module.exports.DEFAULT_UPLOAD_LIMITS = DEFAULT_UPLOAD_LIMITS;
