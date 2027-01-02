'use strict';

/**
 * 受控内存 Multer StorageEngine：
 * - 包装内存缓冲行为，但按 WeakMap<req, state> 统计整批已接收文件字节；
 * - 累计字节达到 batchMaxBytes 前流式立即中断（不推送超限 chunk 进内存、暂停流并触发 multer abortWithError）；
 * - 单文件大小截断依赖 busboy 流式 limits.fileSize（本存储在 'limit' 事件即清空分片并释放回调）；
 * - 客户端中断（req aborted / 非完整 close）立即释放分片与计数，移除监听并清理 WeakMap；
 * - _removeFile 清空 file.buffer，配合路由层统一释放 req.files / req.file 引用。
 */

const { createUploadError } = require('./uploadConcurrency');

const MAX_TELEMETRY_ENTRIES = 64;

// req -> state 弱引用映射（不阻止 GC）
const contextByReq = new WeakMap();
// 已完成/已中止解析的 req（防止当前 socket chunk 尾部触发迟到 'file' 事件重新建立缓冲）
const closedReqs = new WeakSet();
// 当前仍存活的上下文（仅保存小型状态与当前活跃分片集合，清理时严格移除）
const liveContexts = new Set();
// 最近完成的批次遥测（纯数值与错误码，不引用 req/file/buffer）
const recentTelemetry = [];
let telemetrySeq = 0;

function positiveInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function releaseRequestFileBuffers(req) {
  let buffersRemaining = 0;
  const clearObj = (f) => {
    if (!f || typeof f !== 'object') return;
    if (f.buffer !== undefined && f.buffer !== null) {
      f.buffer = undefined;
    }
    if (f.buffer !== undefined) buffersRemaining += 1;
  };

  if (Array.isArray(req.files)) {
    for (const f of req.files) clearObj(f);
  } else if (req.files && typeof req.files === 'object') {
    for (const key of Object.keys(req.files)) {
      const val = req.files[key];
      if (Array.isArray(val)) {
        for (const f of val) clearObj(f);
      } else {
        clearObj(val);
      }
    }
  }
  if (req.file) clearObj(req.file);

  return buffersRemaining;
}

/**
 * 幂等清理上传上下文与内存缓冲引用：
 * - 清空未完成 collector 的分片数组与流监听；
 * - 移除 req 监听、WeakMap 条目与 liveContexts 登记；
 * - 将 req.file / req.files 上的 buffer 置 undefined 并清空数组。
 */
function cleanupUploadContext(req, outcome, errorCode) {
  if (!req || typeof req !== 'object') return;
  closedReqs.add(req);

  const state = contextByReq.get(req);
  if (state) {
    for (const c of Array.from(state.active)) {
      if (!c.settled) state.filesAborted += 1;
      c.detach(true);
    }
    state.active.clear();
    state.liveBufferedBytes = 0;
    state.completedBuffersBytes = 0;

    if (state.onReqAborted) req.removeListener('aborted', state.onReqAborted);
    if (state.onReqClose) req.removeListener('close', state.onReqClose);

    state.cleaned = true;
    liveContexts.delete(state);
    contextByReq.delete(req);
  }

  const buffersRemaining = releaseRequestFileBuffers(req);
  if (Array.isArray(req.files)) req.files.length = 0;
  else if (req.files && typeof req.files === 'object') req.files = undefined;
  if (req.file !== undefined) req.file = undefined;

  if (state) {
    const retainedAfterCleanup = state.liveBufferedBytes + state.completedBuffersBytes;
    const summary = {
      seq: ++telemetrySeq,
      outcome: outcome || state.outcome || 'success',
      errorCode: errorCode !== undefined ? errorCode : (state.errorCode || null),
      batchMaxBytes: state.batchMaxBytes,
      streamInBytes: state.streamInBytes,
      overflowChunkBytes: state.overflowChunkBytes,
      receivedBytes: state.receivedBytes,
      peakBufferedBytes: state.peakBufferedBytes,
      filesStarted: state.filesStarted,
      filesCompleted: state.filesCompleted,
      filesAborted: state.filesAborted,
      retainedAfterCleanup,
      activeCollectorsAfterCleanup: state.active.size,
      buffersRemainingAfterCleanup: buffersRemaining,
      reqFilesLengthAfterCleanup: Array.isArray(req.files) ? req.files.length : (req.files ? -1 : 0),
      hasReqFileAfterCleanup: Boolean(req.file),
      durationMs: Date.now() - state.startedAt,
    };
    recentTelemetry.push(summary);
    while (recentTelemetry.length > MAX_TELEMETRY_ENTRIES) recentTelemetry.shift();
  }
}

