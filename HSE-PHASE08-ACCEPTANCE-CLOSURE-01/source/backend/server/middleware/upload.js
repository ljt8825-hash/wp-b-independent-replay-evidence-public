const multer = require('multer');
const path = require('path');
const fs = require('fs');

// ========= 基础常量与大小上限 =========
const MB = 1024 * 1024;
const IMAGE_MAX_SIZE = 5 * MB;      // 图片单文件上限 5MB
const DOCUMENT_MAX_SIZE = 20 * MB;  // 文档/Excel 单文件上限 20MB
const SERVER_ROOT = path.resolve(__dirname, '..');
const DEFAULT_UPLOAD_BASE = path.resolve(SERVER_ROOT, process.env.UPLOAD_DIR || './uploads');

const SAFE_SUBDIR_RE = /^[A-Za-z0-9_-]{1,32}$/;

// 扩展名与允许的 MIME 映射（三方一致校验：扩展名 + MIME + 魔数）
// 办公文档/CSV 允许 application/octet-stream（部分浏览器/客户端对二进制 Office 文件使用通用 MIME），
// 图片与 PDF 严格要求对应 MIME（调用方显式给出 mimetype 时）。
const EXT_MIME_MAP = Object.freeze({
  '.jpg': ['image/jpeg', 'image/jpg'],
  '.jpeg': ['image/jpeg', 'image/jpg'],
  '.png': ['image/png'],
  '.gif': ['image/gif'],
  '.webp': ['image/webp'],
  '.bmp': ['image/bmp', 'image/x-ms-bmp'],
  '.pdf': ['application/pdf'],
  '.doc': ['application/msword', 'application/octet-stream'],
  '.docx': ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/octet-stream'],
  '.xls': ['application/vnd.ms-excel', 'application/octet-stream'],
  '.xlsx': ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'application/octet-stream'],
  '.xlsm': ['application/vnd.ms-excel.sheet.macroEnabled.12', 'application/octet-stream'],
  '.csv': ['text/csv', 'application/csv', 'text/plain', 'application/vnd.ms-excel', 'application/octet-stream'],
  '.txt': ['text/plain', 'application/octet-stream']
});

// ========= 文件名编码修复 =========
// multer 在 Windows 环境下对非 ASCII 文件名可能返回 Latin-1 编码的字节串，需转为 UTF-8
function fixFilenameEncoding(name) {
  if (!name) return name;
  if (typeof name !== 'string') return name;
  try {
    if (/[\u4e00-\u9fff\u3400-\u4dbf]/.test(name)) return name;
    const hasLatin1Extended = /[\u00c0-\u00ff]/.test(name);
    if (hasLatin1Extended) {
      const buf = Buffer.from(name, 'latin1');
      const utf8 = buf.toString('utf8');
      if (/[\u4e00-\u9fff\u3400-\u4dbf]/.test(utf8)) return utf8;
      if (/[\u00c0-\u00ff]{2,}/.test(name)) return utf8;
    }
  } catch(e) {}
  return name;
}

// ========= 上传后文件名编码修复中间件 =========
// 在 multer 处理完成后，自动修复 req.file / req.files 中的 originalname
const fixUploadFilenames = (req, res, next) => {
  try {
    if (req.file && req.file.originalname) {
      req.file.originalname = fixFilenameEncoding(req.file.originalname);
    }
    if (req.files) {
      if (Array.isArray(req.files)) {
        req.files.forEach(f => {
          if (f.originalname) f.originalname = fixFilenameEncoding(f.originalname);
        });
      } else if (typeof req.files === 'object') {
        Object.values(req.files).forEach(arr => {
          if (Array.isArray(arr)) {
            arr.forEach(f => {
              if (f.originalname) f.originalname = fixFilenameEncoding(f.originalname);
            });
          }
        });
      }
    }
  } catch(e) {
    console.warn('[Upload] 文件名编码修复失败:', e.message);
  }
  next();
};

