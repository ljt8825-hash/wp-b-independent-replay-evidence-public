'use strict';

/**
 * PKG-3 真实飞书 HTTP 客户端基础设施单测（全部注入 mock fetchImpl / sleepFn，零外网访问、零 DB 连接）。
 */

const {
  createFeishuBitableClient,
  createFeishuClient,
  FeishuBitableError,
  redactSensitive,
} = require('../services/feishuBitableClient');
const {
  FeishuSyncError,
  MockFeishuClient,
  PROD_FEISHU_TARGETS,
  createHttpFeishuSyncClient,
} = require('../services/feishuSyncClient');
const { createFeishuOutboxWorker } = require('../workers/feishuOutboxWorker');

const TOKEN_URL_PART = '/open-apis/auth/v3/tenant_access_token/internal';
const APP = 'appTEST_PKG3_001';
const TBL = 'tblPkg3Allowed01';

function jsonResponse(status, body, headers = {}) {
  const lowerHeaders = {};
  for (const [k, v] of Object.entries(headers)) lowerHeaders[k.toLowerCase()] = String(v);
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (k) => (lowerHeaders[String(k).toLowerCase()] ?? null) },
    text: async () => JSON.stringify(body),
  };
}

function makeDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeMockFetch(handler) {
  const calls = [];
  const fetchImpl = jest.fn(async (url, init = {}) => {
    calls.push({ url: String(url), init });
    return handler(String(url), init, calls);
  });
  return { fetchImpl, calls };
}

function baseClientOptions(fetchImpl, extra = {}) {
  return {
    appId: 'cli_pkg3_test_id',
    appSecret: 'appSecret_PKG3_super_secret_9988',
    envMode: 'test',
    allowedTargets: [{ appToken: APP, tableId: TBL }],
    fetchImpl,
    sleepFn: jest.fn(async () => {}),
    random: () => 0,
    timeoutMs: 1000,
    ...extra,
  };
}