function getUploadResourceStats() {
  let activeCollectors = 0;
  let retainedBufferedBytes = 0;
  for (const s of liveContexts) {
    activeCollectors += s.active.size;
    retainedBufferedBytes += s.liveBufferedBytes + s.completedBuffersBytes;
  }
  return {
    trackedRequests: liveContexts.size,
    activeCollectors,
    retainedBufferedBytes,
  };
}

function getRecentBatchTelemetry() {
  return recentTelemetry.map((x) => ({ ...x }));
}

function clearRecentBatchTelemetry() {
  recentTelemetry.length = 0;
}

function createBoundedMemoryStorage(options = {}) {
  const batchMaxBytes = positiveInt(options.batchMaxBytes, 32 * 1024 * 1024);

  function createState(req) {
    const state = {
      batchMaxBytes,
      receivedBytes: 0, // 累计接收并计入预算的字节（始终 <= batchMaxBytes）
      liveBufferedBytes: 0, // 当前仍在分片数组中的字节
      completedBuffersBytes: 0, // 已完成文件 buffer 尚未清理的字节
      peakBufferedBytes: 0,
      streamInBytes: 0, // 实际通过预算检查并进入内存缓冲的字节数（始终 <= batchMaxBytes）
      overflowChunkBytes: 0, // 触发超限但未进入缓冲的最后一个 chunk 字节数
      filesStarted: 0,
      filesCompleted: 0,
      filesAborted: 0,
      active: new Set(),
      aborted: false,
      cleaned: false,
      error: null,
      errorCode: null,
      outcome: 'success',
      startedAt: Date.now(),
      onReqAborted: null,
      onReqClose: null,
    };
    return state;
  }

  function triggerBatchLimitAbort(req, state, triggerCollector) {
    if (state.aborted || state.cleaned) return;
    state.aborted = true;
    state.outcome = 'error';
    state.errorCode = 'BATCH_SIZE_EXCEEDED';
    closedReqs.add(req);
    const batchErr = createUploadError(413, 'BATCH_SIZE_EXCEEDED', '上传文件总大小超过批次限制');
    state.error = batchErr;

    // 先让其他并发活跃的 collector 各释放一次回调（cb(null, ...) 仅递减其 pendingWrites 且不改变错误源）
    for (const other of Array.from(state.active)) {
      if (other === triggerCollector) continue;
      if (other.detach(true)) {
        state.filesAborted += 1;
        other.cb(null, { size: 0 });
      }
    }

    // 最后对触发超限的 collector 以 cb(err) 回调：
    // multer 递减其最后一个 pendingWrites -> abortWithError(err) -> _removeFile 清理已完成文件 -> req.unpipe(busboy) -> next(err)
    if (triggerCollector.detach(true)) {
      state.filesAborted += 1;
      triggerCollector.cb(batchErr);
    }
  }

  function handleClientAbort(req, state) {
    if (!state || state.cleaned) return;
    state.aborted = true;
    state.outcome = 'aborted';
    state.errorCode = 'CLIENT_ABORTED';
    closedReqs.add(req);

    // 客户端已断开：直接丢弃分片与监听（不等待后续回调），立即释放 WeakMap 与 liveContexts 登记
    cleanupUploadContext(req, 'aborted', 'CLIENT_ABORTED');
  }

  return {
    _handleFile(req, file, cb) {
      const stream = file && file.stream;
      if (!stream) {
        cb(createUploadError(400, 'INVALID_UPLOAD_STREAM', '文件流无效'));
        return;
      }

      // 请求已完成/中止：绝不创建缓冲，仅暂停流并安全回调一次
      if (closedReqs.has(req)) {
        try { stream.pause(); } catch (_) {}
        process.nextTick(() => cb(null, { size: 0 }));
        return;
      }

      let state = contextByReq.get(req);
      if (!state) {
        state = createState(req);
        contextByReq.set(req, state);
        liveContexts.add(state);
        state.onReqAborted = () => handleClientAbort(req, state);
        state.onReqClose = () => {
          if (req.aborted || req.complete === false) handleClientAbort(req, state);
        };
        req.once('aborted', state.onReqAborted);
        req.on('close', state.onReqClose);
      }

      if (state.aborted || state.cleaned) {
        try { stream.pause(); } catch (_) {}
        process.nextTick(() => cb(null, { size: 0 }));
        return;
      }

      state.filesStarted += 1;

      const c = {
        stream,
        cb,
        chunks: [],
        size: 0,
        settled: false,
        onData: null,
        onEnd: null,
        onError: null,
        onLimit: null,
        onClose: null,
        detach: null,
      };

      c.detach = (discard) => {
        if (c.settled) return false;
        c.settled = true;
        stream.removeListener('data', c.onData);
        stream.removeListener('end', c.onEnd);
        stream.removeListener('error', c.onError);
        stream.removeListener('limit', c.onLimit);
        stream.removeListener('close', c.onClose);
        try { stream.pause(); } catch (_) {}
        if (state.liveBufferedBytes >= c.size) state.liveBufferedBytes -= c.size;
        else state.liveBufferedBytes = 0;
        if (discard) {
          c.chunks = null;
          c.size = 0;
        }
        state.active.delete(c);
        return true;
      };

      state.active.add(c);

      c.onData = (chunk) => {
        if (c.settled || state.cleaned || state.aborted) return;
        const len = chunk.length;
        if (state.receivedBytes + len > state.batchMaxBytes) {
          // 超限 chunk 不进入分片数组（也不计入已入缓冲字节）：立即流式截断并中止整批
          state.overflowChunkBytes += len;
          triggerBatchLimitAbort(req, state, c);
          return;
        }
        state.streamInBytes += len;
        c.chunks.push(chunk);
        c.size += len;
        state.receivedBytes += len;
        state.liveBufferedBytes += len;
        const totalBuffered = state.liveBufferedBytes + state.completedBuffersBytes;
        if (totalBuffered > state.peakBufferedBytes) state.peakBufferedBytes = totalBuffered;
      };

      c.onEnd = () => {
        const size = c.size;
        const chunks = c.chunks;
        if (!c.detach(false)) return;
        c.chunks = null;
        if (state.aborted || state.cleaned) {
          cb(null, { size: 0 });
          return;
        }
        const buf = size > 0 ? Buffer.concat(chunks, size) : Buffer.alloc(0);
        state.completedBuffersBytes += buf.length;
        state.filesCompleted += 1;
        cb(null, { buffer: buf, size: buf.length });
      };

      // busboy 单文件 fileSize 达到上限时触发 'limit'（multer 已先监听并进入 abortWithError）
      c.onLimit = () => {
        if (!c.detach(true)) return;
        state.filesAborted += 1;
        // 注意：multer 在 limit 分支要求 _handleFile 回调以递减 pendingWrites（aborting=true 时 multer 忽略 err）
        cb(null, { size: 0 });
      };

      // 流自身 error：multer 的 fileStream.on('error') 已经递减 pendingWrites 并触发 abortWithError，
      // 因此这里绝不能再对同一个 collector 调 cb（避免 pendingWrites 二次递减），只释放本分片缓存。
      c.onError = (err) => {
        if (!c.detach(true)) return;
        state.filesAborted += 1;
        state.aborted = true;
        state.outcome = 'error';
        state.error = err || null;
        state.errorCode = (err && err.code) || 'UPLOAD_STREAM_ERROR';
        closedReqs.add(req);
        // 若有其它仍活跃 collector，各释放一次回调使 multer pendingWrites 归零完成清理
        for (const other of Array.from(state.active)) {
          if (other.detach(true)) {
            state.filesAborted += 1;
            other.cb(null, { size: 0 });
          }
        }
      };

      // 无 error 的流提前 close（非 end 后正常 close）：释放缓存并结束本次写入回调
      c.onClose = () => {
        if (c.settled) return;
        if (!c.detach(true)) return;
        state.filesAborted += 1;
        if (state.cleaned || state.aborted) {
          cb(null, { size: 0 });
          return;
        }
        state.aborted = true;
        state.outcome = 'error';
        state.errorCode = 'UPLOAD_STREAM_CLOSED';
        closedReqs.add(req);
        cb(createUploadError(400, 'UPLOAD_STREAM_CLOSED', '上传文件流提前中断'));
      };

      stream.on('data', c.onData);
      stream.on('end', c.onEnd);
      stream.on('error', c.onError);
      stream.on('limit', c.onLimit);
      stream.on('close', c.onClose);

      // 若注册期间流已结束（极端 mock 场景），确保可收尾
      if (stream.readableEnded) {
        process.nextTick(c.onEnd);
      }
    },

    _removeFile(req, file, cb) {
      const state = req && contextByReq.get(req);
      if (file && Buffer.isBuffer(file.buffer)) {
        if (state) {
          state.completedBuffersBytes = Math.max(0, state.completedBuffersBytes - file.buffer.length);
        }
        file.buffer = undefined;
      }
      if (file && 'buffer' in file) {
        try { delete file.buffer; } catch (_) { file.buffer = undefined; }
      }
      cb(null);
    },
  };
}

module.exports = {
  createBoundedMemoryStorage,
  cleanupUploadContext,
  releaseRequestFileBuffers,
  getUploadResourceStats,
  getRecentBatchTelemetry,
  clearRecentBatchTelemetry,
};