// ========= 文件魔术字节签名（防伪造文件类型）=========
const IMAGE_SIGNATURES = [
  { ext: '.jpg', offset: 0, signature: [0xFF, 0xD8, 0xFF] },
  { ext: '.jpeg', offset: 0, signature: [0xFF, 0xD8, 0xFF] },
  { ext: '.png', offset: 0, signature: [0x89, 0x50, 0x4E, 0x47] },
  { ext: '.gif', offset: 0, signature: [0x47, 0x49, 0x46, 0x38] },
  { ext: '.webp', offset: 8, signature: [0x57, 0x45, 0x42, 0x50] },
  { ext: '.bmp', offset: 0, signature: [0x42, 0x4D] }
];
const PDF_SIGNATURES = [
  { ext: '.pdf', offset: 0, signature: [0x25, 0x50, 0x44, 0x46] } // %PDF
];
const WORD_ONLY_SIGNATURES = [
  { ext: '.docx', offset: 0, signature: [0x50, 0x4B, 0x03, 0x04] },
  { ext: '.doc', offset: 0, signature: [0xD0, 0xCF, 0x11, 0xE0] }
];
const EXCEL_SIGNATURES = [
  { ext: '.xlsx', offset: 0, signature: [0x50, 0x4B, 0x03, 0x04] }, // ZIP (OOXML)
  { ext: '.xlsm', offset: 0, signature: [0x50, 0x4B, 0x03, 0x04] }, // ZIP (OOXML macro)
  { ext: '.xls', offset: 0, signature: [0xD0, 0xCF, 0x11, 0xE0] }    // OLE2
];

const FILE_SIGNATURES = {
  image: IMAGE_SIGNATURES,
  pdf: PDF_SIGNATURES,
  excel: EXCEL_SIGNATURES,
  // word 兼容包含 .pdf：历史部分调用以 'word' 校验混合文档上传，避免误杀合法 PDF
  word: [...WORD_ONLY_SIGNATURES, ...PDF_SIGNATURES],
  // document 综合文档类型（.pdf / .doc / .docx），修复 /upload/document 对 pdf 误杀
  document: [...PDF_SIGNATURES, ...WORD_ONLY_SIGNATURES],
  // insurance 保险附件（pdf/jpg/jpeg/png/xlsx/xls）显式签名定义，不再空表放行
  insurance: [
    ...PDF_SIGNATURES,
    ...IMAGE_SIGNATURES.filter((s) => ['.jpg', '.jpeg', '.png'].includes(s.ext)),
    ...EXCEL_SIGNATURES.filter((s) => ['.xlsx', '.xls'].includes(s.ext))
  ]
};

const TEXT_EXTS = new Set(['.csv', '.txt']);
const TEXT_CAPABLE_GROUPS = new Set(['all', 'excel']);
const ALL_BINARY_SIGNATURES = [
  ...IMAGE_SIGNATURES,
  ...PDF_SIGNATURES,
  ...EXCEL_SIGNATURES,
  ...WORD_ONLY_SIGNATURES
];

function normalizeExt(extOrName) {
  const s = String(extOrName || '').trim();
  if (/^\.[A-Za-z0-9]+$/.test(s)) return s.toLowerCase();
  return path.extname(s).toLowerCase();
}

function getAllowedExtsForType(expectedType) {
  const key = (typeof expectedType === 'string' && expectedType.trim()) ? expectedType.trim() : 'all';
  if (key === 'all') {
    const exts = new Set(ALL_BINARY_SIGNATURES.map((s) => s.ext));
    TEXT_EXTS.forEach((e) => exts.add(e));
    return exts;
  }
  const typeCfg = UPLOAD_CONFIG.types[key];
  const sigs = FILE_SIGNATURES[key];
  if (!typeCfg && !sigs) return new Set(); // 未知校验类型 fail-closed
  const exts = new Set();
  if (sigs) sigs.forEach((s) => exts.add(s.ext));
  if (typeCfg && Array.isArray(typeCfg.exts)) {
    typeCfg.exts.forEach((e) => {
      if (TEXT_EXTS.has(e) ? TEXT_CAPABLE_GROUPS.has(key) : Boolean(sigs && sigs.some((s) => s.ext === e))) {
        exts.add(e);
      }
    });
  }
  return exts;
}

// 纯文本安全校验（CSV/TXT）：禁止 NUL 二进制字节与 HTML/Script/SVG/XML 活动标记
function validateSafeTextBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return false;
  const head = buffer.subarray(0, Math.min(buffer.length, 8192));
  if (head.includes(0x00)) return false;
  const text = head.toString('utf8').toLowerCase();
  const dangerousPatterns = [
    '<script', '<html', '<svg', '<!doctype', '<iframe', '<object', '<embed',
    '<?xml', '<link', '<meta', '<style', 'javascript:', 'vbscript:', 'onerror=', 'onload='
  ];
  return !dangerousPatterns.some((p) => text.includes(p));
}

