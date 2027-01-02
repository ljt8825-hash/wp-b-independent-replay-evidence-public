/**
 * 文件记录上传/查询路由（v2 补丁：file_records 表）
 * R04 T0B PKG-4 加固：
 *  - 显式角色与记录归属校验（admin/system_admin/hse_manager 为管理角色；非管理角色只能访问本人记录）；
 *  - filepath 严格根目录边界 + realpath 符号链接复核 + NUL/混合分隔符/多重编码穿越拒绝；
 *  - 错误响应统一 400/403/404/500 通用文案，不泄露完整磁盘路径、stack 或 SQL 详情；
 *  - 响应不返回磁盘绝对 filepath，仅返回下载路由。
 */
const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { pool: defaultPool } = require('../config/db');
const { success, error } = require('../middleware/response');

const ADMIN_ROLES = new Set(['admin', 'system_admin', 'hse_manager']);
const DEFAULT_UPLOAD_ROOT = path.resolve(__dirname, '..', 'uploads');

function isInsideRoot(resolved, allowedRoot) {
  const allowed = path.resolve(allowedRoot);
  return resolved === allowed || resolved.startsWith(allowed + path.sep);
}

function safeDecodeUri(value) {
  let cur = value;
  for (let i = 0; i < 3; i++) {
    if (!/%[0-9a-fA-F]{2}/.test(cur)) break;
    try {
      const next = decodeURIComponent(cur);
      if (next === cur) break;
      cur = next;
    } catch (_e) {
      return null;
    }
  }
  return cur;
}

/**
 * 纯函数：将记录 filepath 解析到允许根目录内，拒绝空值、NUL、多重编码/混合分隔符 ../、跨盘绝对路径逃逸。
 */
function resolveSafeRecordPath(rawPath, allowedRoot = DEFAULT_UPLOAD_ROOT) {
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.length > 1000) {
    return { ok: false, status: 400 };
  }
  if (rawPath.includes('\0') || rawPath.includes('\\u0000')) {
    return { ok: false, status: 400 };
  }
  const decoded = safeDecodeUri(rawPath.trim());
  if (decoded == null || !decoded.trim() || decoded.includes('\0')) {
    return { ok: false, status: 400 };
  }
  if (decoded.toLowerCase().includes('%00') || decoded.toLowerCase().includes('%2e')) {
    return { ok: false, status: 400 };
  }

  const segments = decoded.split(/[\\/]+/);
  if (segments.includes('..')) {
    return { ok: false, status: 400 };
  }

  const allowed = path.resolve(allowedRoot);
  const candidate = path.isAbsolute(decoded) ? decoded : path.resolve(allowed, decoded);
  const resolved = path.resolve(candidate);
  if (path.parse(resolved).root !== path.parse(allowed).root || !isInsideRoot(resolved, allowed)) {
    return { ok: false, status: 400 };
  }
  return { ok: true, resolved };
}

function verifyRealPathInsideRoot(resolved, allowedRoot) {
  const allowed = path.resolve(allowedRoot);
  if (!fs.existsSync(resolved)) return { exists: false };
  try {
    const realBase = fs.existsSync(allowed) ? fs.realpathSync(allowed) : allowed;
    const real = fs.realpathSync(resolved);
    if (path.parse(real).root !== path.parse(realBase).root || !isInsideRoot(real, realBase)) {
      return { ok: false };
    }
    const st = fs.statSync(real);
    if (!st.isFile()) return { ok: false };
    return { ok: true, exists: true, realPath: real };
  } catch (_e) {
    return { ok: false };
  }
}

function isValidRecordId(id) {
  return typeof id === 'string' && /^\d+$/.test(id) && Number(id) > 0 && Number(id) <= Number.MAX_SAFE_INTEGER;
}

function isAdminUser(user) {
  return Boolean(user && ADMIN_ROLES.has(user.role));
}

function isRecordOwner(record, user) {
  if (!record || !user || user.id == null) return false;
  if (record.user_id == null || record.user_id === '') return false;
  return String(record.user_id) === String(user.id);
}

function serializeRecord(r) {
  return {
    id: r.id,
    originalName: r.original_name,
    size: r.size,
    mimeType: r.mime_type,
    uploadedBy: r.uploaded_by,
    createdAt: r.created_at,
    downloadUrl: `/api/hse/file-records/download/${r.id}`,
  };
}

