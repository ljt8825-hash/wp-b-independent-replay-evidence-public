'use strict';

/**
 * 上传并发闸口（进程内信号量 + 有界队列 + 排队超时）与上传限制常量。
 * 仅作用于服务端进程内：单实例部署下限制 Node 进程同时处于上传处理中的请求数，
 * 队列满或排队超时立即返回 429（UPLOAD_CONCURRENCY_LIMIT），不无限排队。
 */

const MB = 1024 * 1024;
const HARD_MAX_CLIENT_COUNT = 9; // 客户端 maxCount 硬上限（不可被 req.body 放大）

const DEFAULT_UPLOAD_LIMITS = Object.freeze({
  batchMaxBytes: 32 * MB, // 32MB 整批文件累计字节上限
  multipartOverheadBytes: 256 * 1024, // 256KB multipart 边界/头部/文本字段封装余量
  maxFiles: 9, // multer/busboy 单请求文件数解析硬上限（服务端配置）
  maxFields: 20,
  fieldSize: 64 * 1024, // 单文本字段 64KB
  maxConcurrentUploads: 4, // 进程内同时处理上传的最大请求数
  maxQueueSize: 8, // 最大排队请求数
  queueTimeoutMs: 10 * 1000, // 排队最长等待毫秒数
});

function toPositiveInt(value, fallback) {
  const n = Number(value);
  if (Number.isFinite(n) && n > 0) return Math.floor(n);
  return fallback;
}

function toNonNegativeInt(value, fallback) {
  const n = Number(value);
  if (Number.isFinite(n) && n >= 0) return Math.floor(n);
  return fallback;
}

function firstDefined(obj, keys) {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const k of keys) {
    if (obj[k] !== undefined && obj[k] !== null) return obj[k];
  }
  return undefined;
}

function resolveUploadLimits(input = {}) {
  const src = input && typeof input === 'object' ? input : {};
  const batchMaxBytes = toPositiveInt(src.batchMaxBytes, DEFAULT_UPLOAD_LIMITS.batchMaxBytes);
  const multipartOverheadBytes = toNonNegativeInt(
    firstDefined(src, ['multipartOverheadBytes', 'multipartOverhead', 'batchOverheadBytes']),
    DEFAULT_UPLOAD_LIMITS.multipartOverheadBytes
  );
  const maxFiles = toPositiveInt(firstDefined(src, ['maxFiles', 'maxFileCount']), DEFAULT_UPLOAD_LIMITS.maxFiles);
  const maxFields = toPositiveInt(src.maxFields, DEFAULT_UPLOAD_LIMITS.maxFields);
  const fieldSize = toPositiveInt(src.fieldSize, DEFAULT_UPLOAD_LIMITS.fieldSize);
  const maxParts = Math.max(
    maxFiles + 2,
    toPositiveInt(src.maxParts, Math.min(1000, maxFiles + maxFields))
  );
  const maxConcurrentUploads = toPositiveInt(
    firstDefined(src, ['maxConcurrentUploads', 'maxConcurrent']),
    DEFAULT_UPLOAD_LIMITS.maxConcurrentUploads
  );
  const maxQueueSize = toNonNegativeInt(
    firstDefined(src, ['maxQueueSize', 'queueMax', 'maxQueue', 'maxQueuedUploads']),
    DEFAULT_UPLOAD_LIMITS.maxQueueSize
  );
  const queueTimeoutMs = toPositiveInt(
    firstDefined(src, ['queueTimeoutMs', 'queueWaitTimeoutMs', 'waitTimeoutMs']),
    DEFAULT_UPLOAD_LIMITS.queueTimeoutMs
  );

  return {
    batchMaxBytes,
    multipartOverheadBytes,
    maxBatchBodyBytes: batchMaxBytes + multipartOverheadBytes,
    maxFiles,
    maxFields,
    maxParts,
    fieldSize,
    maxConcurrentUploads,
    maxQueueSize,
    queueTimeoutMs,
  };
}

function createUploadError(httpStatus, code, message) {
  const err = new Error(message || code);
  err.httpStatus = httpStatus;
  err.status = httpStatus;
  err.code = code;
  err.errorCode = code;
  return err;
}

