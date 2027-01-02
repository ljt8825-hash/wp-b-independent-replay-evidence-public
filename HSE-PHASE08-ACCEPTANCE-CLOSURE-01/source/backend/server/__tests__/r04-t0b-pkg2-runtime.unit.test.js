'use strict';

const { createOutboxWorkerRuntime, resolvePollMs } = require('../workers/outboxWorkerRuntime');

const tick = () => new Promise((resolve) => setImmediate(resolve));

async function waitUntil(predicate, { timeoutMs = 1000, intervalMs = 10 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitUntil 超时');
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

describe('R04 T0B PKG-2: OutboxWorkerRuntime 生命周期、退避与优雅停机', () => {
  let consoleErrorSpy;

  beforeEach(() => {
    consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
  });

  test('start() 幂等防重入且轮询不重叠（慢 runOnce 未完成前绝不并发第二轮）', async () => {
    const deferredRuns = [];
    const sleeps = [];
    const worker = {
      workerId: 'w-idem',
      runOnce: jest.fn(() => new Promise((resolve) => deferredRuns.push(resolve))),
      releaseUnprocessed: jest.fn().mockResolvedValue({ released: 0 }),
    };
    const runtime = createOutboxWorkerRuntime({
      worker,
      pollMs: 1000,
      sleep: (ms) =>
        new Promise((resolve) => {
          sleeps.push({ ms, resolve });
        }),
    });

    runtime.start();
    runtime.start();
    runtime.start();
    await tick();
    await tick();

    expect(worker.runOnce).toHaveBeenCalledTimes(1);
    expect(runtime.getState().inFlight).toBe(true);
    expect(runtime.getState().running).toBe(true);

    // runOnce 未结束期间手动推进 sleep 回调也不应触发并发（此时 sleep 尚未被安排）
    expect(sleeps).toHaveLength(0);
    deferredRuns[0]({ done: 1 });
    await tick();
    await tick();
    expect(sleeps).toHaveLength(1);
    expect(sleeps[0].ms).toBe(1000);
    expect(worker.runOnce).toHaveBeenCalledTimes(1);

    // 结束 sleep 进入下一轮
    sleeps[0].resolve();
    await tick();
    await tick();
    expect(worker.runOnce).toHaveBeenCalledTimes(2);

    deferredRuns[1]({ done: 1 });
    await runtime.stop({ timeoutMs: 2000 });
    expect(runtime.getState().status).toBe('stopped');
    expect(worker.runOnce).toHaveBeenCalledTimes(2);
  });

  test('连续异常按指数退避并封顶，onError 抛错与 runOnce reject 均不使循环崩溃、无未捕获 rejection', async () => {
    const sleepMsCalls = [];
    const onError = jest.fn(() => {
      throw new Error('onError 回调自身异常');
    });
    let attempt = 0;
    const worker = {
      runOnce: jest.fn(async () => {
        attempt += 1;
        if (attempt <= 4) throw new Error(`db timeout secretToken=abc123 attempt=${attempt}`);
        return { done: 1 };
      }),
      releaseUnprocessed: jest.fn().mockResolvedValue({ released: 0 }),
    };
    const unhandled = [];
    const onUnhandled = (err) => unhandled.push(err);
    process.on('unhandledRejection', onUnhandled);

    try {
      const runtime = createOutboxWorkerRuntime({
        worker,
        pollMs: 600,
        errorBackoffMs: 100,
        maxPollIntervalMs: 250,
        onError,
        sleep: async (ms) => {
          sleepMsCalls.push(ms);
          // 第 5 次 sleep（4 次退避 + 1 次正常间隔后）直接同步置停机标志（不 await stop 防自等死锁）
          if (sleepMsCalls.length === 5) {
            void runtime.stop({ timeoutMs: 1000 });
          }
        },
      });
      runtime.start();
      await waitUntil(() => runtime.getState().status === 'stopped' && sleepMsCalls.length === 5);

      expect(sleepMsCalls).toEqual([100, 200, 250, 250, 600]);
      expect(onError).toHaveBeenCalledTimes(4);
      expect(unhandled).toEqual([]);
      expect(worker.runOnce).toHaveBeenCalledTimes(5);
      const st = runtime.getState();
      expect(st.consecutiveErrors).toBe(0);
      expect(st.runsCompleted).toBe(1);
      expect(st.status).toBe('stopped');
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  test('stop 立即中断长时间退避 sleep（真实定时器下毫秒级唤醒而非等满退避）', async () => {
    const worker = {
      runOnce: jest.fn().mockRejectedValue(new Error('network ECONNRESET')),
      releaseUnprocessed: jest.fn().mockResolvedValue({ released: 0 }),
    };
    const runtime = createOutboxWorkerRuntime({
      worker,
      pollMs: 500,
      errorBackoffMs: 60000,
      maxPollIntervalMs: 120000,
      // 不传自定义 sleep，走真实 setTimeout + AbortSignal 默认实现
    });

    runtime.start();
    await waitUntil(() => runtime.getState().consecutiveErrors >= 1);

    const t0 = Date.now();
    const res = await runtime.stop({ timeoutMs: 5000 });
    const elapsed = Date.now() - t0;

    expect(elapsed).toBeLessThan(500);
    expect(res).toMatchObject({ stopped: true, timedOut: false });
    expect(runtime.getState().status).toBe('stopped');

    await new Promise((r) => setTimeout(r, 80));
    expect(worker.runOnce).toHaveBeenCalledTimes(1);
  });

  test('stop 等待在途 runOnce 完成后归还租约，并发重复 stop 幂等只执行一次', async () => {
    let resolveRun;
    const runDone = new Promise((r) => {
      resolveRun = r;
    });
    const worker = {
      runOnce: jest.fn(() => runDone),
      releaseUnprocessed: jest.fn().mockResolvedValue({ released: 3 }),
    };
    const runtime = createOutboxWorkerRuntime({ worker, pollMs: 1000 });
    runtime.start();
    await waitUntil(() => worker.runOnce.mock.calls.length === 1);

    let settled = false;
    const p1 = runtime.stop({ timeoutMs: 5000 });
    const p2 = runtime.stop({ timeoutMs: 5000 });
    expect(p1).toBe(p2);
    p1.then(() => {
      settled = true;
    });

    await tick();
    expect(settled).toBe(false);
    expect(runtime.getState().stopping).toBe(true);
    expect(worker.releaseUnprocessed).not.toHaveBeenCalled();

    resolveRun({ done: 1 });
    const result = await p1;
    expect(settled).toBe(true);
    expect(result.stopped).toBe(true);
    expect(result.releasedCount).toBe(3);
    expect(worker.releaseUnprocessed).toHaveBeenCalledTimes(1);
    expect(runtime.getState().status).toBe('stopped');
  });

  test('stop({ timeoutMs }) 超时上限保护：在途任务挂死也能按时返回，迟到 reject 不造成未捕获异常', async () => {
    let rejectLate;
    const hungRun = new Promise((_, reject) => {
      rejectLate = reject;
    });
    const worker = {
      runOnce: jest.fn(() => hungRun),
      releaseUnprocessed: jest.fn().mockResolvedValue({ released: 1 }),
    };
    const unhandled = [];
    const onUnhandled = (e) => unhandled.push(e);
    process.on('unhandledRejection', onUnhandled);

    try {
      const runtime = createOutboxWorkerRuntime({ worker, pollMs: 500 });
      runtime.start();
      await waitUntil(() => worker.runOnce.mock.calls.length === 1);

      const t0 = Date.now();
      const res = await runtime.stop({ timeoutMs: 80 });
      expect(Date.now() - t0).toBeLessThan(600);
      expect(res.timedOut).toBe(true);
      expect(res.stopped).toBe(true);
      expect(runtime.getState().status).toBe('stopped');

      rejectLate(new Error('late failure after stop timeout'));
      await new Promise((r) => setTimeout(r, 30));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  test('支持外部 AbortSignal 触发停机、stop 后可重新 start、非自有 Pool 不被关闭', async () => {
    const ac = new AbortController();
    const worker = {
      runOnce: jest.fn().mockResolvedValue({ done: 0 }),
      releaseUnprocessed: jest.fn().mockResolvedValue({ released: 0 }),
    };
    const dbPool = { end: jest.fn() };
    const runtime = createOutboxWorkerRuntime({
      worker,
      dbPool,
      pollMs: 500,
      signal: ac.signal,
      sleep: (ms, signal) =>
        new Promise((resolve) => {
          const t = setTimeout(resolve, Math.min(ms, 20));
          signal.addEventListener('abort', () => {
            clearTimeout(t);
            resolve();
          }, { once: true });
        }),
    });

    runtime.start();
    await waitUntil(() => worker.runOnce.mock.calls.length >= 1);
    ac.abort();
    await waitUntil(() => runtime.getState().status === 'stopped');
    expect(dbPool.end).not.toHaveBeenCalled();

    // 重新 start（允许停止完成后重新启动）
    runtime.start();
    await waitUntil(() => worker.runOnce.mock.calls.length >= 3 || runtime.getState().status === 'stopped');
    await runtime.stop(1000);
    expect(dbPool.end).not.toHaveBeenCalled();

    const ownPool = { end: jest.fn().mockResolvedValue(undefined) };
    const rt2 = createOutboxWorkerRuntime({ worker, dbPool: ownPool, ownsDbPool: true });
    rt2.start();
    await rt2.stop(1000);
    expect(ownPool.end).toHaveBeenCalledTimes(1);
  });

  test('createWorker 工厂延迟构造 + pollMs 最小 500ms 夹紧', async () => {
    expect(resolvePollMs('abc')).toBe(500);
    expect(resolvePollMs('0')).toBe(500);
    expect(resolvePollMs(-10)).toBe(500);
    expect(resolvePollMs(undefined)).toBe(3000);
    expect(resolvePollMs('2500')).toBe(2500);

    const createdWorker = { runOnce: jest.fn().mockResolvedValue({}), releaseUnprocessed: jest.fn() };
    const createWorker = jest.fn(async () => createdWorker);
    const runtime = createOutboxWorkerRuntime({ createWorker, pollMs: 'abc' });
    expect(createWorker).not.toHaveBeenCalled();
    expect(runtime.getState().pollMs).toBe(500);
    runtime.start();
    await waitUntil(() => createdWorker.runOnce.mock.calls.length >= 1);
    expect(createWorker).toHaveBeenCalledTimes(1);
    await runtime.stop({ timeoutMs: 1000 });
    expect(createdWorker.releaseUnprocessed).toHaveBeenCalledTimes(1);
  });
});