let defaultTableInitStarted = false;
function ensureTableInit() {
  if (defaultTableInitStarted) return;
  defaultTableInitStarted = true;
  try {
    Promise.resolve(
      defaultPool.query(`
        CREATE TABLE IF NOT EXISTS file_records (
          id SERIAL PRIMARY KEY,
          filename VARCHAR(255) NOT NULL,
          original_name VARCHAR(255) NOT NULL,
          filepath TEXT NOT NULL,
          size BIGINT NOT NULL DEFAULT 0,
          mime_type VARCHAR(128),
          user_id VARCHAR(64),
          uploaded_by VARCHAR(64),
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
      `)
    )
      .then(() =>
        Promise.resolve(defaultPool.query('ALTER TABLE file_records ADD COLUMN IF NOT EXISTS user_id VARCHAR(64)')).catch(() => {})
      )
      .catch((e) => {
        console.warn('[file-records] 表初始化跳过:', e && e.message ? String(e.message).slice(0, 120) : 'error');
      });
  } catch (e) {
    console.warn('[file-records] 表初始化异常已忽略');
  }
}

function createFileRecordsRouter({ pool = defaultPool, uploadRoot = DEFAULT_UPLOAD_ROOT, skipTableInit = false } = {}) {
  const router = express.Router();
  const resolvedUploadRoot = path.resolve(uploadRoot);

  if (!skipTableInit && pool === defaultPool) {
    ensureTableInit();
  }

  const storage = multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, path.join(resolvedUploadRoot, 'file-records')),
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname || '').toLowerCase();
      cb(null, Date.now() + '-' + Math.round(Math.random() * 1e9) + ext);
    },
  });
  const upload = multer({
    storage,
    limits: { fileSize: 20 * 1024 * 1024 },
  });

  // 有 req.user（外层 authMiddleware 已认证）时强制管理角色校验；无 req.user 交由外层/挂载方中间件处理
  function requireAdminWhenAuthenticated(req, res, next) {
    if (!req.user) return next();
    if (!isAdminUser(req.user)) {
      return res.status(403).json(error(403, '无权限执行该文件操作'));
    }
    next();
  }

  router.get('/', async (req, res) => {
    try {
      const { uploadedBy, limit = 20, offset = 0 } = req.query || {};
      const lim = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 200);
      const off = Math.max(parseInt(offset, 10) || 0, 0);
      const params = [];
      const conds = [];

      if (req.user && !isAdminUser(req.user)) {
        // 非管理角色强制仅查看本人记录（忽略外部传入的 uploadedBy 越权过滤）
        params.push(String(req.user.id));
        conds.push(`user_id = $${params.length}`);
      } else if (uploadedBy) {
        params.push(String(uploadedBy).slice(0, 64));
        conds.push(`uploaded_by = $${params.length}`);
      }

      const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
      params.push(lim, off);
      const r = await pool.query(
        `SELECT id, filename, original_name, size, mime_type, user_id, uploaded_by, created_at FROM file_records ${where} ORDER BY id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params
      );
      res.json(success(r.rows.map(serializeRecord)));
    } catch (err) {
      console.warn('[file-records] 列表查询失败:', err && err.name ? err.name : 'Error');
      res.status(500).json(error(500, '文件记录查询失败'));
    }
  });

  router.post('/upload', requireAdminWhenAuthenticated, upload.single('file'), async (req, res) => {
    if (!req.file) {
      return res.status(400).json(error(400, '未上传文件'));
    }
    const body = req.body || {};
    const serverUploader = req.user
      ? String(req.user.realName || req.user.username || `user_${req.user.id}`).slice(0, 64)
      : String(body.uploadedBy || '').slice(0, 64);
    const serverUserId = req.user ? String(req.user.id) : (body.userId ? String(body.userId) : null);

    try {
      const safe = resolveSafeRecordPath(req.file.path, resolvedUploadRoot);
      if (!safe.ok) {
        return res.status(400).json(error(400, '文件路径不合法'));
      }
      const r = await pool.query(
        `INSERT INTO file_records (filename, original_name, filepath, size, mime_type, user_id, uploaded_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id, filename, original_name, size, mime_type, user_id, uploaded_by, created_at`,
        [
          req.file.filename,
          req.file.originalname,
          safe.resolved,
          req.file.size || 0,
          req.file.mimetype,
          serverUserId,
          serverUploader,
        ]
      );
      res.json(success(serializeRecord(r.rows[0])));
    } catch (err) {
      console.warn('[file-records] 文件记录入库失败:', err && err.name ? err.name : 'Error');
      const safe = resolveSafeRecordPath(req.file.path, resolvedUploadRoot);
      if (safe.ok) {
        try {
          fs.unlinkSync(safe.resolved);
        } catch (_e) { /* ignore temp cleanup */ }
      }
      res.status(500).json(error(500, '文件记录保存失败'));
    }
  });

  router.get('/download/:id', async (req, res) => {
    if (!isValidRecordId(req.params.id)) {
      return res.status(400).json(error(400, '无效的文件ID'));
    }
    try {
      const r = await pool.query(
        'SELECT id, filename, original_name, filepath, size, mime_type, user_id, uploaded_by, created_at FROM file_records WHERE id = $1',
        [Number(req.params.id)]
      );
      if (!r.rows.length) return res.status(404).json(error(404, '文件记录不存在'));
      const row = r.rows[0];

      if (req.user && !isAdminUser(req.user) && !isRecordOwner(row, req.user)) {
        return res.status(403).json(error(403, '无权下载该文件'));
      }

      const safe = resolveSafeRecordPath(row.filepath, resolvedUploadRoot);
      if (!safe.ok) {
        return res.status(400).json(error(400, '文件路径不合法'));
      }
      const verified = verifyRealPathInsideRoot(safe.resolved, resolvedUploadRoot);
      if (!verified.ok && verified.exists !== false) {
        return res.status(400).json(error(400, '文件路径不合法'));
      }
      if (verified.exists === false) {
        return res.status(404).json(error(404, '文件不存在'));
      }

      res.setHeader('Content-Type', row.mime_type || 'application/octet-stream');
      const downloadName = String(row.original_name || 'download').replace(/[\r\n"]/g, '_');
      res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(downloadName)}"`);
      return res.sendFile(verified.realPath, (err) => {
        if (err && !res.headersSent) {
          res.status(404).json(error(404, '文件读取失败'));
        }
      });
    } catch (err) {
      console.warn('[file-records] 下载处理异常:', err && err.name ? err.name : 'Error');
      if (!res.headersSent) res.status(500).json(error(500, '文件下载失败'));
    }
  });

  router.get('/:id', async (req, res) => {
    if (!isValidRecordId(req.params.id)) {
      return res.status(400).json(error(400, '无效的文件ID'));
    }
    try {
      const r = await pool.query(
        'SELECT id, filename, original_name, filepath, size, mime_type, user_id, uploaded_by, created_at FROM file_records WHERE id = $1',
        [Number(req.params.id)]
      );
      if (!r.rows.length) return res.status(404).json(error(404, '文件记录不存在'));
      const row = r.rows[0];
      if (req.user && !isAdminUser(req.user) && !isRecordOwner(row, req.user)) {
        return res.status(403).json(error(403, '无权查看该文件记录'));
      }
      res.json(success(serializeRecord(row)));
    } catch (err) {
      console.warn('[file-records] 详情查询失败:', err && err.name ? err.name : 'Error');
      res.status(500).json(error(500, '文件记录查询失败'));
    }
  });

  router.delete('/:id', requireAdminWhenAuthenticated, async (req, res) => {
    if (!isValidRecordId(req.params.id)) {
      return res.status(400).json(error(400, '无效的文件ID'));
    }
    try {
      const r = await pool.query(
        'SELECT id, filepath, user_id FROM file_records WHERE id = $1',
        [Number(req.params.id)]
      );
      if (!r.rows.length) return res.status(404).json(error(404, '文件记录不存在'));

      const row = r.rows[0];
      const safe = resolveSafeRecordPath(row.filepath, resolvedUploadRoot);
      if (!safe.ok) {
        return res.status(400).json(error(400, '文件路径不合法'));
      }
      const verified = verifyRealPathInsideRoot(safe.resolved, resolvedUploadRoot);
      if (!verified.ok && verified.exists !== false) {
        return res.status(400).json(error(400, '文件路径不合法'));
      }
      if (verified.exists) {
        try {
          fs.unlinkSync(verified.realPath);
        } catch (_e) {
          return res.status(500).json(error(500, '文件删除失败'));
        }
      }

      await pool.query('DELETE FROM file_records WHERE id = $1', [Number(req.params.id)]);
      res.json(success({ id: Number(req.params.id) }, '删除成功'));
    } catch (err) {
      console.warn('[file-records] 删除处理异常:', err && err.name ? err.name : 'Error');
      res.status(500).json(error(500, '文件记录删除失败'));
    }
  });

  return router;
}

ensureTableInit();

const router = createFileRecordsRouter({ pool: defaultPool });
module.exports = router;
module.exports.router = router;
module.exports.createFileRecordsRouter = createFileRecordsRouter;
module.exports.resolveSafeRecordPath = resolveSafeRecordPath;
module.exports.isInsideRoot = isInsideRoot;
module.exports.ADMIN_ROLES = ADMIN_ROLES;
module.exports.DEFAULT_UPLOAD_ROOT = DEFAULT_UPLOAD_ROOT;