function isMimeConsistentWithExt(ext, mimetype) {
  if (!mimetype) return true; // 未提供 MIME 时由扩展名+魔数兜底
  const norm = String(mimetype).split(';')[0].trim().toLowerCase();
  if (!norm) return true;
  const allowed = EXT_MIME_MAP[ext];
  if (!allowed) return false;
  return allowed.includes(norm);
}

function matchesAnySignature(buffer, candidates) {
  if (!Buffer.isBuffer(buffer) || !candidates || candidates.length === 0) return false;
  return candidates.some((s) => {
    const sig = s.signature;
    const offset = s.offset || 0;
    if (offset + sig.length > buffer.length) return false;
    for (let i = 0; i < sig.length; i++) {
      if (buffer[offset + i] !== sig[i]) return false;
    }
    return true;
  });
}

// 对内存 Buffer 做 扩展名 + MIME + 魔数 三重一致校验
const validateUploadedBuffer = (buffer, originalname, expectedType, mimetype) => {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return { valid: false, error: '文件内容为空或无效' };
  }
  const key = (typeof expectedType === 'string' && expectedType.trim()) ? expectedType.trim() : 'all';
  const ext = normalizeExt(originalname);
  if (!ext) {
    return { valid: false, error: '文件缺少有效扩展名' };
  }

  const allowedExts = getAllowedExtsForType(key);
  if (!allowedExts.has(ext)) {
    return { valid: false, error: `文件扩展名 ${ext} 与要求的文件类型 ${key} 不匹配` };
  }

  if (!isMimeConsistentWithExt(ext, mimetype)) {
    return { valid: false, error: `文件 MIME 类型与扩展名不一致: ${mimetype}` };
  }

  if (TEXT_EXTS.has(ext)) {
    if (!TEXT_CAPABLE_GROUPS.has(key)) {
      return { valid: false, error: `该类型不支持 ${ext} 纯文本文件` };
    }
    if (!validateSafeTextBuffer(buffer)) {
      return { valid: false, error: '文本文件包含可执行脚本或二进制内容，已拒绝' };
    }
    return { valid: true, ext };
  }

  const pool = key === 'all'
    ? ALL_BINARY_SIGNATURES
    : (FILE_SIGNATURES[key] || []);
  const candidates = pool.filter((s) => s.ext === ext);
  if (candidates.length === 0) {
    return { valid: false, error: `未定义 ${ext} 的有效文件签名` };
  }
  if (!matchesAnySignature(buffer, candidates)) {
    return { valid: false, error: `文件内容校验失败：文件可能不是有效的 ${key} (${ext}) 文件` };
  }
  return { valid: true, ext };
};

// 验证磁盘文件魔术字节（返回 boolean，供存量服务直接调用）
const validateFileSignature = (filePath, expectedType) => {
  try {
    if (!filePath || typeof filePath !== 'string') return false;
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0) return false;

    const fd = fs.openSync(filePath, 'r');
    const len = Math.min(stat.size, 8192);
    const buffer = Buffer.alloc(len);
    let bytesRead = 0;
    try {
      bytesRead = fs.readSync(fd, buffer, 0, len, 0);
    } finally {
      fs.closeSync(fd);
    }
    const head = buffer.subarray(0, bytesRead);
    // 磁盘文件此处仅按扩展名+签名组校验内容（MIME 在 validateUploadedFile 中校验）
    const ext = normalizeExt(filePath);
    const allowedExts = getAllowedExtsForType(expectedType);
    if (!allowedExts.has(ext)) return false;
    if (TEXT_EXTS.has(ext)) return validateSafeTextBuffer(head);

    const key = (typeof expectedType === 'string' && expectedType.trim()) ? expectedType.trim() : 'all';
    const pool = key === 'all' ? ALL_BINARY_SIGNATURES : (FILE_SIGNATURES[key] || []);
    return matchesAnySignature(head, pool.filter((s) => s.ext === ext));
  } catch (err) {
    console.warn('[Upload] 魔术字节校验失败:', err.message);
    return false; // 校验失败时拒绝文件
  }
};

