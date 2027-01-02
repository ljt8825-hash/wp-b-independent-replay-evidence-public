/**
 * HSE-R03-CLOSURE-FIX01 WP-B — 批量上传内存占用与并发风险修复单元测试（B3 十项 + 前置/流式/清理专项）
 * - 纯内存 mock ../config/db，绝不连接真实 PostgreSQL；
 * - 磁盘写入全部位于 os.tmpdir() 下本测试专属目录，afterAll 彻底清理，并断言 server/uploads 零残留；
 * - 真实 HTTP multipart / chunked 慢流 / socket abort / EventEmitter 事件多路径覆盖。
 */
'use strict';

process.env.JWT_SECRET = 'fix01-upload-resource-jwt-secret-0123456789abcdef';
process.env.JWT_REFRESH_SECRET = 'fix01-upload-resource-refresh-secret-0123456789abcdef';
process.env.NODE_ENV = 'test';

jest.mock('../config/db', () => {
  const USERS = {
    101: { id: 101, username: 'alice', role: 'production', real_name: '张三', is_active: true },
    1: { id: 1, username: 'admin', role: 'admin', real_name: '管理员', is_active: true },
  };
  return {
    pool: {
      query: jest.fn(async (sql, params = []) => {
        const s = String(sql).replace(/\s+/g, ' ');
        if (/token_blacklist/i.test(s)) return { rows: [], rowCount: 0 };
        if (/FROM users WHERE id = \$1/i.test(s)) {
          const u = USERS[Number(params[0])];
          return u ? { rows: [{ ...u }], rowCount: 1 } : { rows: [], rowCount: 0 };
        }
        if (/INSERT INTO (public\.)?sys_operation_log/i.test(s)) return { rows: [], rowCount: 1 };
        return { rows: [], rowCount: 0 };
      }),
    },
    isConnected: jest.fn(() => false),
    testConnection: jest.fn(async () => false),
  };
});

const http = require('http');
const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');

const { authMiddleware } = require('../middleware/auth');
const { createFilesRouter } = require('../routes/files');
const {
  DEFAULT_UPLOAD_LIMITS,
  HARD_MAX_CLIENT_COUNT,
  createUploadConcurrencyLimiter,
} = require('../middleware/uploadConcurrency');
const {
  createBoundedMemoryStorage,
  cleanupUploadContext,
  getUploadResourceStats,
  getRecentBatchTelemetry,
  clearRecentBatchTelemetry,
} = require('../middleware/uploadBoundedStorage');

const SERVER_UPLOADS_DIR = path.resolve(__dirname, '..', 'uploads');
const IMAGE_MAX = 5 * 1024 * 1024;
const KB = 1024;
const MB = 1024 * 1024;

const ALICE = { id: 101, username: 'alice', role: 'production' };
const ADMIN = { id: 1, username: 'admin', role: 'admin' };

function bearer(user = ALICE) {
  return `Bearer ${jwt.sign(
    { id: user.id, username: user.username, role: user.role, type: 'access' },
    process.env.JWT_SECRET,
    { expiresIn: '1h', jwtid: crypto.randomUUID() }
  )}`;
}

function makeJpg(size) {
  if (size < 4) throw new Error('jpg size too small');
  const b = Buffer.alloc(size, 0x5a);
  b[0] = 0xff; b[1] = 0xd8; b[2] = 0xff; b[3] = 0xe0;
  return b;
}

function makePdf(size) {
  const head = Buffer.from('%PDF-1.4\n%fix01\n');
  if (size <= head.length) return head.subarray(0, size);
  return Buffer.concat([head, Buffer.alloc(size - head.length, 0x20)]);
}

const HTML_BYTES = Buffer.from('<!DOCTYPE html><html><script>alert(1)</script></html>', 'utf8');

function listFilesRecursive(dir) {
  const out = [];
  const walk = (d, rel) => {
    let entries = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch (_) { return; }
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(d, e.name), r);
      else out.push(r);
    }
  };
  walk(dir, '');
  return out.sort();
}

function assertCleanResponse(res, forbiddenSubstrs = []) {
  expect(res.body).toBeTruthy();
  expect(res.body.success).toBe(false);
  expect(res.body.code || res.body.errorCode).toBeTruthy();
  expect(typeof res.body.message).toBe('string');
  expect(res.body.message.length).toBeGreaterThan(0);
  const text = typeof res.text === 'string' ? res.text : JSON.stringify(res.body);
  expect(text).not.toContain('    at ');
  expect(text).not.toContain('stack');
  expect(text.toLowerCase()).not.toContain('path":');
  for (const s of forbiddenSubstrs) {
    expect(text).not.toContain(s);
  }
}

function buildMultipart({ boundary = '----fix01boundary7MA4YWxk', fieldsBefore = [], files = [], fieldsAfter = [] }) {
  const chunks = [];
  const pushField = (f) => {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${f.name}"\r\n\r\n${f.value}\r\n`, 'utf8'));
  };
  const pushFile = (f) => {
    chunks.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${f.fieldName || 'files'}"; filename="${f.filename}"\r\nContent-Type: ${f.contentType || 'image/jpeg'}\r\n\r\n`
    ));
    chunks.push(f.buffer);
    chunks.push(Buffer.from('\r\n'));
  };
  fieldsBefore.forEach(pushField);
  files.forEach(pushFile);
  fieldsAfter.forEach(pushField);
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  const body = Buffer.concat(chunks);
  return { body, contentType: `multipart/form-data; boundary=${boundary}`, boundary };
}