/**
 * 统一上传错误 JSON：success:false + code/errorCode + message，绝不回显 stack 或服务器绝对路径。
 * 请求体尚未读完时：立即 resume 丢弃后续到达字节（不进入内存缓冲），并在有界 drain 等待（收到 end 即刻继续，最长 500ms）
 * 后再发送 413/429 并以 Connection: close 关闭连接，避免带着未读接收缓冲直接关连接触发 TCP RST 吞掉错误响应。
 */
const MAX_DRAIN_WAIT_MS = 500;

function drainIncompleteRequest(req, timeoutMs) {
  return new Promise((resolve) => {
    if (!req || typeof req.once !== 'function' || req.complete || req.readableEnded || req.aborted || req.destroyed) {
      resolve();
      return;
    }
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (typeof req.removeListener === 'function') {
        req.removeListener('end', finish);
        req.removeListener('close', finish);
        req.removeListener('aborted', finish);
        req.removeListener('error', finish);
      }
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    req.once('end', finish);
    req.once('close', finish);
    req.once('aborted', finish);
    req.once('error', finish);
    try { if (typeof req.resume === 'function') req.resume(); } catch (_) {}
  });
}

async function sendUploadError(res, status, code, message, req) {
  if (!res || res.headersSent || res.writableEnded || res.destroyed || (req && req.aborted)) {
    return false;
  }
  const incomplete = Boolean(req && req.complete === false);
  if (incomplete) {
    await drainIncompleteRequest(req, MAX_DRAIN_WAIT_MS);
    if (!res || res.headersSent || res.writableEnded || res.destroyed || (req && req.aborted)) {
      return false;
    }
  }
  try {
    if (incomplete && typeof res.setHeader === 'function') {
      res.setHeader('Connection', 'close');
    }
    res.status(status).json({
      code,
      errorCode: code,
      status,
      success: false,
      message,
      data: null,
    });
  } catch (_) {}
  return true;
}