const UPLOAD_CONFIG = {
  baseDir: DEFAULT_UPLOAD_BASE,
  maxSize: DOCUMENT_MAX_SIZE,
  types: {
    excel: {
      mimes: [
        'application/vnd.ms-excel',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'application/vnd.ms-excel.sheet.macroEnabled.12',
        // 允许浏览器基于 .csv 扩展名推断的 MIME 也能上传（实际文件内容仍由 validateUploadedFile 做文本安全检查）
        'text/csv',
        'application/csv',
        'application/octet-stream'
      ],
      exts: ['.xlsx', '.xls', '.xlsm', '.csv']
    },
    image: {
      mimes: [
        'image/jpeg',
        'image/png',
        'image/gif',
        'image/webp',
        'image/bmp'
      ],
      exts: ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp']
    },
    document: {
      mimes: [
        'application/pdf',
        'application/msword',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
      ],
      exts: ['.pdf', '.doc', '.docx']
    },
    insurance: {
      mimes: [
        'application/pdf',
        'image/jpeg',
        'image/png',
        'application/vnd.ms-excel',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      ],
      exts: ['.pdf', '.jpg', '.jpeg', '.png', '.xlsx', '.xls']
    },
    all: {
      mimes: null,
      exts: null
    }
  }
};

const ensureDir = (dir) => {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
};

// 校验服务端子目录名（防目录穿越）；只允许简单字母数字目录名
function resolveSafeSubDir(subDir = 'default') {
  const s = String(subDir == null ? '' : subDir);
  if (!SAFE_SUBDIR_RE.test(s) || s === '.' || s === '..') {
    throw new Error(`非法的上传子目录: ${s}`);
  }
  return s;
}

function resolveSafeBaseDir(baseDir) {
  const resolved = path.resolve(baseDir || UPLOAD_CONFIG.baseDir);
  return resolved;
}

const createStorage = (subDir = 'default', baseDir) => {
  const safeSub = resolveSafeSubDir(subDir);
  const root = resolveSafeBaseDir(baseDir);
  const targetDir = path.resolve(root, safeSub);
  if (path.relative(root, targetDir).startsWith('..') || path.isAbsolute(path.relative(root, targetDir))) {
    throw new Error('上传目标目录越界');
  }

  return multer.diskStorage({
    destination: (req, file, cb) => {
      // 延迟建目录：仅在真正开始写入已通过 fileFilter 的文件时创建，避免 require/校验失败产生垃圾目录
      try {
        ensureDir(targetDir);
        cb(null, targetDir);
      } catch (err) {
        cb(err);
      }
    },
    filename: (req, file, cb) => {
      const originalname = fixFilenameEncoding(file.originalname);
      const ext = path.extname(originalname).toLowerCase();
      const filename = `${Date.now()}_${Math.random().toString(36).substr(2, 9)}${ext}`;
      cb(null, filename);
    }
  });
};

const createFileFilter = (type = 'all') => {
  const hasKnownType = Object.prototype.hasOwnProperty.call(UPLOAD_CONFIG.types, type);
  const typeConfig = hasKnownType ? UPLOAD_CONFIG.types[type] : null;

  return (req, file, cb) => {
    // 未在白名单中的 type 绝不回退到 all 放行（防 /upload/multi 任意类型上传）
    if (!typeConfig) {
      return cb(new Error(`不支持的文件上传类型: ${type}`));
    }
    const originalname = fixFilenameEncoding(file.originalname);
    const ext = path.extname(originalname).toLowerCase();
    const mime = String(file.mimetype || '').split(';')[0].trim().toLowerCase();

    if (typeConfig.exts && !typeConfig.exts.includes(ext)) {
      return cb(new Error(`不支持的文件类型: ${ext}，支持的类型: ${typeConfig.exts.join(', ')}`));
    }

    if (typeConfig.mimes && !typeConfig.mimes.includes(mime)) {
      return cb(new Error(`不支持的MIME类型: ${mime}`));
    }

    // 对已显式指定 MIME 的扩展名做二次一致性约束（all 类型除外，由后续魔数/allowlist 把关）
    if (type !== 'all' && mime && !isMimeConsistentWithExt(ext, mime)) {
      return cb(new Error(`文件MIME与扩展名不一致: ${mime}`));
    }

    cb(null, true);
  };
};