describe('feishuBitableClient - 构造与目标白名单硬门（fail-closed）', () => {
  test('缺少凭证或非法 retry/timeout 配置时构造期抛 configError', () => {
    expect(() => createFeishuBitableClient({ allowedTargets: [{ appToken: APP, tableId: TBL }] })).toThrow(
      FeishuBitableError
    );
    try {
      createFeishuBitableClient({ appId: 'a', appSecret: '', allowedTargets: [] });
    } catch (e) {
      expect(e.category).toBe('configError');
      expect(e.retryable).toBe(false);
      expect(e.code).toBe('FEISHU_CREDENTIALS_MISSING');
    }
    expect(() =>
      createFeishuBitableClient({
        appId: 'a',
        appSecret: 'b',
        maxRetries: -1,
        fetchImpl: jest.fn(),
      })
    ).toThrow(FeishuBitableError);
    expect(() => createFeishuClient({ appId: 'a', appSecret: 'b', allowedTargets: [] })).toThrow(
      /ALLOWED_TARGETS|白名单/
    );
  });

  test('未配置 allowedTargets（默认空集）时所有 Bitable 与媒体接口零网络请求拒绝', async () => {
    const { fetchImpl } = makeMockFetch(async () => jsonResponse(200, { code: 0 }));
    const client = createFeishuBitableClient({
      appId: 'a',
      appSecret: 'b',
      fetchImpl,
    });
    expect(client.allowedTargets).toEqual([]);

    await expect(client.searchRecords({ appToken: APP, tableId: TBL, fieldName: 'k', value: 'v' })).rejects.toMatchObject({
      code: 'TARGET_NOT_ALLOWED',
      category: 'configError',
      retryable: false,
    });
    await expect(client.createRecord({ appToken: APP, tableId: TBL, fields: { a: '1' } })).rejects.toMatchObject({
      code: 'TARGET_NOT_ALLOWED',
      retryable: false,
    });
    await expect(
      client.updateRecord({ appToken: APP, tableId: TBL, recordId: 'rec1', fields: {} })
    ).rejects.toMatchObject({ code: 'TARGET_NOT_ALLOWED' });
    await expect(
      client.batchCreateRecords({ appToken: APP, tableId: TBL, records: [{ fields: {} }] })
    ).rejects.toMatchObject({ code: 'TARGET_NOT_ALLOWED' });
    await expect(
      client.uploadMedia({ appToken: APP, tableId: TBL, fileName: 'a.png', buffer: Buffer.from('x') })
    ).rejects.toMatchObject({ code: 'TARGET_NOT_ALLOWED' });
    await expect(client.downloadMedia({ appToken: APP, tableId: TBL, fileToken: 'ft1' })).rejects.toMatchObject({
      code: 'TARGET_NOT_ALLOWED',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(0);
  });

  test('目标不在白名单或命中 test/prod 互斥黑名单时拒绝且连 token 请求都不发', async () => {
    const { fetchImpl } = makeMockFetch(async () => jsonResponse(200, { code: 0, tenant_access_token: 'tok' }));
    const client = createFeishuBitableClient(baseClientOptions(fetchImpl));

    await expect(
      client.searchRecords({ appToken: APP, tableId: 'tblOtherNotAllowed', fieldName: 'k', value: '1' })
    ).rejects.toMatchObject({ code: 'TARGET_NOT_ALLOWED', retryable: false });

    // 把生产黑名单表显式放进 allowedTargets 也禁止 test 模式写
    const prodPair = [...PROD_FEISHU_TARGETS][0];
    const [pApp, pTbl] = prodPair.split(':');
    const client2 = createFeishuBitableClient(
      baseClientOptions(fetchImpl, { allowedTargets: [prodPair], envMode: 'test' })
    );
    await expect(
      client2.createRecord({ appToken: pApp, tableId: pTbl, fields: { x: 1 } })
    ).rejects.toMatchObject({ code: 'PROD_TARGET_FORBIDDEN', retryable: false });

    // allowedAppTokens 二级 Base 白名单
    const client3 = createFeishuBitableClient(
      baseClientOptions(fetchImpl, { allowedAppTokens: ['appAnotherBase'] })
    );
    await expect(client3.createRecord({ appToken: APP, tableId: TBL, fields: { x: 1 } })).rejects.toMatchObject({
      code: 'APP_TOKEN_NOT_ALLOWED',
      retryable: false,
    });

    expect(fetchImpl).toHaveBeenCalledTimes(0);
  });
});

describe('feishuBitableClient - Token 缓存、单飞与失效重取', () => {
  test('并发 10 个请求在缓存未命中时只请求一次 token（单飞）', async () => {
    const gate = makeDeferred();
    let tokenCalls = 0;
    const { fetchImpl, calls } = makeMockFetch(async (url) => {
      if (url.includes(TOKEN_URL_PART)) {
        tokenCalls += 1;
        await gate.promise;
        return jsonResponse(200, { code: 0, tenant_access_token: 'tenant_tok_singleflight_001', expire: 7200 });
      }
      return jsonResponse(200, { code: 0, data: { items: [], has_more: false } });
    });
    const client = createFeishuBitableClient(baseClientOptions(fetchImpl));

    const pending = Array.from({ length: 10 }, (_, i) =>
      client.searchRecords({ appToken: APP, tableId: TBL, fieldName: '幂等键', value: `v${i}` })
    );
    gate.resolve();
    const results = await Promise.all(pending);
    expect(results).toHaveLength(10);
    expect(tokenCalls).toBe(1);
    expect(calls.filter((c) => c.url.includes(TOKEN_URL_PART))).toHaveLength(1);
    const recordCalls = calls.filter((c) => !c.url.includes(TOKEN_URL_PART));
    expect(recordCalls).toHaveLength(10);
    for (const rc of recordCalls) {
      expect(rc.init.headers.Authorization).toBe('Bearer tenant_tok_singleflight_001');
      // 凭证绝不放进 URL
      expect(rc.url.includes('appSecret')).toBe(false);
    }
  });

  test('按 expire 提前安全窗口缓存 token，窗口过后自动重取', async () => {
    let now = 1_000_000_000;
    let seq = 0;
    const { fetchImpl } = makeMockFetch(async (url) => {
      if (url.includes(TOKEN_URL_PART)) {
        seq += 1;
        return jsonResponse(200, { code: 0, tenant_access_token: `tok_${seq}_abcdef`, expire: 7200 });
      }
      return jsonResponse(200, { code: 0, data: { items: [] } });
    });
    const client = createFeishuBitableClient(
      baseClientOptions(fetchImpl, { nowFn: () => now, tokenSafetyWindowMs: 120000 })
    );

    await client.searchRecords({ appToken: APP, tableId: TBL, fieldName: 'f', value: '1' });
    expect(seq).toBe(1);

    // 过期前（未进入安全窗口）→ 不重新取
    now += 7000 * 1000;
    await client.searchRecords({ appToken: APP, tableId: TBL, fieldName: 'f', value: '2' });
    expect(seq).toBe(1);

    // 超过 expire - 120s（7080s）→ 重新取
    now += 100 * 1000;
    await client.searchRecords({ appToken: APP, tableId: TBL, fieldName: 'f', value: '3' });
    expect(seq).toBe(2);
  });

  test('收到 token 失效业务码（99991663）或 HTTP 401 清缓存重取并重试一次后成功', async () => {
    let tokenSeq = 0;
    const authHeadersSeen = [];
    let bizAttempts = 0;
    const { fetchImpl } = makeMockFetch(async (url, init) => {
      if (url.includes(TOKEN_URL_PART)) {
        tokenSeq += 1;
        return jsonResponse(200, { code: 0, tenant_access_token: `tok_v${tokenSeq}_xyz`, expire: 7200 });
      }
      authHeadersSeen.push(init.headers.Authorization);
      bizAttempts += 1;
      if (bizAttempts === 1) {
        return jsonResponse(200, { code: 99991663, msg: 'tenant_access_token expired' });
      }
      return jsonResponse(200, { code: 0, data: { record: { record_id: 'rec_ok_1' } } });
    });
    const client = createFeishuBitableClient(baseClientOptions(fetchImpl));

    const out = await client.createRecord({ appToken: APP, tableId: TBL, fields: { k: 'v' } });
    expect(out).toEqual({ recordId: 'rec_ok_1' });
    expect(tokenSeq).toBe(2);
    expect(bizAttempts).toBe(2);
    expect(authHeadersSeen).toEqual(['Bearer tok_v1_xyz', 'Bearer tok_v2_xyz']);
  });

  test('重取 token 后仍鉴权失败则停止重试并返回 authError(retryable=false)', async () => {
    let tokenSeq = 0;
    const { fetchImpl, calls } = makeMockFetch(async (url) => {
      if (url.includes(TOKEN_URL_PART)) {
        tokenSeq += 1;
        return jsonResponse(200, { code: 0, tenant_access_token: `tok_${tokenSeq}_abc`, expire: 7200 });
      }
      return jsonResponse(401, { code: 99991661, msg: 'invalid token' });
    });
    const client = createFeishuBitableClient(baseClientOptions(fetchImpl));
    await expect(
      client.createRecord({ appToken: APP, tableId: TBL, fields: { k: 'v' } })
    ).rejects.toMatchObject({ category: 'authError', retryable: false, httpStatus: 401 });
    expect(tokenSeq).toBe(2);
    expect(calls.filter((c) => !c.url.includes(TOKEN_URL_PART))).toHaveLength(2);
  });
});

describe('feishuBitableClient - 超时中断、重试退避、Retry-After 与错误分类', () => {
  test('fetch 超时通过 AbortController 强制中断并分类为可重试 network 超时', async () => {
    const recordUrls = [];
    const fetchImpl = jest.fn((url, init) => {
      if (String(url).includes(TOKEN_URL_PART)) {
        return Promise.resolve(jsonResponse(200, { code: 0, tenant_access_token: 'tok_timeout_1', expire: 7200 }));
      }
      recordUrls.push(String(url));
      return new Promise((resolve, reject) => {
        const sig = init.signal;
        const timer = setTimeout(() => resolve(jsonResponse(200, { code: 0, data: { items: [] } })), 5000);
        sig.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
        });
      });
    });
    const client = createFeishuBitableClient(
      baseClientOptions(fetchImpl, { timeoutMs: 40, maxRetries: 0 })
    );
    const start = Date.now();
    let caught;
    try {
      await client.searchRecords({ appToken: APP, tableId: TBL, fieldName: 'f', value: '1' });
    } catch (e) {
      caught = e;
    }
    const elapsed = Date.now() - start;
    expect(caught).toBeDefined();
    expect(elapsed).toBeLessThan(2000);
    expect(caught.code).toBe('FEISHU_REQUEST_TIMEOUT');
    expect(caught.category).toBe('network');
    expect(caught.retryable).toBe(true);
    expect(recordUrls).toHaveLength(1);
  });

  test('500/503 仅重试限定次数，退避延迟序列与注入 sleepFn 一致（零真实等待）', async () => {
    const delays = [];
    const sleepFn = jest.fn(async (ms) => {
      delays.push(ms);
    });
    let bizCalls = 0;
    const { fetchImpl } = makeMockFetch(async (url) => {
      if (url.includes(TOKEN_URL_PART)) {
        return jsonResponse(200, { code: 0, tenant_access_token: 'tok_500', expire: 7200 });
      }
      bizCalls += 1;
      if (bizCalls === 1) return jsonResponse(500, { code: 0, msg: 'server error' });
      if (bizCalls === 2) return jsonResponse(503, { msg: 'bad gateway' });
      return jsonResponse(200, { code: 0, data: { items: [{ record_id: 'r1', fields: {} }] } });
    });
    const client = createFeishuBitableClient(
      baseClientOptions(fetchImpl, { sleepFn, random: () => 0, baseBackoffMs: 300, maxRetries: 2 })
    );
    const res = await client.searchRecords({ appToken: APP, tableId: TBL, fieldName: 'k', value: '1' });
    expect(res.items).toEqual([{ record_id: 'r1', fields: {} }]);
    expect(bizCalls).toBe(3);
    expect(delays).toEqual([300, 600]);
  });

  test('连续 429 带 Retry-After 头优先遵循，达到 maxRetries 后交回 Outbox（不无限内循环）', async () => {
    const delays = [];
    let bizCalls = 0;
    const { fetchImpl } = makeMockFetch(async (url) => {
      if (url.includes(TOKEN_URL_PART)) {
        return jsonResponse(200, { code: 0, tenant_access_token: 'tok_429', expire: 7200 });
      }
      bizCalls += 1;
      return jsonResponse(429, { code: 99991400, msg: 'rate limit' }, { 'Retry-After': '1' });
    });
    const client = createFeishuBitableClient(
      baseClientOptions(fetchImpl, {
        sleepFn: async (ms) => delays.push(ms),
        maxRetries: 2,
        baseBackoffMs: 50,
        maxRetryAfterMs: 10000,
      })
    );
    await expect(
      client.searchRecords({ appToken: APP, tableId: TBL, fieldName: 'k', value: '1' })
    ).rejects.toMatchObject({
      httpStatus: 429,
      retryable: true,
      category: 'rateLimit',
      code: 'FEISHU_RATE_LIMITED',
    });
    // 初次 1 次 + maxRetries 2 次 = 共 3 次业务 HTTP
    expect(bizCalls).toBe(3);
    expect(delays).toEqual([1000, 1000]);
  });

  test('4xx 业务参数/字段错误不重试，retryable=false 且保留 feishuCode；记录不存在码兼容 Worker', async () => {
    let bizCalls = 0;
    const { fetchImpl } = makeMockFetch(async (url) => {
      if (url.includes(TOKEN_URL_PART)) {
        return jsonResponse(200, { code: 0, tenant_access_token: 'tok_400', expire: 7200 });
      }
      bizCalls += 1;
      if (bizCalls === 1) {
        return jsonResponse(400, { code: 1254045, msg: 'FieldNameNotFound: 不存在的列' });
      }
      return jsonResponse(400, { code: 1254043, msg: 'record not found' });
    });
    const client = createFeishuBitableClient(baseClientOptions(fetchImpl));

    let e1;
    try {
      await client.createRecord({ appToken: APP, tableId: TBL, fields: { x: 1 } });
    } catch (err) {
      e1 = err;
    }
    expect(e1).toBeInstanceOf(FeishuSyncError);
    expect(e1.category).toBe('business');
    expect(e1.retryable).toBe(false);
    expect(e1.httpStatus).toBe(400);
    expect(e1.feishuCode).toBe(1254045);
    expect(e1.code).toBe('FEISHU_1254045');

    let e2;
    try {
      await client.updateRecord({ appToken: APP, tableId: TBL, recordId: 'rec_missing', fields: { x: 2 } });
    } catch (err) {
      e2 = err;
    }
    expect(e2).toBeInstanceOf(FeishuSyncError);
    expect(e2.retryable).toBe(false);
    expect(e2.feishuCode).toBe(1254043);
    expect(Number(e2.code)).toBe(1254043); // Worker isRecordNotFoundError 的 Number(err.code) === 1254043 判定
    expect(bizCalls).toBe(2);
  });
});