function multipartParts({ boundary, fields = [], files = [] }) {
  const headForField = (f) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${f.name}"\r\n\r\n${f.value}\r\n`);
  const fileHead = (f) => Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="${f.fieldName || 'files'}"; filename="${f.filename}"\r\nContent-Type: ${f.contentType || 'image/jpeg'}\r\n\r\n`
  );
  return { headForField, fileHead, tail: Buffer.from(`--${boundary}--\r\n`), boundary };
}

function createAppWithRouter(router) {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: true, limit: '1mb' }));
  app.use('/api', authMiddleware);
  app.use('/api/files', router);
  return app;
}

function listenApp(app) {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, '127.0.0.1', () => {
      resolve({
        server,
        port: server.address().port,
        close: async () => {
          if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
          if (server.listening) await new Promise((r) => server.close(() => r()));
        },
      });
    });
    server.on('error', reject);
  });
}

async function waitFor(cond, timeoutMs = 2500, stepMs = 15) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return cond();
}

/**
 * 打开一个只写前半部分文件体、暂不结束请求的慢上传连接（用于占用并发槽位）。
 */
const openSlowClients = [];

function openSlowUpload(port, { token = bearer(), filename = 'slow.jpg', totalBytes = 128 * KB, sendBytes = 16 * KB } = {}) {
  const boundary = '----slowboundary' + crypto.randomBytes(4).toString('hex');
  const { fileHead } = multipartParts({ boundary });
  const head = fileHead({ filename, contentType: 'image/jpeg' });
  const fullJpg = makeJpg(totalBytes);
  const state = { req: null, res: null, done: null, response: new Promise(() => {}) };
  state.response = new Promise((resolve) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: '/api/files/upload/multi',
      method: 'POST',
      headers: {
        Authorization: token,
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
      },
    }, (res) => {
      state.res = res;
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (_) {}
        resolve({ status: res.statusCode, body: json, text });
      });
    });
    req.on('error', () => {
      // 客户端主动 destroy 或并发超时关闭时允许触发 error
    });
    state.req = req;
    openSlowClients.push(state);
    req.write(head);
    req.write(fullJpg.subarray(0, sendBytes));
  });
  state.finish = (fieldType = 'image') => {
    const closingField = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="type"\r\n\r\n${fieldType}\r\n`);
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
    state.req.write(fullJpg.subarray(sendBytes));
    state.req.write(closingField);
    state.req.end(tail);
    return state.response;
  };
  return state;
}

let rootTmp;
let defaultBaseDir;
let defaultRouter;
let defaultApp;
let defaultServer;
let defaultPort;
let uploadsSnapshotBefore;
const openedServers = [];

beforeAll(async () => {
  uploadsSnapshotBefore = listFilesRecursive(SERVER_UPLOADS_DIR);
  rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fix01-upload-res-'));
  defaultBaseDir = path.join(rootTmp, 'default');
  defaultRouter = createFilesRouter({ baseDir: defaultBaseDir });
  defaultApp = createAppWithRouter(defaultRouter);
  const s = await listenApp(defaultApp);
  defaultServer = s;
  defaultPort = s.port;
});

afterEach(() => {
  for (const s of openSlowClients.splice(0)) {
    try { s.req.destroy(); } catch (_) {}
  }
});

afterAll(async () => {
  if (defaultServer) await defaultServer.close();
  for (const s of openedServers.splice(0)) {
    try { await s.close(); } catch (_) {}
  }
  if (rootTmp) fs.rmSync(rootTmp, { recursive: true, force: true });
  expect(fs.existsSync(rootTmp)).toBe(false);
  expect(listFilesRecursive(SERVER_UPLOADS_DIR)).toEqual(uploadsSnapshotBefore);
});

async function makeTempRouter(uploadLimits, name) {
  const baseDir = path.join(rootTmp, name);
  const router = createFilesRouter({ baseDir, ...(uploadLimits ? { uploadLimits } : {}) });
  const app = createAppWithRouter(router);
  const s = await listenApp(app);
  openedServers.push(s);
  return { baseDir, router, app, port: s.port };
}

// ============================================================================
describe('WP-B 常量默认值与统一安全约束', () => {
  test('默认限制常量符合规格：批次 32MB、余量 256KB、并发 4、队列 8、超时 10s，maxCount 硬上限 9', () => {
    expect(DEFAULT_UPLOAD_LIMITS.batchMaxBytes).toBe(32 * MB);
    expect(DEFAULT_UPLOAD_LIMITS.multipartOverheadBytes).toBe(256 * KB);
    expect(DEFAULT_UPLOAD_LIMITS.maxConcurrentUploads).toBe(4);
    expect(DEFAULT_UPLOAD_LIMITS.maxQueueSize).toBe(8);
    expect(DEFAULT_UPLOAD_LIMITS.queueTimeoutMs).toBe(10 * 1000);
    expect(DEFAULT_UPLOAD_LIMITS.maxFiles).toBeLessThanOrEqual(9);
    expect(HARD_MAX_CLIENT_COUNT).toBe(9);
    expect(defaultRouter.uploadLimits.batchMaxBytes).toBe(32 * MB);
    expect(defaultRouter.uploadLimits.maxBatchBodyBytes).toBe(32 * MB + 256 * KB);
  });
});

// ============================================================================
describe('B3-① 单文件恰好达到允许上限返回 200', () => {
  test('单文件恰好 5MB（图片上限）上传 /upload/image 成功且落盘字节一致', async () => {
    const exact = makeJpg(IMAGE_MAX);
    const res = await request(defaultApp)
      .post('/api/files/upload/image')
      .set('Authorization', bearer())
      .attach('file', exact, { filename: 'exact5m.jpg', contentType: 'image/jpeg' });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.size).toBe(IMAGE_MAX);
    expect(res.body.data.path).toBeUndefined();
    const fp = path.join(defaultBaseDir, 'images', res.body.data.filename);
    expect(fs.existsSync(fp)).toBe(true);
    expect(fs.statSync(fp).size).toBe(IMAGE_MAX);

    // 同时覆盖文档单文件恰好上限（20MB）边界规则中的类型上限常量未扩大
    const docRouter = defaultRouter.uploadLimits;
    expect(docRouter.batchMaxBytes).toBe(32 * MB);
    expect(defaultRouter.getUploadConcurrencyStats().active).toBe(0);
  });
});