// ========= 上传后校验（支持 (file, expectedType) 与 Express 中间件 (req, res, next) 两种调用）=========
const validateUploadedFile = (fileOrReq, expectedTypeOrRes, maybeNext) => {
  // Express 中间件用法（如 routes/hse-roster-import/main.js: uploadExcel.single('file'), validateUploadedFile）
  if (typeof maybeNext === 'function') {
    const req = fileOrReq;
    const res = expectedTypeOrRes;
    const files = [];
    if (req && req.file) files.push(req.file);
    if (req && Array.isArray(req.files)) files.push(...req.files);
    if (files.length === 0) return maybeNext();
    for (const f of files) {
      const ext = normalizeExt(fixFilenameEncoding(f.originalname || f.filename));
      const inferred = TEXT_EXTS.has(ext) ? 'excel' : (getExtDefaultGroup(ext) || 'excel');
      const result = validateUploadedFile(f, inferred);
      if (!result.valid) {
        return res.json({ code: -1, success: false, message: result.error, data: null });
      }
    }
    return maybeNext();
  }

  const file = fileOrReq;
  if (!file || !file.path) {
    return { valid: false, error: '缺少待校验的上传文件' };
  }

  const key = (typeof expectedTypeOrRes === 'string' && expectedTypeOrRes.trim()) ? expectedTypeOrRes.trim() : 'all';
  let buffer;
  try {
    const stat = fs.statSync(file.path);
    if (!stat.isFile() || stat.size === 0) {
      try { fs.unlinkSync(file.path); } catch (e) {}
      return { valid: false, error: '上传文件为空或不是有效文件' };
    }
    const fd = fs.openSync(file.path, 'r');
    const len = Math.min(stat.size, 8192);
    buffer = Buffer.alloc(len);
    let bytesRead = 0;
    try {
      bytesRead = fs.readSync(fd, buffer, 0, len, 0);
    } finally {
      fs.closeSync(fd);
    }
    buffer = buffer.subarray(0, bytesRead);
  } catch (err) {
    try { fs.unlinkSync(file.path); } catch (e) {}
    return { valid: false, error: `文件读取失败: ${err.message}` };
  }

  const originalname = fixFilenameEncoding(file.originalname || file.filename || file.path);
  const ext = normalizeExt(originalname || file.path);
  // 兼容通过 file.path 存储的原始扩展名（当 filename 已被重写为时间戳名时，两者扩展名一致）
  const result = validateUploadedBuffer(buffer, ext, key, file.mimetype);
  if (!result.valid) {
    // 删除已上传的无效文件（保持原有清理语义）
    try { fs.unlinkSync(file.path); } catch (e) {}
    return result;
  }
  return { valid: true };
};

function getExtDefaultGroup(ext) {
  if (FILE_SIGNATURES.image.some((s) => s.ext === ext)) return 'image';
  if (ext === '.pdf') return 'pdf';
  if (ext === '.doc' || ext === '.docx') return 'word';
  if (['.xlsx', '.xls', '.xlsm'].includes(ext)) return 'excel';
  return null;
}

const createUploader = (options = {}) => {
  const {
    type = 'all',
    subDir = 'default',
    maxSize = (type === 'image' ? IMAGE_MAX_SIZE : UPLOAD_CONFIG.maxSize),
    fieldName = 'file',
    multiple = false,
    maxCount = 10,
    baseDir
  } = options;

  // createStorage 内部严格校验 subDir，杜绝目录穿越
  const storage = createStorage(subDir, baseDir);
  const fileFilter = createFileFilter(type);

  const multerConfig = {
    storage,
    limits: { fileSize: maxSize },
    fileFilter
  };

  const upload = multer(multerConfig);

  const wrapWithFix = (middleware) => {
    return (req, res, next) => {
      middleware(req, res, (err) => {
        if (err) return next(err);
        fixUploadFilenames(req, res, next);
      });
    };
  };

  return {
    single: (field = fieldName) => wrapWithFix(upload.single(field)),
    array: (field = fieldName, count = maxCount) => wrapWithFix(upload.array(field, count)),
    fields: (fields) => wrapWithFix(upload.fields(fields)),
    any: () => wrapWithFix(upload.any()),
    _multer: upload
  };
};