describe('feishuBitableClient - 脱敏与返回结构契约', () => {
  test('错误 message/cause/toString/JSON 序列化与日志中均不含原始 secret/token 子串', async () => {
    const appSecret = 'sk_live_SuperSecret_DO_NOT_LEAK_123';
    const tokenValue = 't-live-TokenValue-DO-NOT-LEAK-456';
    const logs = [];
    const logger = { warn: (m) => logs.push(String(m)), error: (m) => logs.push(String(m)) };
    const { fetchImpl } = makeMockFetch(async (url, init) => {
      if (url.includes(TOKEN_URL_PART)) {
        expect(init.body.includes(appSecret)).toBe(true); // 凭证仅在 body，不进 URL
        expect(url.includes(appSecret)).toBe(false);
        return jsonResponse(200, { code: 0, tenant_access_token: tokenValue, expire: 7200 });
      }
      return jsonResponse(400, {
        code: 1254001,
        msg: `bad request tenant_access_token=${tokenValue}&app_secret=${appSecret} Authorization: Bearer ${tokenValue} token query https://open.feishu.cn/x?token=${tokenValue}`,
      });
    });
    const client = createFeishuBitableClient(baseClientOptions(fetchImpl, { appSecret, logger }));

    let caught;
    try {
      await client.createRecord({ appToken: APP, tableId: TBL, fields: { a: 1 } });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(FeishuSyncError);
    for (const output of [
      caught.message,
      caught.safeMessage,
      String(caught),
      caught.toString(),
      JSON.stringify(caught),
      JSON.stringify(caught.toJSON()),
      redactSensitive(caught),
      logs.join('\n'),
    ]) {
      expect(output.indexOf(appSecret)).toBe(-1);
      expect(output.indexOf(tokenValue)).toBe(-1);
    }
  });

  test('redactSensitive 纯函数：脱敏 URL query、JSON、Bearer，且不修改传入原对象', () => {
    const obj = {
      tenant_access_token: 'tok_plain_123',
      app_secret: 'secret_plain_456',
      nested: { authorization: 'Bearer abc.def.ghi' },
    };
    const snapshot = JSON.stringify(obj);
    const out = redactSensitive(obj);
    const outStr = redactSensitive('GET /x?app_secret=s3cr3tVal&tenant_access_token=tok99999 HTTP/1.1 Bearer abcdef123456');
    expect(out.indexOf('tok_plain_123')).toBe(-1);
    expect(out.indexOf('secret_plain_456')).toBe(-1);
    expect(out.indexOf('abc.def.ghi')).toBe(-1);
    expect(outStr.indexOf('s3cr3tVal')).toBe(-1);
    expect(outStr.indexOf('tok99999')).toBe(-1);
    expect(outStr.indexOf('abcdef123456')).toBe(-1);
    expect(JSON.stringify(obj)).toBe(snapshot); // 未被修改
  });

  test('searchRecords / createRecord / updateRecord / batchCreateRecords 返回结构满足 Worker 约定', async () => {
    const { fetchImpl, calls } = makeMockFetch(async (url, init) => {
      if (url.includes(TOKEN_URL_PART)) {
        return jsonResponse(200, { code: 0, tenant_access_token: 'tok_shape', expire: 7200 });
      }
      if (url.includes('/records/search')) {
        const body = JSON.parse(init.body);
        expect(body.filter.conditions[0]).toEqual({ field_name: '幂等键', operator: 'is', value: ['PG:x'] });
        return jsonResponse(200, {
          code: 0,
          data: { items: [{ record_id: 'rec_found_1', fields: { a: 1 } }], has_more: false },
        });
      }
      if (url.endsWith('/records/batch_create')) {
        return jsonResponse(200, { code: 0, data: { records: [{ record_id: 'rb1' }, { record_id: 'rb2' }] } });
      }
      if (init.method === 'POST') {
        return jsonResponse(200, { code: 0, data: { record: { record_id: 'rec_created_99', fields: {} } } });
      }
      return jsonResponse(200, { code: 0, data: { record: { record_id: 'rec_upd_1' } } });
    });
    const client = createFeishuBitableClient(baseClientOptions(fetchImpl));

    const s = await client.searchRecords({ appToken: APP, tableId: TBL, fieldName: '幂等键', value: 'PG:x' });
    expect(Array.isArray(s.items)).toBe(true);
    expect(s.items[0].record_id).toBe('rec_found_1');

    const c = await client.createRecord({ appToken: APP, tableId: TBL, fields: { a: 'b' } });
    expect(c).toEqual({ recordId: 'rec_created_99' });

    const u = await client.updateRecord({ appToken: APP, tableId: TBL, recordId: 'rec_upd_1', fields: { a: 'c' } });
    expect(u).toEqual({ recordId: 'rec_upd_1' });

    const b = await client.batchCreateRecords({
      appToken: APP,
      tableId: TBL,
      records: [{ fields: { a: 1 } }, { a: 2 }],
    });
    expect(b.recordIds).toEqual(['rb1', 'rb2']);
    expect(calls.length).toBeGreaterThan(4);
  });
});

describe('createHttpFeishuSyncClient 与 Worker 接口兼容、媒体骨架边界', () => {
  test('HTTP 适配器可直接注入 createFeishuOutboxWorker 并通过构造期接口校验；MockFeishuClient 保持不变', async () => {
    const { fetchImpl } = makeMockFetch(async (url, init) => {
      if (url.includes(TOKEN_URL_PART)) {
        return jsonResponse(200, { code: 0, tenant_access_token: 'tok_adapter', expire: 7200 });
      }
      if (url.includes('/fields')) {
        return jsonResponse(200, {
          code: 0,
          data: { items: [{ field_name: '明确字段A', ui_type: 'Text' }], has_more: false },
        });
      }
      if (url.includes('/records/search')) {
        return jsonResponse(200, { code: 0, data: { items: [] } });
      }
      return jsonResponse(200, { code: 0, data: { record: { record_id: 'rec_http_1' } } });
    });
    const client = createHttpFeishuSyncClient({
      appId: 'cli_a',
      appSecret: 'sec_b',
      allowedTargets: [{ appToken: APP, tableId: TBL }],
      fetchImpl,
      sleepFn: async () => {},
    });

    const fakeDbPool = { connect: jest.fn(), query: jest.fn() };
    const worker = createFeishuOutboxWorker({
      dbPool: fakeDbPool,
      feishuClient: client,
      allowedTargets: [`${APP}:${TBL}`],
    });
    expect(worker.feishuClient).toBeUndefined(); // Worker 闭包持有，不改其内部
    expect(typeof client.searchRecords).toBe('function');
    expect(typeof client.createRecord).toBe('function');
    expect(typeof client.updateRecord).toBe('function');
    expect(typeof client.batchCreateRecords).toBe('function');
    expect(typeof client.listFields).toBe('function');

    const check = await client.verifyTargetSchema({
      appToken: APP,
      tableId: TBL,
      expectedFields: ['明确字段A'],
      expectedTypes: { 明确字段A: 'text' },
    });
    expect(check.ok).toBe(true);

    const checkBad = await client.verifyTargetSchema({
      appToken: APP,
      tableId: TBL,
      expectedFields: ['明确字段A', '缺失列'],
    });
    expect(checkBad.ok).toBe(false);
    expect(checkBad.missing).toEqual(['缺失列']);

    // MockFeishuClient 原有用法完全不变
    const mock = new MockFeishuClient();
    const created = await mock.createRecord({ appToken: APP, tableId: TBL, fields: { 备注: 'ok' } });
    expect(created.recordId).toBeTruthy();
    const found = await mock.searchRecords({ appToken: APP, tableId: TBL, fieldName: '备注', value: 'ok' });
    expect(found.items).toHaveLength(1);
    expect(typeof mock.listFields).toBe('undefined');
  });

  test('uploadMedia 骨架支持注入 Buffer 且受白名单守卫（不发未授权目标）', async () => {
    const bodies = [];
    const { fetchImpl } = makeMockFetch(async (url, init) => {
      if (url.includes(TOKEN_URL_PART)) {
        return jsonResponse(200, { code: 0, tenant_access_token: 'tok_media', expire: 7200 });
      }
      bodies.push({ url, contentType: init.headers['Content-Type'], bodyType: init.body && init.body.constructor && init.body.constructor.name });
      return jsonResponse(200, { code: 0, data: { file_token: 'file_tok_123' } });
    });
    const client = createHttpFeishuSyncClient({
      appId: 'cli_a',
      appSecret: 'sec_b',
      allowedTargets: [{ appToken: APP, tableId: TBL }],
      fetchImpl,
    });
    const up = await client.uploadMedia({
      appToken: APP,
      tableId: TBL,
      fileName: 'test.png',
      buffer: Buffer.from('png-bytes'),
    });
    expect(up).toEqual({ fileToken: 'file_tok_123' });
    expect(bodies).toHaveLength(1);
    expect(bodies[0].contentType).toBeUndefined(); // FormData boundary 由 fetch 自动设置
    expect(bodies[0].bodyType).toBe('FormData');
  });
});
