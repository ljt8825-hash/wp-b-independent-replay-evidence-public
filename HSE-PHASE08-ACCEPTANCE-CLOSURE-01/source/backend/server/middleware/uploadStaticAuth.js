/**
 * /uploads 通用静态目录受控访问中间件（WP-A）
 *
 * - 认证：Authorization: Bearer <JWT>（校验签名、type=access、jti、黑名单、users.is_active）
 *   或短期 HMAC-SHA256 路径签名令牌 query ?st=...（绑定解码后相对路径、有效期 ≤300s，可选绑定 userId）。
 * - 授权：images/hazards 中安全图片（jpg/png/gif/webp 内联、bmp 强制 attachment）收紧为：
 *   管理员（admin/system_admin/hse_manager）或持有效路径绑定 st 能力令牌可读；
 *   普通 Bearer JWT 用户须同时满足「存在上传归属 + 业务记录引用该文件且未删除 + 对该业务记录有对应业务/乡镇查看权限」，
 *   未绑定业务记录、查不到归属、业务记录不存在或查询异常一律 fail-closed 403。
 *   非图片目录/非图片文件仅管理员或可证明的上传归属人可读，归属查不到时 fail-closed 仅管理员可读。
 * - 安全：路径规范化与防 .. / 反斜杠 / 编码斜杠 / 空字节 / 双重编码穿越；path.resolve + realpath 二次约束；
 *   拒绝目录列表与 dotfiles；html/svg/xml/js/json 等活动内容一律 403；其余非安全图片一律 attachment + nosniff。
 */
'use strict';

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const {
  lookupFileOwnership,
  writeFileAuditLog,
  isOwnershipMatch,
} = require('./upload');
const { canViewBoundBusiness, isActiveBusinessRecord } = require('../services/attachmentService');

const ADMIN_ROLES = new Set(['admin', 'system_admin', 'hse_manager']);
const PUBLIC_IMAGE_DIRS = new Set(['images', 'hazards']);
const MAX_ST_TTL_SECONDS = 300;

const INLINE_IMAGE_MIMES = Object.freeze({
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
});

// 允许以 attachment 方式下载的非内联图片扩展名（白名单之外的一律拒绝，绝不内联 html/svg/json 等）
const ATTACHMENT_MIMES = Object.freeze({
  '.bmp': 'image/bmp',
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xlsm': 'application/vnd.ms-excel.sheet.macroEnabled.12',
  '.csv': 'text/plain',
  '.txt': 'text/plain',
});

function getJwtSecret(options = {}) {
  return options.jwtSecret || options.secret || process.env.JWT_SECRET;
}

function getStSecret(options = {}) {
  return options.stSecret || options.secret || process.env.JWT_SECRET;
}

function hmacSha256Base64Url(value, secret) {
  return crypto.createHmac('sha256', String(secret)).update(String(value)).digest('base64url');
}

function safeEqualStr(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

// 将传入的路径参数归一化为相对 baseDir 的 POSIX 相对路径（不带前导斜杠）
function normalizeTokenPath(inputPath) {
  if (typeof inputPath !== 'string') return null;
  let s = inputPath.split('?')[0].split('#')[0].trim();
  if (s.includes('\\') || s.includes('\0') || /%2f|%5c|%00/i.test(s)) return null;
  try {
    s = decodeURIComponent(s);
  } catch (e) {
    return null;
  }
  s = s.replace(/^\/+/, '');
  if (s.startsWith('uploads/')) s = s.slice('uploads/'.length);
  const segments = s.split('/');
  if (segments.length === 0) return null;
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || seg.startsWith('.')) return null;
    if (/[\x00-\x1f]/.test(seg)) return null;
  }
  return segments.join('/');
}

/**
 * 生成短期路径签名令牌（有效期强制 ≤300s，HMAC 绑定相对路径，可选绑定 userId）
 * 支持两种调用：
 *   signUploadPathToken('images/a.jpg', { expiresInSeconds, userId, secret })
 *   signUploadPathToken({ path: 'images/a.jpg', expiresInSeconds, userId, secret })
 */