const uploadExcel = createUploader({ type: 'excel', subDir: 'excel' });
const uploadImage = createUploader({ type: 'image', subDir: 'images' });
const uploadDocument = createUploader({ type: 'document', subDir: 'documents' });
const uploadInsurance = createUploader({ type: 'insurance', subDir: 'insurance' });
const uploadHazard = createUploader({ type: 'image', subDir: 'hazards' });

const getFileUrl = (req, filename, subDir = 'default') => {
  const baseUrl = `${req.protocol}://${req.get('host')}`;
  return `${baseUrl}/uploads/${subDir}/${filename}`;
};

const getFilePath = (filename, subDir = 'default', baseDir) => {
  const safeSub = resolveSafeSubDir(subDir);
  const root = resolveSafeBaseDir(baseDir);
  const name = String(filename == null ? '' : filename);
  if (!name || name !== path.basename(name) || name.includes('..') || /[\/\\\0]/.test(name)) {
    throw new Error('非法文件名');
  }
  const resolved = path.resolve(root, safeSub, name);
  if (path.dirname(resolved) !== path.resolve(root, safeSub)) {
    throw new Error('文件路径越界');
  }
  return resolved;
};

const deleteFile = (filePath) => {
  return new Promise((resolve) => {
    fs.unlink(filePath, (err) => {
      resolve(!err);
    });
  });
};

// ========= 文件上传归属登记与查询（内存 + 审计日志/业务表容错查询）=========
const LOCAL_OWNERSHIP = new Map();
const MAX_LOCAL_OWNERSHIP_ENTRIES = 50000;

function ownershipKey(baseDir, subDir, filename) {
  return `${resolveSafeBaseDir(baseDir)}|${subDir}|${filename}`;
}

function recordLocalOwnership({ baseDir, subDir, filename, user } = {}) {
  if (!subDir || !filename) return;
  const key = ownershipKey(baseDir, subDir, filename);
  if (LOCAL_OWNERSHIP.size >= MAX_LOCAL_OWNERSHIP_ENTRIES) {
    const oldest = LOCAL_OWNERSHIP.keys().next().value;
    LOCAL_OWNERSHIP.delete(oldest);
  }
  const uid = user && user.id != null && Number.isFinite(Number(user.id)) ? Number(user.id) : null;
  LOCAL_OWNERSHIP.set(key, {
    userId: uid,
    username: user && user.username != null ? String(user.username) : null,
    subDir,
    filename,
    createdAt: Date.now()
  });
}

function getLocalOwnership(baseDir, subDir, filename) {
  return LOCAL_OWNERSHIP.get(ownershipKey(baseDir, subDir, filename)) || null;
}

function removeLocalOwnership(baseDir, subDir, filename) {
  LOCAL_OWNERSHIP.delete(ownershipKey(baseDir, subDir, filename));
}

function getDefaultPool() {
  try {
    return require('../config/db').pool;
  } catch (err) {
    return null;
  }
}