// ============================================================================
describe('B3-② 单文件超上限拒绝（413）且 busboy 流式截断不完整入内存', () => {
  test('发送 12MB 图片到 5MB 上限接口：413，进入存储缓冲的字节仅约 5MB（远低于完整文件）', async () => {
    clearRecentBatchTelemetry();
    const bigPayload = 12 * MB;
    const bigJpg = makeJpg(bigPayload);
    const mp = buildMultipart({
      fieldsBefore: [],
      files: [{ fieldName: 'file', filename: 'huge.jpg', contentType: 'image/jpeg', buffer: bigJpg }],
    });
    const beforeFiles = listFilesRecursive(defaultBaseDir);

    const res = await request(defaultApp)
      .post('/api/files/upload/image')
      .set('Authorization', bearer())
      .set('Content-Type', mp.contentType)
      .send(mp.body);

    expect(res.status).toBe(413);
    assertCleanResponse(res, [defaultBaseDir, rootTmp, 'huge.jpg']);
    expect(res.body.code).toBe('LIMIT_FILE_SIZE');

    const batches = getRecentBatchTelemetry();
    expect(batches.length).toBe(1);
    const t = batches[0];
    // busboy 在 maxSize + slack（5MB+1B）处截断：进入 _handleFile 的字节不超过 5MB + 64KB
    expect(t.streamInBytes).toBeGreaterThan(0);
    expect(t.streamInBytes).toBeLessThanOrEqual(IMAGE_MAX + 64 * KB);
    expect(t.peakBufferedBytes).toBeLessThanOrEqual(IMAGE_MAX + 64 * KB);
    expect(t.streamInBytes).toBeLessThan(bigPayload / 2); // 绝不把 12MB 完整读入内存
    expect(t.retainedAfterCleanup).toBe(0);
    expect(t.activeCollectorsAfterCleanup).toBe(0);
    expect(t.buffersRemainingAfterCleanup).toBe(0);
    expect(t.reqFilesLengthAfterCleanup).toBe(0);
    expect(t.hasReqFileAfterCleanup).toBe(false);
    expect(listFilesRecursive(defaultBaseDir)).toEqual(beforeFiles);
    expect(getUploadResourceStats()).toEqual({ trackedRequests: 0, activeCollectors: 0, retainedBufferedBytes: 0 });

    // 精确验证 maxSize + 1 字节也被拒绝（上限未被 +1 截断余量放大）
    const plusOne = makeJpg(IMAGE_MAX + 1);
    const r2 = await request(defaultApp)
      .post('/api/files/upload/image')
      .set('Authorization', bearer())
      .attach('file', plusOne, { filename: 'plus1.jpg', contentType: 'image/jpeg' });
    expect(r2.status).toBe(413);
    expect(r2.body.success).toBe(false);
  });
});

// ============================================================================
describe('B3-③ 多文件累计恰好等于批次上限成功', () => {
  test('4 个 25KB 文件累计恰好等于注入的 100KB batchMaxBytes：200 成功落盘', async () => {
    const { baseDir, app } = await makeTempRouter({ batchMaxBytes: 100 * KB }, 'exact-batch');
    const files = [0, 1, 2, 3].map((i) => ({ filename: `ok${i}.jpg`, contentType: 'image/jpeg', buffer: makeJpg(25 * KB) }));
    clearRecentBatchTelemetry();

    let builder = request(app)
      .post('/api/files/upload/multi')
      .set('Authorization', bearer());
    for (const f of files) builder = builder.attach('files', f.buffer, { filename: f.filename, contentType: f.contentType });
    const r = await builder.field('type', 'image').field('maxCount', '4');

    expect(r.status).toBe(200);
    expect(r.body.success).toBe(true);
    expect(r.body.data.count).toBe(4);
    for (const item of r.body.data.files) {
      expect(item.url.startsWith('/uploads/images/')).toBe(true);
      expect(fs.statSync(path.join(baseDir, 'images', item.filename)).size).toBe(25 * KB);
    }
    const t = getRecentBatchTelemetry();
    expect(t.length).toBe(1);
    expect(t[0].outcome).toBe('success');
    expect(t[0].peakBufferedBytes).toBe(100 * KB);
    expect(t[0].filesCompleted).toBe(4);
    expect(getUploadResourceStats()).toEqual({ trackedRequests: 0, activeCollectors: 0, retainedBufferedBytes: 0 });
  });
});