function signUploadPathToken(input, options = {}) {
  let rawPath;
  let opts = options || {};
  if (input && typeof input === 'object') {
    opts = { ...input, ...(options || {}) };
    rawPath = input.path || input.relPath || input.relativePath;
  } else {
    rawPath = input;
  }

  const relPosix = normalizeTokenPath(String(rawPath == null ? '' : rawPath));
  if (!relPosix) throw new Error('非法的签名文件路径');

  const secret = getStSecret(opts);
  if (!secret) throw new Error('缺少 JWT_SECRET，无法生成路径签名令牌');

  const ttlRaw = Number(opts.expiresInSeconds != null ? opts.expiresInSeconds : opts.ttlSeconds);
  const ttl = Number.isFinite(ttlRaw)
    ? Math.min(Math.max(1, Math.floor(ttlRaw)), MAX_ST_TTL_SECONDS)
    : 120;
  const now = Math.floor(Date.now() / 1000);
  const payload = { p: relPosix, iat: now, exp: now + ttl };
  const uidRaw = opts.userId != null ? opts.userId : opts.uid;
  if (uidRaw != null && Number.isFinite(Number(uidRaw)) && Number(uidRaw) > 0) {
    payload.uid = Number(uidRaw);
  }

  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = hmacSha256Base64Url(body, secret);
  return `${body}.${sig}`;
}

function inspectUploadPathToken(token, expectedRelPosix, options = {}) {
  if (typeof token !== 'string' || token.length > 2048) return { valid: false, reason: 'token格式错误' };
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return { valid: false, reason: 'token段数错误' };
  const [body, sig] = parts;

  const secret = getStSecret(options);
  if (!secret) return { valid: false, reason: '缺少签名密钥' };
  const expectedSig = hmacSha256Base64Url(body, secret);
  if (!safeEqualStr(sig, expectedSig)) return { valid: false, reason: '签名不匹配' };

  let payload;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch (e) {
    return { valid: false, reason: 'payload解析失败' };
  }
  if (!payload || typeof payload !== 'object') return { valid: false, reason: 'payload无效' };

  const now = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== 'number' || payload.exp <= now) {
    return { valid: false, reason: 'token已过期' };
  }
  if (typeof payload.iat !== 'number' || payload.iat > now + 30 || payload.exp - payload.iat > MAX_ST_TTL_SECONDS || payload.exp <= payload.iat) {
    return { valid: false, reason: 'token有效期非法' };
  }
  if (!expectedRelPosix || payload.p !== expectedRelPosix) {
    return { valid: false, reason: 'token路径绑定不匹配' };
  }
  return { valid: true, payload };
}

function verifyUploadPathToken(token, expectedRelPath, options = {}) {
  const normalizedExpected = expectedRelPath != null ? normalizeTokenPath(String(expectedRelPath)) : null;
  return inspectUploadPathToken(token, normalizedExpected, options).valid;
}

function resolveUploadBaseDir(options = {}) {
  const serverRoot = path.resolve(__dirname, '..');
  if (options.baseDir) return path.resolve(options.baseDir);
  const up = options.uploadDir || process.env.UPLOAD_DIR || './uploads';
  if (path.isAbsolute(up)) return path.resolve(up);
  return path.resolve(serverRoot, up);
}

function isAdminRole(role) {
  return typeof role === 'string' && ADMIN_ROLES.has(role);
}

// 表名与引用列白名单全部来自代码常量（绝不拼接请求参数/外部输入）
const REF_SOURCE_MAP = Object.freeze({
  hazards: Object.freeze([{ bizType: 'hazard', schema: 'public', table: 'hazards' }]),
  images: Object.freeze([
    { bizType: 'patrol', schema: 'public', table: 'grid_inspection_records' },
    { bizType: 'hazard', schema: 'public', table: 'hazards' },
  ]),
});
const REFERENCE_COLUMN_WHITELIST = Object.freeze([
  'image_content',
  'rectified_photo',
  'schematic',
  'photo',
  'photos',
  'images',
  'image',
  'image_urls',
  'photo_urls',
  'attachment_url',
  'attachment_urls',
  'file_url',
  'file_urls',
]);
const TEXT_DATA_TYPES = new Set(['character varying', 'varchar', 'text', 'character', 'bpchar']);