// 归属查询：优先本进程登记，其次 sys_operation_log（服务端写入的 file_upload 审计）、document_files、file_records
// 任何 DB 查询异常都容错返回 null（由调用方 fail-closed 决定权限），绝不抛异常中断主流程。
async function lookupFileOwnership({ db, baseDir, subDir, filename } = {}) {
  const local = getLocalOwnership(baseDir, subDir, filename);
  if (local) return { ...local, source: 'local' };

  const executor = db || getDefaultPool();
  if (!executor || typeof executor.query !== 'function') return null;

  // 1) 本模块上传时写入的审计日志（user_id 来自服务端 req.user.id，可信）
  try {
    const r = await executor.query(
      `SELECT user_id, username FROM sys_operation_log
       WHERE module = $1 AND action = $2 AND detail->>'subDir' = $3 AND detail->>'filename' = $4
       ORDER BY id DESC LIMIT 1`,
      ['files', 'file_upload', subDir, filename]
    );
    const row = r && r.rows && r.rows[0];
    if (row && row.user_id != null && Number.isFinite(Number(row.user_id))) {
      return {
        userId: Number(row.user_id),
        username: row.username != null ? String(row.username) : null,
        subDir,
        filename,
        source: 'audit'
      };
    }
  } catch (err) {
    // 表结构差异或 mock 异常：继续尝试其他来源
  }

  // 2) document_files（storage_name + uploaded_by 存 username）
  try {
    const r = await executor.query(
      'SELECT storage_name, uploaded_by FROM document_files WHERE storage_name = $1 LIMIT 1',
      [filename]
    );
    const row = r && r.rows && r.rows[0];
    if (row && row.uploaded_by != null && String(row.uploaded_by).trim() !== '') {
      return {
        userId: null,
        username: String(row.uploaded_by),
        subDir,
        filename,
        source: 'document_files'
      };
    }
  } catch (err) {
    // ignore，继续
  }

  // 3) file_records（仅采信 filepath 明确位于对应子目录下的记录，防 Excel 导入记录混淆）
  try {
    const r = await executor.query(
      'SELECT user_id, uploaded_by, filename, filepath FROM file_records WHERE filename = $1 LIMIT 5',
      [filename]
    );
    const rows = (r && r.rows) || [];
    const suffix = `${subDir}/${filename}`;
    for (const row of rows) {
      const fp = String(row.filepath || '').replace(/\\/g, '/');
      if (!fp.endsWith(`/${suffix}`) && fp !== suffix) continue;
      const uid = row.user_id != null && row.user_id !== '' && Number.isFinite(Number(row.user_id)) ? Number(row.user_id) : null;
      const uname = row.uploaded_by != null && String(row.uploaded_by).trim() !== '' ? String(row.uploaded_by) : null;
      if (uid != null || uname != null) {
        return { userId: uid, username: uname, subDir, filename, source: 'file_records' };
      }
    }
  } catch (err) {
    // ignore
  }

  return null;
}

// 统一文件操作审计写入 sys_operation_log（失败仅 console.error，不阻断主流程）
async function writeFileAuditLog(db, { user, action, description, statusCode = 200, detail, req, module = 'files' } = {}) {
  const executor = db || getDefaultPool();
  const userId = user && user.id != null && Number.isFinite(Number(user.id)) ? Number(user.id) : 0;
  const username = String((user && user.username) || 'anonymous').slice(0, 100);
  const safeAction = String(action || 'unknown').slice(0, 50);
  const safeDesc = String(description || '').slice(0, 1000);
  const ip = req ? String(req.ip || (req.socket && req.socket.remoteAddress) || '').slice(0, 50) : '';
  const detailStr = JSON.stringify(detail && typeof detail === 'object' ? detail : {});

  if (!executor || typeof executor.query !== 'function') return false;
  try {
    await executor.query(
      `INSERT INTO sys_operation_log
        (user_id, username, action, module, description, ip_address, status_code, detail, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, NOW())`,
      [userId, username, safeAction, String(module || 'files').slice(0, 100), safeDesc, ip || null, statusCode, detailStr]
    );
    return true;
  } catch (err) {
    console.error('[Files][Audit] sys_operation_log 审计写入失败:', err && err.message);
    return false;
  }
}

function isOwnershipMatch(user, owner) {
  if (!user || !owner) return false;
  const uid = user.id != null && Number.isFinite(Number(user.id)) ? Number(user.id) : null;
  if (uid != null && owner.userId != null && Number(owner.userId) === uid) return true;
  if (owner.username && user.username && String(owner.username) === String(user.username)) {
    // username 匹配仅在 owner 无明确 userId 时作为兜底，或两者同时匹配
    return owner.userId == null || (uid != null && Number(owner.userId) === uid);
  }
  return false;
}

module.exports = {
  UPLOAD_CONFIG,
  IMAGE_MAX_SIZE,
  DOCUMENT_MAX_SIZE,
  EXT_MIME_MAP,
  createUploader,
  createFileFilter,
  uploadExcel,
  uploadImage,
  uploadDocument,
  uploadInsurance,
  uploadHazard,
  getFileUrl,
  getFilePath,
  deleteFile,
  validateUploadedFile,
  validateUploadedBuffer,
  validateFileSignature,
  isMimeConsistentWithExt,
  ensureDir,
  fixFilenameEncoding,
  fixUploadFilenames,
  recordLocalOwnership,
  getLocalOwnership,
  removeLocalOwnership,
  lookupFileOwnership,
  writeFileAuditLog,
  isOwnershipMatch
};