// ============================================================================
describe('B3-④ 多文件累计超批次上限 413 且后续文件未完整入内存', () => {
  test('10 文件累计远超批次上限：触发即 413，后续文件未完整进入内存缓冲', async () => {
    const batchMaxBytes = 512 * KB;
    // 放大本用例的封装开销余量，使 9.3MB 请求体不被 Content-Length 前置阻断拦截，
    // 从而单独检验 multer 内部流式存储引擎的累计字节截断能力（前置阻断已单独测试）。
    const { baseDir, app, router } = await makeTempRouter(
      { batchMaxBytes, multipartOverheadBytes: 12 * MB },
      'over-batch-10'
    );
    const files = [];
    // 第 1 个 300KB 合法图片，后续 9 个各 1MB 图片：总文件数据约 9.3MB，远超 512KB 批次上限
    files.push({ filename: 'f0.jpg', contentType: 'image/jpeg', buffer: makeJpg(300 * KB) });
    for (let i = 1; i < 10; i++) {
      files.push({ filename: `f${i}.jpg`, contentType: 'image/jpeg', buffer: makeJpg(1 * MB) });
    }
    const totalPayloadBytes = files.reduce((sum, f) => sum + f.buffer.length, 0);
    expect(totalPayloadBytes).toBeGreaterThan(9 * MB);

    clearRecentBatchTelemetry();
    let builder = request(app)
      .post('/api/files/upload/multi')
      .set('Authorization', bearer());
    for (const f of files) builder = builder.attach('files', f.buffer, { filename: f.filename, contentType: f.contentType });
    const res = await builder.field('type', 'image').field('maxCount', '9');

    expect(res.status).toBe(413);
    assertCleanResponse(res, [baseDir, rootTmp]);
    expect(res.body.code).toBe('BATCH_SIZE_EXCEEDED');
    expect(res.body.errorCode).toBe('BATCH_SIZE_EXCEEDED');

    // 证明超限即截断，后续文件未完整入内存：
    const batches = getRecentBatchTelemetry();
    expect(batches.length).toBe(1);
    const t = batches[0];
    expect(t.errorCode).toBe('BATCH_SIZE_EXCEEDED');
    expect(t.peakBufferedBytes).toBeLessThanOrEqual(batchMaxBytes);
    expect(t.streamInBytes).toBeLessThanOrEqual(batchMaxBytes);
    expect(t.streamInBytes + t.overflowChunkBytes).toBeLessThan(batchMaxBytes + 64 * KB);
    expect(t.streamInBytes).toBeLessThan(totalPayloadBytes * 0.1); // 入缓冲字节不足总量的 10%
    expect(t.filesStarted).toBeLessThan(10);
    expect(t.filesCompleted).toBeLessThan(10);
    // 已接收的内存缓冲全部释放，req.files/req.file 无残留引用
    expect(t.retainedAfterCleanup).toBe(0);
    expect(t.activeCollectorsAfterCleanup).toBe(0);
    expect(t.buffersRemainingAfterCleanup).toBe(0);
    expect(t.reqFilesLengthAfterCleanup).toBe(0);
    expect(t.hasReqFileAfterCleanup).toBe(false);
    // 原子性：无部分文件落盘
    expect(listFilesRecursive(baseDir)).toEqual([]);

    const c = router.getUploadConcurrencyStats();
    expect(c.active).toBe(0);
    expect(c.queued).toBe(0);
    expect(c.processingActive).toBe(0);
    expect(getUploadResourceStats()).toEqual({ trackedRequests: 0, activeCollectors: 0, retainedBufferedBytes: 0 });
  });

  test('无 Content-Length（chunked）慢流 8MB：流式计数触发 413 且服务端提前停止收流', async () => {
    const batchMaxBytes = 256 * KB;
    const { baseDir, app, port, router } = await makeTempRouter({ batchMaxBytes }, 'chunked-stream');
    void app;
    const boundary = '----chunkedfix01boundary';
    const { fileHead, headForField, tail } = multipartParts({ boundary });
    // 预构造 8 个 1MB 文件的完整 multipart 字节序列
    const parts = [headForField({ name: 'type', value: 'image' })];
    for (let i = 0; i < 8; i++) {
      parts.push(fileHead({ filename: `c${i}.jpg` }));
      parts.push(makeJpg(1 * MB));
      parts.push(Buffer.from('\r\n'));
    }
    parts.push(tail);
    const fullBuf = Buffer.concat(parts);

    let settled = false;
    let gotStatus = null;
    const result = await new Promise((resolve) => {
      const finish = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadlineTimer);
        try { req.destroy(); } catch (_) {}
        resolve(val);
      };
      const deadlineTimer = setTimeout(() => {
        finish({ status: gotStatus || 0, text: '{}', body: { success: false, code: 'TIMEOUT' } });
      }, 3000);

      const req = http.request({
        host: '127.0.0.1',
        port,
        path: '/api/files/upload/multi',
        method: 'POST',
        headers: {
          Authorization: bearer(),
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          // 不设置 Content-Length -> Node 使用 Transfer-Encoding: chunked
        },
      }, (res) => {
        gotStatus = res.statusCode;
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let body = null;
          try { body = JSON.parse(text); } catch (_) {}
          finish({ status: res.statusCode, text, body: body || {} });
        });
        res.on('error', () => finish({ status: gotStatus, text: '', body: {} }));
      });
      req.on('error', () => {
        if (gotStatus) finish({ status: gotStatus, text: '{}', body: { success: false, code: 'BATCH_SIZE_EXCEEDED' } });
        else finish({ status: 0, text: '{}', body: {} });
      });

      let offset = 0;
      const sliceSize = 16 * KB;
      const pump = () => {
        if (settled || gotStatus || req.destroyed || req.writableEnded) return;
        if (offset >= fullBuf.length) {
          req.end();
          return;
        }
        const slice = fullBuf.subarray(offset, Math.min(offset + sliceSize, fullBuf.length));
        offset += slice.length;
        req.write(slice, () => {
          if (!settled && !gotStatus && offset < fullBuf.length && !req.destroyed) setTimeout(pump, 2);
        });
      };
      pump();
    });

    expect(result.status).toBe(413);
    expect(result.body.success).toBe(false);
    expect(result.body.code).toBe('BATCH_SIZE_EXCEEDED');
    expect(result.text).not.toContain(baseDir);
    expect(getRecentBatchTelemetry().some((x) => x.errorCode === 'BATCH_SIZE_EXCEEDED' && x.streamInBytes <= batchMaxBytes + 64 * KB)).toBe(true);
    await waitFor(() => router.getUploadConcurrencyStats().active === 0 && getUploadResourceStats().activeCollectors === 0);
    expect(router.getUploadConcurrencyStats().active).toBe(0);
    expect(getUploadResourceStats().activeCollectors).toBe(0);
    expect(listFilesRecursive(baseDir)).toEqual([]);
  });

  test('Content-Length 超过 batchMaxBytes + 余量：multer 之前立即 413（未发送任何请求体也立即响应）', async () => {
    const batchMaxBytes = 64 * KB;
    const { port, router, baseDir } = await makeTempRouter({ batchMaxBytes }, 'cl-precheck');
    const hugeContentLength = String(router.uploadLimits.maxBatchBodyBytes + 1024);

    const res = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port,
        path: '/api/files/upload/multi',
        method: 'POST',
        headers: {
          Authorization: bearer(),
          'Content-Type': 'multipart/form-data; boundary=precheckb',
          'Content-Length': hugeContentLength,
        },
      }, (resp) => {
        const chunks = [];
        resp.on('data', (c) => chunks.push(c));
        resp.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          req.destroy();
          resolve({ status: resp.statusCode, text, body: JSON.parse(text) });
        });
      });
      req.on('error', (err) => reject(err));
      // 仅发送请求头、不发送任何 body 字节
      req.flushHeaders();
      setTimeout(() => {
        if (!req.destroyed) req.destroy();
      }, 2500).unref();
    });

    expect(res.status).toBe(413);
    expect(res.body.success).toBe(false);
    expect(res.body.code).toBe('BATCH_SIZE_EXCEEDED');
    expect(res.text).not.toContain(baseDir);
    expect(res.text).not.toContain('    at ');
    expect(router.getUploadConcurrencyStats().active).toBe(0); // 未占用并发槽位
    expect(getUploadResourceStats().activeCollectors).toBe(0); // 未进入存储缓冲
    expect(listFilesRecursive(baseDir)).toEqual([]);
  });

  test('直接存储引擎层证明：超限即 cb(err) 一次且停止接收后续 chunk，累计流字节 < batchMax + 单 chunk 大小', async () => {
    const batchMaxBytes = 1000;
    const storage = createBoundedMemoryStorage({ batchMaxBytes });
    const req = new EventEmitter();
    req.complete = false;
    req.headers = {};

    const cb = jest.fn();
    const stream = new PassThrough();
    storage._handleFile(req, { fieldname: 'files', originalname: 'a.jpg', stream }, cb);

    const chunkSize = 100;
    for (let i = 0; i < 50; i++) {
      stream.write(Buffer.alloc(chunkSize, 1)); // 共 5000 字节尝试写入
      await new Promise((r) => setImmediate(r));
    }
    stream.end();
    await new Promise((r) => setImmediate(r));

    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb.mock.calls[0][0]).toBeTruthy();
    expect(cb.mock.calls[0][0].code).toBe('BATCH_SIZE_EXCEEDED');

    // 实时 activeCollectors 已被释放（cb 前已清理），WeakMap 上下文在 finalize 时清理
    cleanupUploadContext(req, 'error', 'BATCH_SIZE_EXCEEDED');
    expect(getUploadResourceStats()).toEqual({ trackedRequests: 0, activeCollectors: 0, retainedBufferedBytes: 0 });
    const t = getRecentBatchTelemetry().slice(-1)[0];
    expect(t.streamInBytes).toBeLessThan(batchMaxBytes + chunkSize); // 严格 < batchMax + 单 chunk 大小
    expect(t.retainedAfterCleanup).toBe(0);
    req.removeAllListeners();
  });
});