function createUploadConcurrencyLimiter(options = {}) {
  const maxConcurrent = toPositiveInt(options.maxConcurrentUploads, DEFAULT_UPLOAD_LIMITS.maxConcurrentUploads);
  const maxQueue = toNonNegativeInt(options.maxQueueSize, DEFAULT_UPLOAD_LIMITS.maxQueueSize);
  const queueTimeoutMs = toPositiveInt(options.queueTimeoutMs, DEFAULT_UPLOAD_LIMITS.queueTimeoutMs);

  let active = 0;
  const queue = [];
  const activeByReq = new WeakMap();

  let peakActive = 0;
  let totalAcquired = 0;
  let totalReleased = 0;
  let rejectedQueueFull = 0;
  let rejectedTimeout = 0;

  function detachWatchers(entry) {
    const { req, res } = entry;
    req.removeListener('aborted', entry.onAborted);
    req.removeListener('close', entry.onReqClose);
    res.removeListener('close', entry.onResClose);
    res.removeListener('finish', entry.onResFinish);
  }

  function removeFromQueue(entry) {
    const idx = queue.indexOf(entry);
    if (idx !== -1) queue.splice(idx, 1);
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
  }

  function drainQueue() {
    while (active < maxConcurrent && queue.length > 0) {
      const entry = queue.shift();
      if (!entry || entry.phase !== 'queued') continue;

      if (entry.res.writableEnded || entry.res.destroyed || entry.req.aborted) {
        if (entry.timer) clearTimeout(entry.timer);
        entry.timer = null;
        entry.phase = 'done';
        detachWatchers(entry);
        continue;
      }

      if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
      entry.phase = 'active';
      active += 1;
      totalAcquired += 1;
      if (active > peakActive) peakActive = active;
      activeByReq.set(entry.req, entry);

      let released = false;
      entry.releaseOnce = () => {
        if (released) return;
        released = true;
        detachWatchers(entry);
        activeByReq.delete(entry.req);
        entry.phase = 'done';
        active -= 1;
        totalReleased += 1;
        drainQueue();
      };

      try {
        entry.runNext();
      } catch (err) {
        entry.releaseOnce();
        throw err;
      }
    }
  }

  function handleGone(entry) {
    if (entry.phase === 'queued') {
      removeFromQueue(entry);
      entry.phase = 'done';
      detachWatchers(entry);
      return;
    }
    if (entry.phase === 'active' && entry.releaseOnce) {
      entry.releaseOnce();
    }
  }

  function middleware(req, res, next) {
    // 入口时客户端已断开则直接丢弃，不占槽位也不入队
    if (req.aborted || res.writableEnded || res.destroyed) return undefined;

    if (active < maxConcurrent && queue.length === 0) {
      const entry = {
        req,
        res,
        phase: 'active',
        timer: null,
        next,
        runNext: null,
        releaseOnce: null,
      };
      active += 1;
      totalAcquired += 1;
      if (active > peakActive) peakActive = active;
      activeByReq.set(req, entry);

      let released = false;
      entry.releaseOnce = () => {
        if (released) return;
        released = true;
        detachWatchers(entry);
        activeByReq.delete(req);
        entry.phase = 'done';
        active -= 1;
        totalReleased += 1;
        drainQueue();
      };

      entry.onAborted = () => handleGone(entry);
      entry.onReqClose = () => {
        if (req.aborted || req.complete === false) handleGone(entry);
      };
      entry.onResClose = () => handleGone(entry);
      entry.onResFinish = () => handleGone(entry);

      req.on('aborted', entry.onAborted);
      req.on('close', entry.onReqClose);
      res.on('close', entry.onResClose);
      res.on('finish', entry.onResFinish);

      const guardedNext = (err) => {
        if (err) entry.releaseOnce();
        return err === undefined ? next() : next(err);
      };
      entry.runNext = () => guardedNext();

      try {
        return entry.runNext();
      } catch (err) {
        entry.releaseOnce();
        throw err;
      }
    }

    if (queue.length >= maxQueue) {
      rejectedQueueFull += 1;
      sendUploadError(
        res,
        429,
        'UPLOAD_CONCURRENCY_LIMIT',
        '上传并发请求过多，请稍后重试',
        req
      );
      return undefined;
    }

    const entry = {
      req,
      res,
      phase: 'queued',
      timer: null,
      next,
      runNext: null,
      releaseOnce: null,
    };

    entry.onAborted = () => handleGone(entry);
    entry.onReqClose = () => {
      if (req.aborted || req.complete === false) handleGone(entry);
    };
    entry.onResClose = () => handleGone(entry);
    entry.onResFinish = () => handleGone(entry);

    req.on('aborted', entry.onAborted);
    req.on('close', entry.onReqClose);
    res.on('close', entry.onResClose);
    res.on('finish', entry.onResFinish);

    const guardedNext = (err) => {
      if (err && entry.releaseOnce) entry.releaseOnce();
      return err === undefined ? next() : next(err);
    };
    entry.runNext = () => guardedNext();

    entry.timer = setTimeout(() => {
      if (entry.phase !== 'queued') return;
      removeFromQueue(entry);
      entry.phase = 'done';
      detachWatchers(entry);
      rejectedTimeout += 1;
      sendUploadError(
        res,
        429,
        'UPLOAD_CONCURRENCY_LIMIT',
        '上传排队超时，请稍后重试',
        req
      );
    }, queueTimeoutMs);
    if (entry.timer && typeof entry.timer.unref === 'function') entry.timer.unref();

    queue.push(entry);
    return undefined;
  }

  function release(req) {
    const entry = req && activeByReq.get(req);
    if (entry && entry.releaseOnce) entry.releaseOnce();
  }

  function getStats() {
    return {
      active,
      queued: queue.length,
      maxConcurrent,
      maxQueue,
      queueTimeoutMs,
      peakActive,
      totalAcquired,
      totalReleased,
      rejectedQueueFull,
      rejectedTimeout,
    };
  }

  return { middleware, release, getStats };
}

module.exports = {
  DEFAULT_UPLOAD_LIMITS,
  HARD_MAX_CLIENT_COUNT,
  resolveUploadLimits,
  createUploadError,
  sendUploadError,
  createUploadConcurrencyLimiter,
};