function escapeLikePattern(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

/**
 * 纯函数：基于白名单列构建参数化精确/文件名匹配查询（含 EXISTS 子查询与有界 LIMIT，零 to_jsonb 全行序列化）。
 * columns 必须逐项属于 REFERENCE_COLUMN_WHITELIST，否则忽略。
 */
function buildBusinessRefQuery({ schema, table, columnTypes = {}, hasIsDeleted = false } = {}) {
  const safeSchema = schema === 'public' ? 'public' : null;
  const tableOk = table === 'hazards' || table === 'grid_inspection_records';
  if (!safeSchema || !tableOk) throw new Error('非法业务引用表名（非白名单）');
  const safeCols = [];
  for (const c of Object.keys(columnTypes || {})) {
    if (REFERENCE_COLUMN_WHITELIST.includes(c) && !safeCols.includes(c)) safeCols.push(c);
  }
  if (safeCols.length === 0) return null;
  const conds = safeCols.map((col) => {
    if (TEXT_DATA_TYPES.has(columnTypes[col])) {
      return `(h.${col} = v.exact_name OR h.${col} LIKE v.like_name ESCAPE '\\')`;
    }
    return `(h.${col}::text LIKE v.like_name ESCAPE '\\')`;
  });
  const deletedClause = hasIsDeleted ? ' AND h.is_deleted IS NOT TRUE' : '';
  const sql = `SELECT h.* FROM ${safeSchema}.${table} h WHERE EXISTS (SELECT 1 FROM (SELECT $1::text AS exact_name, $2::text AS like_name) v WHERE ${conds.join(' OR ')})${deletedClause} LIMIT 20`;
  return { sql };
}

// 查询引用了该静态文件名的业务记录（hazards 目录仅匹配隐患记录；images 目录匹配巡查与隐患记录）
// 任何业务表查询异常（含 42P01 表不存在、连接中断）对该来源 fail-closed 跳过，绝不抛给上层默许放行
async function findBusinessRefsForUpload(db, subDirKey, filename) {
  const key = typeof subDirKey === 'string' ? subDirKey.toLowerCase() : '';
  if (!Object.prototype.hasOwnProperty.call(REF_SOURCE_MAP, key)) return [];
  const sources = REF_SOURCE_MAP[key];
  if (typeof filename !== 'string' || !filename || filename.length > 255 || /[\x00-\x1f\/\\]/.test(filename)) {
    return [];
  }

  const refs = [];
  const seen = new Set();
  const pushRows = (rows, bizType) => {
    for (const rec of rows || []) {
      if (!isActiveBusinessRecord(rec)) continue;
      const dedupKey = `${bizType}:${rec.id}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      refs.push({ bizType, record: rec });
    }
  };

  // 真实 PostgreSQL 连接池：按 information_schema 过滤白名单列后执行显式列参数化 EXISTS 查询（禁止全表 to_jsonb 扫描）
  if (db && typeof db.connect === 'function') {
    const bareTables = sources.map((s) => s.table);
    let colRes;
    try {
      colRes = await db.query(
        `SELECT table_name, column_name, data_type FROM information_schema.columns WHERE table_schema = $1 AND table_name = ANY($2::text[]) AND (column_name = ANY($3::text[]) OR column_name = 'is_deleted')`,
        ['public', bareTables, Array.from(REFERENCE_COLUMN_WHITELIST)]
      );
    } catch (e) {
      return refs; // 元数据查询失败 fail-closed，绝不回退全表扫描
    }
    const metaRows = (colRes && Array.isArray(colRes.rows)) ? colRes.rows : [];
    for (const src of sources) {
      const tableMeta = metaRows.filter((r) => r && r.table_name === src.table);
      const cols = tableMeta.map((r) => String(r.column_name)).filter((c) => REFERENCE_COLUMN_WHITELIST.includes(c));
      if (cols.length === 0) continue;
      const types = {};
      for (const c of cols) {
        const found = tableMeta.find((r) => String(r.column_name) === c);
        types[c] = found && found.data_type ? found.data_type : 'text';
      }
      const built = buildBusinessRefQuery({
        schema: src.schema,
        table: src.table,
        columnTypes: types,
        hasIsDeleted: tableMeta.some((r) => r.column_name === 'is_deleted'),
      });
      if (!built) continue;
      const likePattern = '%' + escapeLikePattern(filename) + '%';
      try {
        const result = await db.query(built.sql, [filename, likePattern]);
        pushRows(result && result.rows, src.bizType);
      } catch (e) {
        continue; // 单来源异常 fail-closed 跳过
      }
    }
    return refs;
  }

  // 兼容仅暴露 query() 的历史非连接池查询适配器（无 information_schema 元数据能力时的旧适配协议）
  for (const src of sources) {
    const fullTable = `${src.schema}.${src.table}`;
    let result;
    try {
      result = await db.query(
        `SELECT * FROM ${fullTable} h WHERE position($1 in to_jsonb(h)::text) > 0 LIMIT 20`,
        [filename]
      );
    } catch (e) {
      continue;
    }
    pushRows(result && result.rows, src.bizType);
  }
  return refs;
}

// 解析并严格校验 URL 中的相对路径，防目录穿越 / 编码斜杠 / 空字节 / dotfile / 目录列表
function parseSafeRelativeUrl(reqUrl) {
  const rawPath = String(reqUrl || '').split('?')[0];
  if (!rawPath || /%00|%2f|%5c/i.test(rawPath) || rawPath.includes('\\')) {
    return { ok: false, status: 400, reason: '路径包含非法分隔符或编码字符' };
  }

  let decoded;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch (e) {
    return { ok: false, status: 400, reason: 'URL编码非法' };
  }

  // 防双重编码穿越（如 %252e%252e、%252f）
  try {
    const twice = decodeURIComponent(decoded);
    if (twice !== decoded && /(%2f|%5c|%00|\.\.)/i.test(twice)) {
      return { ok: false, status: 400, reason: '非法双重编码路径' };
    }
  } catch (e) {
    // 二次解码失败（普通 % 字符）不影响首次已校验路径
  }

  if (decoded.includes('\\') || decoded.includes('\0') || /[\x00-\x1f]/.test(decoded)) {
    return { ok: false, status: 400, reason: '路径包含控制字符' };
  }

  const stripped = decoded.replace(/^\/+/, '');
  if (!stripped || stripped.endsWith('/')) {
    return { ok: false, status: 403, reason: '禁止目录列表访问' };
  }

  const segments = stripped.split('/');
  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..' || seg.includes('..')) {
      return { ok: false, status: 400, reason: '非法路径段' };
    }
    if (seg.startsWith('.')) {
      return { ok: false, status: 403, reason: '禁止访问隐藏文件' };
    }
  }

  const relPosix = segments.join('/');
  return { ok: true, relPosix, segments };
}

function isPathInside(baseDir, candidate) {
  const rel = path.relative(baseDir, candidate);
  return Boolean(rel) && !rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel);
}

// 校验 JWT（签名、type=access、jti、黑名单、users.is_active），使用注入的 db（默认惰性取 config/db.pool）
async function verifyBearerJwt(authHeader, db, secret) {
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return { ok: false, status: 401, message: '未提供认证令牌' };
  }
  if (!secret) {
    return { ok: false, status: 503, message: '认证服务暂不可用' };
  }
  const token = authHeader.slice(7).trim();
  let decoded;
  try {
    decoded = jwt.verify(token, secret);
  } catch (e) {
    return { ok: false, status: 401, message: '无效的令牌' };
  }
  if (!decoded || decoded.type !== 'access' || !decoded.jti) {
    return { ok: false, status: 401, message: '无效的令牌' };
  }
  if (!db || typeof db.query !== 'function') {
    return { ok: false, status: 503, message: '认证服务暂不可用' };
  }

  let blacklisted;
  try {
    const b = await db.query('SELECT 1 FROM token_blacklist WHERE token_jti = $1 LIMIT 1', [decoded.jti]);
    blacklisted = Boolean(b && b.rows && b.rows.length > 0);
  } catch (e) {
    return { ok: false, status: 503, message: '认证服务暂不可用' };
  }
  if (blacklisted) return { ok: false, status: 401, message: '令牌已失效' };

  let userRow;
  try {
    const u = await db.query('SELECT id, username, role, real_name, is_active FROM users WHERE id = $1', [decoded.id]);
    userRow = u && u.rows && u.rows[0];
  } catch (e) {
    return { ok: false, status: 503, message: '认证服务暂不可用' };
  }
  if (!userRow) return { ok: false, status: 401, message: '用户不存在或未登录' };
  if (!userRow.is_active) return { ok: false, status: 403, message: '账户已被禁用' };

  return {
    ok: true,
    user: {
      id: userRow.id,
      username: userRow.username,
      role: userRow.role,
      realName: userRow.real_name,
      jti: decoded.jti,
    },
    via: 'bearer',
  };
}

function buildContentDisposition(disposition, filename) {
  const clean = String(filename || 'download')
    .replace(/[\r\n"]/g, '')
    .replace(/[\/\\]/g, '_')
    .slice(0, 150) || 'download';
  const asciiFallback = clean.replace(/[^\x20-\x7e]/g, '_');
  return `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(clean)}`;
}

/**
 * 受保护的 /uploads 静态中间件工厂
 * @param {Object} options
 * @param {string} [options.baseDir] 上传根目录绝对路径（优先级最高）
 * @param {string} [options.uploadDir] 上传目录（相对路径按 server/ 根目录解析）
 * @param {Object} [options.db] 数据库连接池/客户端（需 .query），缺省惰性取 config/db.pool
 * @param {string} [options.secret] / options.jwtSecret / options.stSecret 测试或自定义密钥
 * @param {Object} [options.logger] 可选日志器（需支持 warn/error）
 */
function createProtectedUploadsStatic(options = {}) {
  const baseDir = resolveUploadBaseDir(options);
  const jwtSecret = getJwtSecret(options);
  const getDb = () => {
    if (options.db) return options.db;
    try {
      return require('../config/db').pool;
    } catch (e) {
      return null;
    }
  };

  const audit = async (req, user, action, statusCode, reason, relPosix) => {
    try {
      if (options.logger && typeof options.logger.warn === 'function' && statusCode >= 400) {
        options.logger.warn(`[UploadsStatic] ${action} status=${statusCode} reason=${reason || ''} path=${relPosix || ''}`);
      }
    } catch (e) { /* logger 异常忽略 */ }
    await writeFileAuditLog(getDb(), {
      user: user || { id: 0, username: 'anonymous' },
      action,
      description: `${action}: ${reason || ''} (${relPosix || ''})`,
      statusCode,
      detail: { scope: 'uploads_static', subDir: relPosix ? relPosix.split('/')[0] : null, filename: relPosix ? relPosix.split('/').pop() : null, reason },
      req,
    });
  };

  const sendJsonError = (res, status, message) => {
    if (res.headersSent) return;
    res.status(status).json({ success: false, code: status, message });
  };

  const middleware = (req, res) => {
    Promise.resolve().then(async () => {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.setHeader('Allow', 'GET, HEAD');
        return sendJsonError(res, 405, '方法不被允许');
      }

      // 1) 路径规范化与防穿越（先校验路径，避免伪造路径进入后续查询）
      const parsed = parseSafeRelativeUrl(req.url);
      if (!parsed.ok) {
        await audit(req, req.user, 'file_static_denied', parsed.status, parsed.reason, null);
        return sendJsonError(res, parsed.status, parsed.reason);
      }
      const { relPosix, segments } = parsed;
      const absPath = path.resolve(baseDir, relPosix);
      if (!isPathInside(baseDir, absPath)) {
        await audit(req, req.user, 'file_static_denied', 400, '目标路径越界', relPosix);
        return sendJsonError(res, 400, '非法文件路径');
      }

      // 2) 认证：Bearer JWT 优先；无 Bearer 时接受绑定本路径的短期 st
      const db = getDb();
      const authHeader = req.headers.authorization;
      let principal = null;
      if (authHeader !== undefined) {
        const bearer = await verifyBearerJwt(authHeader, db, jwtSecret);
        if (!bearer.ok) {
          await audit(req, null, 'file_static_denied', bearer.status, bearer.message, relPosix);
          return sendJsonError(res, bearer.status, bearer.message);
        }
        principal = { user: bearer.user, via: 'bearer' };
      } else {
        const stRaw = req.query && req.query.st;
        const stToken = Array.isArray(stRaw) ? stRaw[0] : stRaw;
        if (stToken) {
          const stCheck = inspectUploadPathToken(String(stToken), relPosix, options);
          if (stCheck.valid) {
            const uid = stCheck.payload.uid != null ? Number(stCheck.payload.uid) : 0;
            principal = {
              user: { id: uid, username: uid > 0 ? `st-user-${uid}` : 'signed-url', role: 'signed_url' },
              via: 'st',
            };
          } else {
            await audit(req, null, 'file_static_denied', 401, `st无效: ${stCheck.reason}`, relPosix);
            return sendJsonError(res, 401, '无效或过期的访问令牌');
          }
        } else {
          await audit(req, null, 'file_static_denied', 401, '未认证', relPosix);
          return sendJsonError(res, 401, '未提供认证令牌');
        }
      }

      const user = principal.user;
      req.user = user;

      // 3) 目录与扩展名 / 角色 / 归属授权
      const subDirRaw = segments[0];
      const subDirKey = subDirRaw.toLowerCase();
      const filename = segments[segments.length - 1];
      const ext = path.extname(filename).toLowerCase();

      const isInlineImage = Object.prototype.hasOwnProperty.call(INLINE_IMAGE_MIMES, ext);
      const isAttachmentSafe = Object.prototype.hasOwnProperty.call(ATTACHMENT_MIMES, ext);

      if (!isInlineImage && !isAttachmentSafe) {
        // html/svg/xml/js/json/可执行文件/无扩展名等一律拒绝，杜绝同源 XSS 与活动内容分发
        await audit(req, user, 'file_static_denied', 403, `扩展名不允许静态访问: ${ext || '(none)'}`, relPosix);
        return sendJsonError(res, 403, '不允许访问该文件类型');
      }

      const publicSafeImage = PUBLIC_IMAGE_DIRS.has(subDirKey) && (isInlineImage || ext === '.bmp');
      if (!publicSafeImage) {
        if (isAdminRole(user.role)) {
          // 管理员放行
        } else {
          // 非图片目录/非图片文件：仅上传归属人本人（需真实用户 ID 匹配）或管理员可读；查不到归属 fail-closed
          let allowed = false;
          if (user.id != null && Number(user.id) > 0) {
            const owner = await lookupFileOwnership({ db, baseDir, subDir: subDirRaw, filename });
            if (owner && isOwnershipMatch(user, owner)) allowed = true;
          }
          if (!allowed) {
            await audit(req, user, 'file_static_denied', 403, '非所属用户或无权限访问该目录文件', relPosix);
            return sendJsonError(res, 403, '无权访问该文件');
          }
        }
      } else if (principal.via === 'st') {
        // 有效 st 为服务端 HMAC 签发的路径绑定短期能力令牌（TTL ≤300s），仅可读取其绑定路径的安全图片
      } else if (!isAdminRole(user.role)) {
        // 普通 Bearer JWT 用户读取 images/hazards 安全图片：上传归属 + 业务记录引用 + 对应业务/乡镇权限三者缺一不可
        let allowed = false;
        if (user.id != null && Number(user.id) > 0 && db && typeof db.query === 'function') {
          const owner = await lookupFileOwnership({ db, baseDir, subDir: subDirRaw, filename });
          if (owner) {
            const refs = await findBusinessRefsForUpload(db, subDirKey, filename);
            for (const ref of refs) {
              const ok = await canViewBoundBusiness({
                db,
                user,
                employeeId: user.employeeId,
                row: {
                  biz_type: ref.bizType,
                  biz_id: ref.record.id,
                  uploader_user_id: owner.userId != null ? Number(owner.userId) : null,
                  status: 'bound',
                },
              });
              if (ok) {
                allowed = true;
                break;
              }
            }
          }
        }
        if (!allowed) {
          await audit(req, user, 'file_static_denied', 403, '静态业务图片缺少归属、未绑定业务记录或无对应业务/乡镇权限', relPosix);
          return sendJsonError(res, 403, '无权访问该文件');
        }
      }

      // 4) 存在性与真实路径（防符号链接逃逸）检查
      let stat;
      let realTarget;
      try {
        stat = await fs.promises.stat(absPath);
        if (!stat.isFile()) {
          await audit(req, user, 'file_static_denied', 403, '目标不是普通文件', relPosix);
          return sendJsonError(res, 403, '禁止访问目录或非普通文件');
        }
        realTarget = fs.realpathSync(absPath);
        const realBase = fs.realpathSync(baseDir);
        if (!isPathInside(realBase, realTarget)) {
          await audit(req, user, 'file_static_denied', 403, '符号链接越界', relPosix);
          return sendJsonError(res, 403, '非法文件路径');
        }
      } catch (e) {
        if (e && e.code === 'ENOENT') {
          return sendJsonError(res, 404, '文件不存在');
        }
        await audit(req, user, 'file_static_denied', 403, '文件状态检查失败', relPosix);
        return sendJsonError(res, 403, '无法访问该文件');
      }

      // 5) 安全响应头与文件流输出
      const inlineAllowed = publicSafeImage && isInlineImage;
      const contentType = inlineAllowed ? INLINE_IMAGE_MIMES[ext] : ATTACHMENT_MIMES[ext];
      const disposition = inlineAllowed ? 'inline' : 'attachment';

      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Disposition', buildContentDisposition(disposition, filename));
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
      res.setHeader('Cache-Control', 'private, max-age=60');
      res.setHeader('Content-Length', stat.size);
      res.status(200);

      await audit(req, user, 'file_static_read', 200, principal.via, relPosix);

      if (req.method === 'HEAD') {
        return res.end();
      }

      const stream = fs.createReadStream(realTarget);
      stream.on('error', (err) => {
        console.error('[UploadsStatic] 文件流读取失败:', err && err.message);
        if (!res.headersSent) {
          res.status(500).end();
        } else {
          res.destroy();
        }
      });
      stream.pipe(res);
      return undefined;
    }).catch((err) => {
      console.error('[UploadsStatic] 中间件异常:', err && err.message);
      if (!res.headersSent) {
        res.status(500).json({ success: false, code: 500, message: '服务器内部错误' });
      }
    });
  };

  // 返回单元素中间件数组：Express app.use('/uploads', arr) 会自动扁平化，
  // 同时兼容 app.use('/uploads', ...createProtectedUploadsStatic({...})) 展开写法。
  return [middleware];
}

module.exports = {
  createProtectedUploadsStatic,
  createProtectedUploadsStaticMiddleware: createProtectedUploadsStatic,
  signUploadPathToken,
  verifyUploadPathToken,
  findBusinessRefsForUpload,
  buildBusinessRefQuery,
  REF_SOURCE_MAP,
  REFERENCE_COLUMN_WHITELIST,
  ADMIN_ROLES,
};