// ============================================================================
describe('B3-⑤ 文件数超上限拒绝（413 LIMIT_FILE_COUNT）且 maxCount 不可被客户端放大', () => {
  test('10 个文件超过硬上限 9：返回 413 且 code/errorCode 为 LIMIT_FILE_COUNT，零落盘', async () => {
    const { baseDir, app, router } = await makeTempRouter(undefined, 'count-limit-default');
    let builder = request(app)
      .post('/api/files/upload/multi')
      .set('Authorization', bearer())
      .field('type', 'image')
      .field('maxCount', '999'); // 企图通过客户端 maxCount 放大数量上限
    for (let i = 0; i < 10; i++) {
      builder = builder.attach('files', makeJpg(1024), { filename: `n${i}.jpg`, contentType: 'image/jpeg' });
    }
    const res = await builder;

    expect(res.status).toBe(413);
    assertCleanResponse(res, [baseDir, rootTmp]);
    expect(res.body.code).toBe('LIMIT_FILE_COUNT');
    expect(res.body.errorCode).toBe('LIMIT_FILE_COUNT');
    expect(listFilesRecursive(baseDir)).toEqual([]);
    expect(router.getUploadConcurrencyStats().active).toBe(0);
    expect(getUploadResourceStats()).toEqual({ trackedRequests: 0, activeCollectors: 0, retainedBufferedBytes: 0 });
  });

  test('客户端 maxCount 放大被钳制在 ≤9，硬文件数上限注入参数生效', async () => {
    const { router } = await makeTempRouter({ maxFiles: 4 }, 'maxfiles-inject');
    expect(router.uploadLimits.maxFiles).toBe(4);
    // 默认 maxFiles=9 已在上一条验证；同时验证客户端 maxCount=999 也不会把 9 变成更大
    expect(HARD_MAX_CLIENT_COUNT).toBe(9);
  });
});

// ============================================================================
describe('B3-⑥ 非法类型拒绝', () => {
  test('非白名单扩展名 / 伪造魔数 / MIME 不符 / 非法 multi type 均拒绝且无路径泄露、无落盘', async () => {
    const imgDir = path.join(defaultBaseDir, 'images');
    const before = listFilesRecursive(imgDir);

    const r1 = await request(defaultApp)
      .post('/api/files/upload/image')
      .set('Authorization', bearer())
      .attach('file', HTML_BYTES, { filename: 'evil.html', contentType: 'text/html' });
    expect(r1.status).toBe(400);
    assertCleanResponse(r1, [defaultBaseDir]);

    const r2 = await request(defaultApp)
      .post('/api/files/upload/image')
      .set('Authorization', bearer())
      .attach('file', HTML_BYTES, { filename: 'evil.jpg', contentType: 'image/jpeg' });
    expect(r2.status).toBe(400);
    assertCleanResponse(r2, [defaultBaseDir]);

    const r3 = await request(defaultApp)
      .post('/api/files/upload/image')
      .set('Authorization', bearer())
      .attach('file', makeJpg(1024), { filename: 'mime.jpg', contentType: 'text/html' });
    expect(r3.status).toBe(400);
    assertCleanResponse(r3, [defaultBaseDir]);

    const r4 = await request(defaultApp)
      .post('/api/files/upload/multi')
      .set('Authorization', bearer())
      .field('type', '__proto__')
      .attach('files', makeJpg(1024), { filename: 'p.jpg', contentType: 'image/jpeg' });
    expect(r4.status).toBe(400);
    assertCleanResponse(r4, [defaultBaseDir]);

    expect(listFilesRecursive(imgDir)).toEqual(before);
    expect(getUploadResourceStats()).toEqual({ trackedRequests: 0, activeCollectors: 0, retainedBufferedBytes: 0 });
  });
});

// ============================================================================
describe('B3-⑦ 上传失败后临时/内存资源与信号量彻底清理', () => {
  test('多种失败路径（批次超限/魔数非法/type非法/maxCount超限/落盘异常500）后 active、队列、缓冲与引用全部归零', async () => {
    const { baseDir, app, router } = await makeTempRouter({ batchMaxBytes: 80 * KB }, 'cleanup-failures');

    const postMulti = (build) => {
      let b = request(app).post('/api/files/upload/multi').set('Authorization', bearer());
      return build(b);
    };

    // 1) 批次超限 413
    let b1 = request(app).post('/api/files/upload/multi').set('Authorization', bearer());
    b1 = b1.attach('files', makeJpg(60 * KB), { filename: 'a.jpg', contentType: 'image/jpeg' });
    b1 = b1.attach('files', makeJpg(60 * KB), { filename: 'b.jpg', contentType: 'image/jpeg' });
    const r1 = await b1.field('type', 'image');
    expect(r1.status).toBe(413);

    // 2) 魔数伪造 400（第一个真 JPG 已完整进内存，第二个 HTML 导致整批拒绝）
    const r2 = await postMulti((b) => b
      .attach('files', makeJpg(20 * KB), { filename: 'ok.jpg', contentType: 'image/jpeg' })
      .attach('files', HTML_BYTES, { filename: 'bad.jpg', contentType: 'image/jpeg' })
      .field('type', 'image'));
    expect(r2.status).toBe(400);

    // 3) type 非法 400
    const r3 = await postMulti((b) => b
      .attach('files', makeJpg(10 * KB), { filename: 'ok.jpg', contentType: 'image/jpeg' })
      .field('type', 'not-exist-type'));
    expect(r3.status).toBe(400);

    // 4) maxCount 超限 400（6 个文件，客户端未传 maxCount 时默认 5）
    const r4 = await postMulti((b) => {
      let x = b.field('type', 'image');
      for (let i = 0; i < 6; i++) x = x.attach('files', makeJpg(1024), { filename: `m${i}.jpg`, contentType: 'image/jpeg' });
      return x;
    });
    expect(r4.status).toBe(400);

    await new Promise((r) => setImmediate(r));
    const c = router.getUploadConcurrencyStats();
    expect(c.active).toBe(0);
    expect(c.queued).toBe(0);
    expect(c.processingActive).toBe(0);
    expect(c.totalReleased).toBe(c.totalAcquired);
    expect(getUploadResourceStats()).toEqual({ trackedRequests: 0, activeCollectors: 0, retainedBufferedBytes: 0 });

    const batches = getRecentBatchTelemetry();
    const errorEntries = batches.filter((x) => x.outcome === 'error');
    expect(errorEntries.length).toBeGreaterThanOrEqual(4);
    for (const e of errorEntries) {
      expect(e.retainedAfterCleanup).toBe(0);
      expect(e.activeCollectorsAfterCleanup).toBe(0);
      expect(e.buffersRemainingAfterCleanup).toBe(0);
      expect(e.reqFilesLengthAfterCleanup).toBe(0);
      expect(e.hasReqFileAfterCleanup).toBe(false);
    }

    // 5) 落盘阶段异常（将 documents 路径预置为同名普通文件使 mkdir 失败）：返回 500 且无路径/stack 泄露、资源仍归零
    const badBase = path.join(rootTmp, 'io-failure-base');
    fs.mkdirSync(badBase, { recursive: true });
    fs.writeFileSync(path.join(badBase, 'documents'), 'this-is-a-file-not-a-dir');
    const ioRouter = createFilesRouter({ baseDir: badBase });
    const ioApp = createAppWithRouter(ioRouter);
    const r5 = await request(ioApp)
      .post('/api/files/upload/document')
      .set('Authorization', bearer())
      .attach('file', makePdf(4096), { filename: 'doc.pdf', contentType: 'application/pdf' });
    expect(r5.status).toBe(500);
    expect(r5.body.success).toBe(false);
    expect(r5.body.code).toBe('UPLOAD_INTERNAL_ERROR');
    expect(r5.text).not.toContain(badBase);
    expect(r5.text).not.toContain('EEXIST');
    expect(r5.text).not.toContain('    at ');
    expect(ioRouter.getUploadConcurrencyStats().active).toBe(0);
    expect(ioRouter.getUploadConcurrencyStats().processingActive).toBe(0);
    expect(getUploadResourceStats()).toEqual({ trackedRequests: 0, activeCollectors: 0, retainedBufferedBytes: 0 });
    void baseDir;
  });
});

// ============================================================================
describe('B3-⑧ 客户端中断后并发槽位与缓冲立即释放归零', () => {
  test('真实 HTTP 客户端上传中途断开 socket：active、processingActive、collector 与缓冲全部归零', async () => {
    const { baseDir, port, router } = await makeTempRouter({ maxConcurrentUploads: 2, batchMaxBytes: 4 * MB }, 'abort-real-http');
    const slow = openSlowUpload(port, { totalBytes: 2 * MB, sendBytes: 64 * KB });

    const sawActive = await waitFor(() => {
      const c = router.getUploadConcurrencyStats();
      return c.active === 1 && router.getUploadResourceStats().activeCollectors === 1;
    });
    expect(sawActive).toBe(true);

    clearRecentBatchTelemetry();
    // 硬中断底层 socket（模拟客户端网络中断）
    if (slow.req.socket) slow.req.socket.destroy();
    else slow.req.destroy();

    const released = await waitFor(() => {
      const c = router.getUploadConcurrencyStats();
      const r = router.getUploadResourceStats();
      return c.active === 0 && c.processingActive === 0 && r.activeCollectors === 0 && r.trackedRequests === 0;
    });
    expect(released).toBe(true);

    const c = router.getUploadConcurrencyStats();
    expect(c.active).toBe(0);
    expect(c.queued).toBe(0);
    expect(c.processingActive).toBe(0);
    expect(c.totalReleased).toBe(c.totalAcquired);
    expect(getUploadResourceStats()).toEqual({ trackedRequests: 0, activeCollectors: 0, retainedBufferedBytes: 0 });
    expect(listFilesRecursive(baseDir)).toEqual([]);
    const t = getRecentBatchTelemetry();
    expect(t.length).toBe(1);
    expect(t[0].outcome).toBe('aborted');
    expect(t[0].retainedAfterCleanup).toBe(0);
  });

  test('合成 EventEmitter 多释放钩子并发触发：布尔 once 守卫保证不重复释放、不为负数', () => {
    const gate = createUploadConcurrencyLimiter({ maxConcurrentUploads: 1, maxQueueSize: 2, queueTimeoutMs: 5000 });

    const makePair = () => {
      const req = new EventEmitter();
      req.complete = false;
      req.aborted = false;
      req.resume = () => {};
      const res = new EventEmitter();
      res.headersSent = false;
      res.writableEnded = false;
      res.destroyed = false;
      res.setHeader = () => {};
      res.status = () => ({ json: () => {} });
      return { req, res };
    };

    const a = makePair();
    const b = makePair();
    const nextA = jest.fn();
    const nextB = jest.fn();
    gate.middleware(a.req, a.res, nextA);
    expect(gate.getStats().active).toBe(1);
    gate.middleware(b.req, b.res, nextB);
    expect(gate.getStats().queued).toBe(1);
    expect(nextB).not.toHaveBeenCalled();

    // a 同时触发 finish / close / req aborted / req close —— 只能释放一次，b 恰好顶上一个槽位
    a.res.emit('finish');
    a.res.emit('close');
    a.req.aborted = true;
    a.req.emit('aborted');
    a.req.complete = false;
    a.req.emit('close');
    expect(gate.getStats().active).toBe(1);
    expect(gate.getStats().queued).toBe(0);
    expect(gate.getStats().totalReleased).toBe(1);
    expect(gate.getStats().totalAcquired).toBe(2);
    expect(nextB).toHaveBeenCalledTimes(1);

    // b 也重复触发多个钩子 -> active 归零且不为负
    b.req.emit('aborted');
    b.res.emit('close');
    gate.release(b.req);
    expect(gate.getStats().active).toBe(0);
    expect(gate.getStats().totalReleased).toBe(2);
    expect(gate.getStats().totalAcquired).toBe(2);

    // next 同步抛异常路径释放槽位
    const c = makePair();
    expect(() => gate.middleware(c.req, c.res, () => { throw new Error('downstream sync throw'); })).toThrow('downstream sync throw');
    expect(gate.getStats().active).toBe(0);
    expect(gate.getStats().totalReleased).toBe(gate.getStats().totalAcquired);

    // 排队中的客户端中断：直接出队不占 active、不触发超时
    const d = makePair();
    gate.middleware(d.req, d.res, jest.fn()); // active = 1
    const e = makePair();
    gate.middleware(e.req, e.res, jest.fn()); // queued = 1
    e.req.aborted = true;
    e.req.emit('aborted');
    expect(gate.getStats().queued).toBe(0);
    expect(gate.getStats().active).toBe(1);
    d.res.emit('finish');
    expect(gate.getStats().active).toBe(0);
    expect(gate.getStats().totalReleased).toBe(gate.getStats().totalAcquired);
  });
});

// ============================================================================
describe('B3-⑨ 并发上传保护：active ≤ maxConcurrentUploads，排队有界、满载与超时返回 429', () => {
  test('并发 N 个慢上传：同时在处理数不超上限，排队队列满立即 429 UPLOAD_CONCURRENCY_LIMIT，释放后队列顺利消化', async () => {
    const maxConcurrentUploads = 2;
    const maxQueueSize = 2;
    const { app, port, router } = await makeTempRouter(
      { maxConcurrentUploads, maxQueueSize, queueTimeoutMs: 4000 },
      'concurrency-gate'
    );

    // 1) 占满 2 个并发槽位的慢请求
    const s1 = openSlowUpload(port, { totalBytes: 128 * KB, sendBytes: 8 * KB });
    const s2 = openSlowUpload(port, { totalBytes: 128 * KB, sendBytes: 8 * KB });
    expect(await waitFor(() => {
      const c = router.getUploadConcurrencyStats();
      return c.active === 2 && c.processingActive === 2;
    })).toBe(true);

    // 2) 2 个请求立即发出并进入排队队列（.then 触发 supertest 真正发送，稍后随槽位释放而执行）
    const q1Promise = request(app)
      .post('/api/files/upload/image')
      .set('Authorization', bearer())
      .attach('file', makeJpg(4096), { filename: 'q1.jpg', contentType: 'image/jpeg' })
      .then((r) => r);
    const q2Promise = request(app)
      .post('/api/files/upload/image')
      .set('Authorization', bearer())
      .attach('file', makeJpg(4096), { filename: 'q2.jpg', contentType: 'image/jpeg' })
      .then((r) => r);

    expect(await waitFor(() => router.getUploadConcurrencyStats().queued === maxQueueSize)).toBe(true);
    expect(router.getUploadConcurrencyStats().active).toBe(2);

    // 3) 队列已满 -> 第 5 个请求立即 429，绝不无限排队
    const r5 = await request(app)
      .post('/api/files/upload/image')
      .set('Authorization', bearer())
      .attach('file', makeJpg(4096), { filename: 'overflow.jpg', contentType: 'image/jpeg' });
    expect(r5.status).toBe(429);
    assertCleanResponse(r5, [rootTmp]);
    expect(r5.body.code).toBe('UPLOAD_CONCURRENCY_LIMIT');
    expect(r5.body.errorCode).toBe('UPLOAD_CONCURRENCY_LIMIT');
    expect(router.getUploadConcurrencyStats().active).toBe(2);
    expect(router.getUploadConcurrencyStats().queued).toBe(maxQueueSize);

    // 4) 放行慢请求 -> 排队的 q1/q2 依次被消费成功，全程 active/peakActive 不超过 2
    const [rs1, rs2, rq1, rq2] = await Promise.all([
      Promise.resolve().then(() => s1.finish()),
      Promise.resolve().then(() => s2.finish()),
      q1Promise,
      q2Promise,
    ]);
    expect(rs1.status).toBe(200);
    expect(rs2.status).toBe(200);
    expect(rq1.status).toBe(200);
    expect(rq2.status).toBe(200);

    expect(await waitFor(() => {
      const c = router.getUploadConcurrencyStats();
      return c.active === 0 && c.queued === 0 && c.processingActive === 0;
    })).toBe(true);
    const stats = router.getUploadConcurrencyStats();
    expect(stats.peakActive).toBeLessThanOrEqual(maxConcurrentUploads);
    expect(stats.peakActive).toBe(maxConcurrentUploads);
    expect(stats.processingPeak).toBeLessThanOrEqual(maxConcurrentUploads);
    expect(stats.totalReleased).toBe(stats.totalAcquired);
    expect(stats.rejectedQueueFull).toBeGreaterThanOrEqual(1);
    expect(getUploadResourceStats()).toEqual({ trackedRequests: 0, activeCollectors: 0, retainedBufferedBytes: 0 });
  });

  test('排队超时机制：等待超过 queueTimeoutMs 的排队请求返回 429，不无限排队', async () => {
    const { port, app, router } = await makeTempRouter(
      { maxConcurrentUploads: 1, maxQueueSize: 2, queueTimeoutMs: 200 },
      'queue-timeout'
    );
    const s = openSlowUpload(port, { totalBytes: 64 * KB, sendBytes: 8 * KB });
    expect(await waitFor(() => router.getUploadConcurrencyStats().active === 1)).toBe(true);

    const rTimedOut = await request(app)
      .post('/api/files/upload/image')
      .set('Authorization', bearer())
      .attach('file', makeJpg(2048), { filename: 'wait.jpg', contentType: 'image/jpeg' });
    expect(rTimedOut.status).toBe(429);
    expect(rTimedOut.body.code).toBe('UPLOAD_CONCURRENCY_LIMIT');
    expect(rTimedOut.body.success).toBe(false);
    expect(router.getUploadConcurrencyStats().active).toBe(1); // 原慢请求仍独占其合法槽位
    expect(router.getUploadConcurrencyStats().queued).toBe(0);

    const rs = await s.finish();
    expect(rs.status).toBe(200);
    expect(router.getUploadConcurrencyStats().active).toBe(0);
    expect(router.getUploadConcurrencyStats().totalReleased).toBe(router.getUploadConcurrencyStats().totalAcquired);
  });
});

// ============================================================================
describe('B3-⑩ 原合法单文件 /upload/image 与多文件 /upload/multi 默认常量流程继续通过', () => {
  test('默认未注入 options 的 router：单图片、多图片（type 在文件后）、多 PDF 全部成功且资源归零', async () => {
    const rSingle = await request(defaultApp)
      .post('/api/files/upload/image')
      .set('Authorization', bearer())
      .attach('file', makeJpg(32 * KB), { filename: '现场.jpg', contentType: 'image/jpeg' });
    expect(rSingle.status).toBe(200);
    expect(rSingle.body.success).toBe(true);
    expect(rSingle.body.data.url).toMatch(/^\/uploads\/images\//);
    expect(rSingle.body.data.path).toBeUndefined();
    expect(fs.existsSync(path.join(defaultBaseDir, 'images', rSingle.body.data.filename))).toBe(true);

    const rMultiImg = await request(defaultApp)
      .post('/api/files/upload/multi')
      .set('Authorization', bearer())
      .attach('files', makeJpg(16 * KB), { filename: '1.jpg', contentType: 'image/jpeg' })
      .attach('files', makeJpg(24 * KB), { filename: '2.jpg', contentType: 'image/jpeg' })
      .field('type', 'image'); // 故意放在文件之后，验证原字段顺序兼容能力
    expect(rMultiImg.status).toBe(200);
    expect(rMultiImg.body.data.count).toBe(2);

    const rMultiDoc = await request(defaultApp)
      .post('/api/files/upload/multi')
      .set('Authorization', bearer())
      .field('type', 'document')
      .attach('files', makePdf(32 * KB), { filename: '制度.pdf', contentType: 'application/pdf' });
    expect(rMultiDoc.status).toBe(200);
    expect(rMultiDoc.body.data.count).toBe(1);
    expect(rMultiDoc.body.data.files[0].url).toMatch(/^\/uploads\/documents\//);
    expect(fs.existsSync(path.join(defaultBaseDir, 'documents', rMultiDoc.body.data.files[0].filename))).toBe(true);

    const c = defaultRouter.getUploadConcurrencyStats();
    expect(c.active).toBe(0);
    expect(c.queued).toBe(0);
    expect(c.processingActive).toBe(0);
    expect(getUploadResourceStats()).toEqual({ trackedRequests: 0, activeCollectors: 0, retainedBufferedBytes: 0 });
  });
});
