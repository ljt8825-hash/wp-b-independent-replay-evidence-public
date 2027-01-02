'use strict';

/**
 * 飞书 Bitable 真实 HTTP 客户端基础设施（PKG-3 独占，零新增 npm 依赖）。
 *
 * 安全契约：
 * - 仅使用 Node 24 内置 fetch（或显式注入的 fetchImpl）；绝不内置任何默认生产 app_token/table_id。
 * - 目标白名单硬门：未显式配置 allowedTargets 时为空集（全部拒绝，fail-closed）。
 *   任何 Bitable 读写（含 media 上传/下载骨架）在发任何网络请求（含获取 token）前完成目标校验，
 *   不在白名单或命中 test/prod 黑名单立即抛 retryable=false 的 configError。
 * - token 管理：POST /open-apis/auth/v3/tenant_access_token/internal（凭证只在 body，不进 URL/日志），
 *   按 expire 提前安全窗口缓存；并发单飞共享同一个 Promise；token 失效码/401 清缓存重取并重试一次。
 * - 错误全部为 FeishuSyncError 子类（instanceof FeishuSyncError === true），显式携带：
 *   category ('configError'|'authError'|'rateLimit'|'network'|'server'|'business')、
 *   retryable (boolean)、httpStatus、feishuCode、code。
 *   注意保留 Worker 兼容：飞书记录不存在码 1254043 时 err.code 设为数字 1254043（供 isRecordNotFoundError 的 Number(err.code) 判定），
 *   并同时设置 err.feishuCode = 1254043 与真实 httpStatus。
 * - 日志/错误脱敏：导出纯函数 redactSensitive(input)；实例额外把 appSecret 与已签发 token 字面值做全局掩码。
 *
 * 附件媒体边界（GBD-07 BUSINESS_DECISION_REQUIRED）：
 * uploadMedia/downloadMedia 仅提供受白名单守卫的 buffer 级骨架接口，不包含 COS 拉流、
 * attachment_sync_state 回写或多图附件列维护；业务是否同步图片由 GBD-07 裁决。
 */

const {
  FeishuSyncError,
  sanitizeErrorMessage,
  assertFeishuTargetAllowed,
} = require('./feishuSyncClient');

const DEFAULT_BASE_URL = 'https://open.feishu.cn';
const TOKEN_PATH = '/open-apis/auth/v3/tenant_access_token/internal';

const TOKEN_INVALID_CODES = new Set([
  99991661, // invalid tenant access token / app token auth failed
  99991663, // tenant access token expired / invalid
  99991664,
  99991665,
  99991668,
]);

const RATE_LIMIT_CODES = new Set([
  99991400,
  99991402,
]);

const REDACTED = '[REDACTED]';
const SENSITIVE_KEYS_RE =
  '(?:tenant_access_token|access_token|refresh_token|app_secret|appSecret|authorization|password)';

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function redactString(text) {
  let s = text == null ? '' : String(text);
  // Authorization / Bearer 头
  s = s.replace(/(authorization\s*["']?\s*[:=]\s*["']?\s*)(?:bearer\s+)?[^\s,;"'}]+/gi, `$1${REDACTED}`);
  s = s.replace(/\bbearer\s+[A-Za-z0-9._~+/=-]+/gi, `Bearer ${REDACTED}`);
  // URL query 参数（?token=xxx / &app_secret=xxx）
  s = s.replace(
    new RegExp(`([?&]${SENSITIVE_KEYS_RE.source}=)[^&\\s"'#<>]+`, 'gi'),
    `$1${REDACTED}`
  );
  // JSON 或 key=value / key: value
  s = s.replace(
    new RegExp(`(["']?${SENSITIVE_KEYS_RE.source}["']?\\s*[:=]\\s*["']?)([^"'\\s&,;}\\]]+)(["']?)`, 'gi'),
    `$1${REDACTED}$3`
  );
  s = s.replace(
    new RegExp(`("(?:[^"]*(?:token|secret|authorization)[^"]*)"\\s*:\\s*")[^"]*(")`, 'gi'),
    `$1${REDACTED}$2`
  );
  // 兼容基线 sanitizeErrorMessage 的全部规则
  s = sanitizeErrorMessage(s);
  // sanitizeErrorMessage 默认截断 2000，这里保持合理上限防日志爆炸
  return s.length > 4000 ? s.slice(0, 4000) : s;
}

/**
 * 纯函数日志/输入脱敏。对字符串/Error/普通对象均返回脱敏后的字符串，不修改入参。
 */
function redactSensitive(input) {
  if (input == null) return '';
  if (typeof input === 'string') return redactString(input);
  if (input instanceof Error) {
    const parts = [input.name || 'Error', input.message || ''];
    if (input.code !== undefined) parts.push(`code=${String(input.code)}`);
    if (input.feishuCode !== undefined) parts.push(`feishuCode=${String(input.feishuCode)}`);
    return redactString(parts.join(' '));
  }
  const seen = new WeakSet();
  const json = JSON.stringify(input, (key, value) => {
    if (typeof key === 'string' && /token|secret|authorization|password/i.test(key)) {
      return typeof value === 'boolean' || typeof value === 'number' ? value : REDACTED;
    }
    if (value instanceof Error) {
      return { name: value.name, message: value.message, code: value.code };
    }
    if (value && typeof value === 'object') {
      if (seen.has(value)) return '[Circular]';
      seen.add(value);
    }
    return value;
  });
  return redactString(json);
}

class FeishuBitableError extends FeishuSyncError {
  constructor(message, {
    category = 'business',
    retryable = false,
    httpStatus,
    feishuCode,
    code,
    retryAfterMs,
  } = {}) {
    super(message, { retryable: Boolean(retryable), httpStatus, code });
    this.name = 'FeishuBitableError';
    this.category = category;
    this.retryable = Boolean(retryable);
    this.httpStatus = httpStatus;
    this.feishuCode = feishuCode;
    if (code !== undefined) this.code = code;
    if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs;
    this.safeMessage = this.message;
  }

  toJSON() {
    return {
      name: this.name,
      message: this.message,
      category: this.category,
      retryable: this.retryable,
      httpStatus: this.httpStatus,
      feishuCode: this.feishuCode,
      code: typeof this.code === 'number' ? this.code : redactSensitive(String(this.code)),
    };
  }

  toString() {
    return `${this.name}[${this.category}]: ${this.message}`;
  }
}

function parseAllowedTargets(raw) {
  if (raw == null) return [];
  let list = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        list = Array.isArray(parsed) ? parsed : [];
      } catch (_) {
        return [];
      }
    } else {
      list = trimmed.split(',').map((s) => s.trim()).filter(Boolean);
    }
  }
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    if (typeof item === 'string') {
      const key = item.trim();
      if (key.includes(':')) out.push(key);
    } else if (item && typeof item === 'object') {
      const appToken = String(item.appToken || item.app_token || '').trim();
      const tableId = String(item.tableId || item.table_id || '').trim();
      if (appToken && tableId) out.push(`${appToken}:${tableId}`);
    }
  }
  return [...new Set(out)];
}

function parseRetryAfterMs(headers) {
  if (!headers) return undefined;
  let raw;
  if (typeof headers.get === 'function') raw = headers.get('retry-after') || headers.get('Retry-After');
  else raw = headers['retry-after'] || headers['Retry-After'];
  if (raw == null || raw === '') return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const when = Date.parse(String(raw));
  if (Number.isFinite(when)) return Math.max(0, when - Date.now());
  return undefined;
}

function classifyHttpError({ httpStatus, json, retryAfterMs }) {
  const feishuCode = json && typeof json.code === 'number' ? json.code : undefined;
  const rawMsg = (json && (json.msg || json.message)) || `HTTP ${httpStatus || 0}`;
  const msg = redactString(rawMsg).slice(0, 500);

  if (httpStatus === 401 || (feishuCode !== undefined && TOKEN_INVALID_CODES.has(feishuCode))) {
    return new FeishuBitableError(`飞书鉴权/token 错误: ${msg}`, {
      category: 'authError',
      retryable: false,
      httpStatus: httpStatus || 401,
      feishuCode,
      code: 'FEISHU_AUTH_ERROR',
    });
  }

  if (httpStatus === 429 || (feishuCode !== undefined && RATE_LIMIT_CODES.has(feishuCode))) {
    return new FeishuBitableError(`飞书限流: ${msg}`, {
      category: 'rateLimit',
      retryable: true,
      httpStatus: httpStatus || 429,
      feishuCode,
      code: 'FEISHU_RATE_LIMITED',
      retryAfterMs,
    });
  }

  if (httpStatus === 408 || (httpStatus >= 500 && httpStatus <= 599)) {
    return new FeishuBitableError(`飞书上游服务/网关错误: ${msg}`, {
      category: 'server',
      retryable: true,
      httpStatus,
      feishuCode,
      code: 'FEISHU_UPSTREAM_RETRYABLE',
      retryAfterMs,
    });
  }

  if (httpStatus === 403 || httpStatus === 400 || httpStatus === 404 || (httpStatus >= 400 && httpStatus < 500)) {
    const isRecordNotFound = feishuCode === 1254043 || httpStatus === 404;
    const codeValue =
      feishuCode === 1254043
        ? 1254043
        : feishuCode !== undefined
          ? `FEISHU_${feishuCode}`
          : `FEISHU_HTTP_${httpStatus}`;
    return new FeishuBitableError(
      `${isRecordNotFound ? '飞书记录不存在' : '飞书业务/参数/权限错误'} (http=${httpStatus}, feishuCode=${feishuCode}): ${msg}`,
      {
        category: 'business',
        retryable: false,
        httpStatus,
        feishuCode,
        code: codeValue,
      }
    );
  }

  // HTTP 200 但业务 code != 0
  if (feishuCode !== undefined && feishuCode !== 0) {
    return new FeishuBitableError(`飞书业务错误 (feishuCode=${feishuCode}): ${msg}`, {
      category: feishuCode === 1254043 ? 'business' : 'business',
      retryable: false,
      httpStatus: httpStatus || 200,
      feishuCode,
      code: feishuCode === 1254043 ? 1254043 : `FEISHU_${feishuCode}`,
    });
  }

  return new FeishuBitableError(`飞书未知响应错误: ${msg}`, {
    category: 'business',
    retryable: false,
    httpStatus,
    feishuCode,
    code: 'FEISHU_UNKNOWN_ERROR',
  });
}

function createFeishuBitableClient(options = {}) {
  const {
    appId: appIdOption,
    appSecret: appSecretOption,
    envMode = 'test',
    allowedTargets: allowedTargetsOption,
    allowedAppTokens: allowedAppTokensOption,
    baseUrl = DEFAULT_BASE_URL,
    timeoutMs = 15000,
    maxRetries = 2,
    baseBackoffMs = 300,
    maxBackoffMs = 5000,
    jitterMs = 200,
    maxRetryAfterMs = 10000,
    tokenSafetyWindowMs = 120000,
    fetchImpl,
    sleepFn,
    random = Math.random,
    nowFn = Date.now,
    logger = null,
    env = process.env,
  } = options;

  const appId = String(appIdOption || env.FEISHU_APP_ID || '').trim();
  const appSecret = String(appSecretOption || env.FEISHU_APP_SECRET || '').trim();

  if (!appId || !appSecret) {
    throw new FeishuBitableError('缺少飞书自建应用 appId/appSecret（fail-closed）', {
      category: 'configError',
      retryable: false,
      code: 'FEISHU_CREDENTIALS_MISSING',
    });
  }
  if (envMode !== 'test' && envMode !== 'prod') {
    throw new FeishuBitableError(`非法 envMode: ${String(envMode)}`, {
      category: 'configError',
      retryable: false,
      code: 'INVALID_SYNC_ENV',
    });
  }
  if (!Number.isFinite(Number(timeoutMs)) || Number(timeoutMs) <= 0) {
    throw new FeishuBitableError('timeoutMs 必须为正数', {
      category: 'configError',
      retryable: false,
      code: 'INVALID_TIMEOUT_CONFIG',
    });
  }
  if (!Number.isInteger(Number(maxRetries)) || Number(maxRetries) < 0 || Number(maxRetries) > 10) {
    throw new FeishuBitableError('maxRetries 必须是 0~10 的整数（禁止无限重试）', {
      category: 'configError',
      retryable: false,
      code: 'INVALID_RETRY_CONFIG',
    });
  }

  const fetchFn =
    typeof fetchImpl === 'function'
      ? fetchImpl
      : (...args) => globalThis.fetch(...args);
  const sleep =
    typeof sleepFn === 'function'
      ? sleepFn
      : (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  let allowedTargetsInput = allowedTargetsOption;
  if (allowedTargetsInput === undefined || allowedTargetsInput === null) {
    allowedTargetsInput =
      env.FEISHU_ALLOWED_TARGETS_JSON !== undefined
        ? env.FEISHU_ALLOWED_TARGETS_JSON
        : env.FEISHU_SYNC_ALLOWED_TARGETS;
  }
  const allowedTargetsKeys = parseAllowedTargets(allowedTargetsInput);

  let allowedAppTokens = null;
  if (Array.isArray(allowedAppTokensOption) && allowedAppTokensOption.length > 0) {
    allowedAppTokens = new Set(allowedAppTokensOption.map((v) => String(v).trim()));
  } else if (typeof env.FEISHU_SYNC_ALLOWED_APP_TOKENS === 'string' && env.FEISHU_SYNC_ALLOWED_APP_TOKENS.trim()) {
    allowedAppTokens = new Set(
      env.FEISHU_SYNC_ALLOWED_APP_TOKENS.split(',').map((s) => s.trim()).filter(Boolean)
    );
  }

  const rootUrl = String(baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const safeTimeoutMs = Number(timeoutMs);
  const safeMaxRetries = Number(maxRetries);

  let tokenCache = null; // { token, expiresAtMs }
  let inflightTokenPromise = null;
  const knownSecrets = new Set([appSecret]);

  function scrub(text) {
    let out = redactSensitive(text);
    for (const secret of knownSecrets) {
      if (secret && secret.length >= 3) {
        out = out.split(secret).join(REDACTED);
      }
    }
    return out;
  }

  function scrubError(err) {
    if (!err) return err;
    const safeMsg = scrub(err.message || String(err));
    if (err instanceof FeishuBitableError) {
      err.message = safeMsg;
      err.safeMessage = safeMsg;
      return err;
    }
    const wrapped = new FeishuBitableError(safeMsg, {
      category: err.category || 'network',
      retryable: err.retryable !== undefined ? Boolean(err.retryable) : true,
      httpStatus: err.httpStatus,
      feishuCode: err.feishuCode,
      code: err.code || 'FEISHU_NETWORK_ERROR',
    });
    wrapped.cause = undefined; // 不把未脱敏 cause 挂到对外错误上
    return wrapped;
  }

  function guardTarget(appToken, tableId) {
    try {
      assertFeishuTargetAllowed({
        appToken,
        tableId,
        envMode,
        allowedTargets: allowedTargetsKeys,
      });
    } catch (err) {
      throw scrubError(
        new FeishuBitableError(scrub(err && err.message), {
          category: 'configError',
          retryable: false,
          code: (err && err.code) || 'TARGET_NOT_ALLOWED',
        })
      );
    }
    if (allowedAppTokens && !allowedAppTokens.has(String(appToken).trim())) {
      throw new FeishuBitableError(`目标 Base appToken 不在 allowedAppTokens 显式白名单内`, {
        category: 'configError',
        retryable: false,
        code: 'APP_TOKEN_NOT_ALLOWED',
      });
    }
  }

  function computeBackoffMs(retryIndex, retryAfterMs) {
    if (
      retryAfterMs !== undefined &&
      retryAfterMs !== null &&
      Number.isFinite(Number(retryAfterMs)) &&
      Number(retryAfterMs) <= maxRetryAfterMs
    ) {
      return Math.max(0, Math.round(Number(retryAfterMs)));
    }
    const exp = Math.min(safeMaxRetries > 0 ? retryIndex : 0, 10);
    const base = Math.min(baseBackoffMs * Math.pow(2, exp), maxBackoffMs);
    const jitter = jitterMs > 0 ? Math.floor(random() * jitterMs) : 0;
    return Math.max(0, Math.round(Math.min(base, maxBackoffMs) + jitter));
  }

  async function rawFetch(url, init, timeoutOverrideMs) {
    const controller = new AbortController();
    const limitMs = timeoutOverrideMs || safeTimeoutMs;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        controller.abort();
      } catch (_) {
        // ignore
      }
    }, limitMs);
    if (timer && typeof timer.unref === 'function') timer.unref();

    try {
      const response = await fetchFn(url, { ...init, signal: controller.signal });
      return { response, timedOut: () => timedOut };
    } catch (err) {
      const isAbort = timedOut || controller.signal.aborted || (err && err.name === 'AbortError');
      throw new FeishuBitableError(
        isAbort
          ? `飞书请求超时（${limitMs}ms 已中断）: ${url.split('?')[0]}`
          : `飞书网络请求失败: ${scrub((err && err.message) || String(err))}`,
        {
          category: 'network',
          retryable: true,
          code: isAbort ? 'FEISHU_REQUEST_TIMEOUT' : 'FEISHU_NETWORK_ERROR',
        }
      );
    } finally {
      clearTimeout(timer);
    }
  }

  async function parseJsonBody(response) {
    if (typeof response.text === 'function') {
      const text = await response.text();
      if (!text || !text.trim()) return null;
      try {
        return JSON.parse(text);
      } catch (_) {
        return { __nonJson: true };
      }
    }
    if (typeof response.json === 'function') {
      return await response.json();
    }
    return null;
  }

  async function fetchTenantTokenOnce() {
    const url = `${rootUrl}${TOKEN_PATH}`;
    const { response } = await rawFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
    });

    const httpStatus = Number(response.status || 200);
    let json = null;
    try {
      json = await parseJsonBody(response);
    } catch (err) {
      throw scrubError(
        new FeishuBitableError(`飞书 token 响应读取失败: ${scrub(err && err.message)}`, {
          category: 'network',
          retryable: true,
          httpStatus,
          code: 'FEISHU_TOKEN_RESPONSE_INVALID',
        })
      );
    }

    const retryAfterMs = parseRetryAfterMs(response.headers);
    const feishuCode = json && typeof json.code === 'number' ? json.code : undefined;

    if (httpStatus >= 200 && httpStatus < 300 && json && feishuCode === 0 && json.tenant_access_token) {
      const token = String(json.tenant_access_token);
      knownSecrets.add(token);
      const expireSec = Number(json.expire) > 0 ? Number(json.expire) : 7200;
      const ttlMs = Math.max(1000, expireSec * 1000 - Number(tokenSafetyWindowMs));
      tokenCache = { token, expiresAtMs: nowFn() + ttlMs };
      return token;
    }

    if (httpStatus === 429 || (feishuCode !== undefined && RATE_LIMIT_CODES.has(feishuCode))) {
      throw new FeishuBitableError('飞书 token 端点限流', {
        category: 'rateLimit',
        retryable: true,
        httpStatus,
        feishuCode,
        code: 'FEISHU_TOKEN_RATE_LIMITED',
        retryAfterMs,
      });
    }
    if (httpStatus >= 500 || httpStatus === 408) {
      throw new FeishuBitableError(`飞书 token 端点服务异常 (HTTP ${httpStatus})`, {
        category: 'server',
        retryable: true,
        httpStatus,
        feishuCode,
        code: 'FEISHU_TOKEN_UPSTREAM_ERROR',
        retryAfterMs,
      });
    }
    throw new FeishuBitableError(
      `飞书 tenant_access_token 获取失败 (http=${httpStatus}, code=${feishuCode}): ${json && (json.msg || json.message) ? scrub(json.msg || json.message) : ''}`,
      {
        category: 'authError',
        retryable: false,
        httpStatus,
        feishuCode,
        code: 'FEISHU_TOKEN_AUTH_FAILED',
      }
    );
  }

  async function getTenantAccessToken({ forceRefresh = false } = {}) {
    if (!forceRefresh && tokenCache && tokenCache.expiresAtMs > nowFn()) {
      return tokenCache.token;
    }
    if (inflightTokenPromise) {
      return inflightTokenPromise;
    }
    inflightTokenPromise = (async () => {
      // token 端点自身限流/5xx 最多做 1 次短退避重试，避免并发业务请求把 token 接口打爆
      let tokenAttempt = 0;
      for (;;) {
        try {
          return await fetchTenantTokenOnce();
        } catch (err) {
          const e = scrubError(err);
          if (e.retryable && tokenAttempt < 1) {
            tokenAttempt += 1;
            const delay = computeBackoffMs(0, e.retryAfterMs);
            if (logger && typeof logger.warn === 'function') {
              logger.warn(scrub(`[feishuBitableClient] token 获取失败将重试一次: ${e.message}`));
            }
            await sleep(delay);
            continue;
          }
          throw e;
        }
      }
    })();

    try {
      return await inflightTokenPromise;
    } finally {
      inflightTokenPromise = null;
    }
  }

  function clearTokenCache() {
    tokenCache = null;
  }

  async function requestBitableOnce({ method, path, query, body, authToken, rawBody = false, responseType = 'json' }) {
    let url = `${rootUrl}${path}`;
    if (query && typeof query === 'object') {
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
      }
      const s = qs.toString();
      if (s) url += `?${s}`;
    }

    const headers = { ...(body !== undefined && !rawBody ? { 'Content-Type': 'application/json; charset=utf-8' } : {}) };
    if (authToken) headers.Authorization = `Bearer ${authToken}`;

    const init = { method, headers };
    if (body !== undefined) init.body = rawBody ? body : JSON.stringify(body);

    const { response } = await rawFetch(url, init);
    const httpStatus = Number(response.status || 0);
    const retryAfterMs = parseRetryAfterMs(response.headers);

    if (responseType === 'buffer' && httpStatus >= 200 && httpStatus < 300) {
      if (typeof response.arrayBuffer === 'function') {
        const ab = await response.arrayBuffer();
        return Buffer.from(ab);
      }
      throw new FeishuBitableError('飞书下载响应不支持 arrayBuffer', {
        category: 'server',
        retryable: true,
        httpStatus,
        code: 'FEISHU_INVALID_DOWNLOAD_RESPONSE',
      });
    }

    let json = null;
    try {
      json = await parseJsonBody(response);
    } catch (err) {
      throw new FeishuBitableError(`飞书响应解析失败: ${scrub(err && err.message)}`, {
        category: 'network',
        retryable: true,
        httpStatus,
        code: 'FEISHU_RESPONSE_READ_ERROR',
      });
    }

    if (httpStatus >= 200 && httpStatus < 300) {
      if (json == null && responseType === 'buffer') return Buffer.alloc(0);
      if (json && typeof json.code === 'number' && json.code !== 0) {
        const bizErr = classifyHttpError({ httpStatus, json, retryAfterMs });
        throw scrubError(bizErr);
      }
      if (!json || typeof json !== 'object' || json.__nonJson) {
        throw new FeishuBitableError('飞书返回非 JSON 或空响应体', {
          category: 'server',
          retryable: true,
          httpStatus,
          code: 'FEISHU_INVALID_RESPONSE_BODY',
        });
      }
      return json.data !== undefined ? json.data : json;
    }

    throw scrubError(classifyHttpError({ httpStatus, json, retryAfterMs }));
  }

  async function requestWithPolicy(spec) {
    // 外层 token 失效重试（1 次）与可重试错误退避（maxRetries 次）
    let tokenRefreshUsed = false;
    let retryIndex = 0;

    for (;;) {
      const token = spec.authTokenOverride || (await getTenantAccessToken());
      let lastError = null;
      try {
        return await requestBitableOnce({ ...spec, authToken: token });
      } catch (err) {
        lastError = scrubError(err);
      }

      // token 失效：清缓存重取并重试一次（鉴权阶段拒绝未执行业务，重试安全，create 仍有 Search-Before-Create 兜底）
      if (
        !tokenRefreshUsed &&
        !spec.authTokenOverride &&
        (lastError.category === 'authError' || lastError.httpStatus === 401 || lastError.feishuCode === 99991661 || lastError.feishuCode === 99991663)
      ) {
        tokenRefreshUsed = true;
        clearTokenCache();
        continue;
      }

      if (lastError.retryable && retryIndex < safeMaxRetries) {
        const delayMs = computeBackoffMs(retryIndex, lastError.retryAfterMs);
        retryIndex += 1;
        if (logger && typeof logger.warn === 'function') {
          logger.warn(
            scrub(
              `[feishuBitableClient] 可重试错误 (${lastError.category}, http=${lastError.httpStatus || '-'}) 第 ${retryIndex}/${safeMaxRetries} 次退避 ${delayMs}ms: ${lastError.message}`
            )
          );
        }
        await sleep(delayMs);
        continue;
      }

      if (!lastError.safeMessage || lastError.message !== scrub(lastError.message)) {
        lastError.message = scrub(lastError.message);
        lastError.safeMessage = lastError.message;
      }
      throw lastError;
    }
  }

  function tableBasePath(appToken, tableId) {
    return `/open-apis/bitable/v1/apps/${encodeURIComponent(String(appToken))}/tables/${encodeURIComponent(String(tableId))}`;
  }

  async function searchRecords({ appToken, tableId, fieldName, value, pageSize = 100, maxPages = 3 } = {}) {
    guardTarget(appToken, tableId);
    if (typeof fieldName !== 'string' || !fieldName.trim() || value === undefined || value === null) {
      throw new FeishuBitableError('searchRecords 需要非空 fieldName 与 value', {
        category: 'business',
        retryable: false,
        code: 'INVALID_SEARCH_PARAMS',
      });
    }
    const items = [];
    let pageToken;
    let page = 0;
    const limitPages = Math.max(1, Number(maxPages) || 3);
    let lastHasMore = false;

    do {
      page += 1;
      const query = { page_size: Math.min(500, Math.max(1, Number(pageSize) || 100)) };
      if (pageToken) query.page_token = pageToken;
      const data = await requestWithPolicy({
        method: 'POST',
        path: `${tableBasePath(appToken, tableId)}/records/search`,
        query,
        body: {
          filter: {
            conjunction: 'and',
            conditions: [{ field_name: fieldName, operator: 'is', value: [String(value)] }],
          },
        },
      });
      if (data && Array.isArray(data.items)) items.push(...data.items);
      lastHasMore = Boolean(data && data.has_more);
      pageToken = data && data.page_token ? data.page_token : undefined;
    } while (lastHasMore && pageToken && page < limitPages);

    return { items, hasMore: Boolean(lastHasMore && page >= limitPages) };
  }

  async function createRecord({ appToken, tableId, fields } = {}) {
    guardTarget(appToken, tableId);
    if (!fields || typeof fields !== 'object' || Array.isArray(fields)) {
      throw new FeishuBitableError('createRecord 的 fields 必须为对象', {
        category: 'business',
        retryable: false,
        code: 'INVALID_FIELDS',
      });
    }
    const data = await requestWithPolicy({
      method: 'POST',
      path: `${tableBasePath(appToken, tableId)}/records`,
      body: { fields },
    });
    const recordId = data && data.record && data.record.record_id;
    if (!recordId) {
      throw new FeishuBitableError('飞书 create 成功响应缺少 data.record.record_id', {
        category: 'server',
        retryable: true,
        httpStatus: 200,
        code: 'INVALID_CREATE_RESPONSE',
      });
    }
    return { recordId: String(recordId) };
  }

  async function updateRecord({ appToken, tableId, recordId, fields } = {}) {
    guardTarget(appToken, tableId);
    if (!recordId || String(recordId).trim() === '') {
      throw new FeishuBitableError('updateRecord 需要非空 recordId', {
        category: 'business',
        retryable: false,
        code: 'INVALID_RECORD_ID',
      });
    }
    if (!fields || typeof fields !== 'object' || Array.isArray(fields)) {
      throw new FeishuBitableError('updateRecord 的 fields 必须为对象', {
        category: 'business',
        retryable: false,
        code: 'INVALID_FIELDS',
      });
    }
    const data = await requestWithPolicy({
      method: 'PUT',
      path: `${tableBasePath(appToken, tableId)}/records/${encodeURIComponent(String(recordId))}`,
      body: { fields },
    });
    const returnedId = (data && data.record && data.record.record_id) || recordId;
    return { recordId: String(returnedId) };
  }

  async function batchCreateRecords({ appToken, tableId, records } = {}) {
    guardTarget(appToken, tableId);
    if (!Array.isArray(records) || records.length === 0 || records.length > 500) {
      throw new FeishuBitableError('batchCreateRecords 的 records 必须为 1~500 条数组', {
        category: 'business',
        retryable: false,
        code: 'INVALID_BATCH_RECORDS',
      });
    }
    const normalized = records.map((r) => {
      const fields = r && r.fields && typeof r.fields === 'object' ? r.fields : r;
      if (!fields || typeof fields !== 'object' || Array.isArray(fields)) {
        throw new FeishuBitableError('batchCreateRecords 每项必须包含 fields 对象', {
          category: 'business',
          retryable: false,
          code: 'INVALID_FIELDS',
        });
      }
      return { fields };
    });
    const data = await requestWithPolicy({
      method: 'POST',
      path: `${tableBasePath(appToken, tableId)}/records/batch_create`,
      body: { records: normalized },
    });
    const list = (data && Array.isArray(data.records) && data.records) || [];
    return { items: list, recordIds: list.map((r) => r && r.record_id).filter(Boolean) };
  }

  async function listFields({ appToken, tableId, pageSize = 100 } = {}) {
    guardTarget(appToken, tableId);
    const items = [];
    let pageToken;
    for (let page = 0; page < 20; page += 1) {
      const query = { page_size: Math.min(100, Math.max(1, Number(pageSize) || 100)) };
      if (pageToken) query.page_token = pageToken;
      const data = await requestWithPolicy({
        method: 'GET',
        path: `${tableBasePath(appToken, tableId)}/fields`,
        query,
      });
      if (data && Array.isArray(data.items)) items.push(...data.items);
      if (!data || !data.has_more || !data.page_token) break;
      pageToken = data.page_token;
    }
    return { items, fields: items };
  }

  /**
   * 媒体上传骨架（GBD-07 BUSINESS_DECISION_REQUIRED：不含 COS 拉流与附件状态机）。
   * 强制白名单守卫与 Buffer 注入；目标守卫失败时零网络请求。
   */
  async function uploadMedia({ appToken, tableId, fileName, buffer, parentType = 'bitable_image' } = {}) {
    guardTarget(appToken, tableId);
    const buf = Buffer.isBuffer(buffer) ? buffer : buffer instanceof Uint8Array ? Buffer.from(buffer) : null;
    if (!buf || typeof fileName !== 'string' || !fileName.trim()) {
      throw new FeishuBitableError('uploadMedia 骨架要求显式 Buffer 与非空 fileName', {
        category: 'business',
        retryable: false,
        code: 'INVALID_MEDIA_INPUT',
      });
    }
    const form = new FormData();
    form.append('file_name', fileName.trim());
    form.append('parent_type', parentType);
    form.append('parent_node', String(appToken));
    form.append('size', String(buf.byteLength));
    form.append('file', new Blob([buf]), fileName.trim());

    const data = await requestWithPolicy({
      method: 'POST',
      path: '/open-apis/drive/v1/medias/upload_all',
      body: form,
      rawBody: true,
    });
    return { fileToken: (data && data.file_token) || null };
  }

  /**
   * 媒体下载骨架（仅返回 Buffer；业务附件下载权限与存储由 PKG-4 / GBD-07 边界处理）。
   */
  async function downloadMedia({ appToken, tableId, fileToken } = {}) {
    guardTarget(appToken, tableId);
    if (!fileToken || String(fileToken).trim() === '') {
      throw new FeishuBitableError('downloadMedia 需要非空 fileToken', {
        category: 'business',
        retryable: false,
        code: 'INVALID_MEDIA_INPUT',
      });
    }
    return requestWithPolicy({
      method: 'GET',
      path: `/open-apis/drive/v1/medias/${encodeURIComponent(String(fileToken))}/download`,
      responseType: 'buffer',
    });
  }

  return {
    appId,
    envMode,
    allowedTargets: [...allowedTargetsKeys],
    baseUrl: rootUrl,
    timeoutMs: safeTimeoutMs,
    maxRetries: safeMaxRetries,
    getTenantAccessToken,
    clearTokenCache,
    guardTarget,
    searchRecords,
    createRecord,
    updateRecord,
    batchCreateRecords,
    listFields,
    uploadMedia,
    downloadMedia,
  };
}

/**
 * 与 feishuOutboxWorker.js runCli 中 `FEISHU_CLIENT_MODULE` 加载约定兼容的工厂：
 * - runCli 支持 `await clientModule.createFeishuClient()`（无参时从环境变量读取配置）；
 * - 凭证缺失、白名单为空时 fail-closed 抛 configError，绝不使用内置默认生产目标。
 */
function createFeishuClient(options = {}) {
  const opts = { ...options };
  if (opts.allowedTargets === undefined && process.env.FEISHU_SYNC_ALLOWED_TARGETS) {
    opts.allowedTargets = parseAllowedTargets(process.env.FEISHU_SYNC_ALLOWED_TARGETS);
  }
  if (opts.envMode === undefined) {
    opts.envMode = process.env.FEISHU_SYNC_ENV || 'test';
  }
  const client = createFeishuBitableClient(opts);
  if (client.allowedTargets.length === 0 && opts.allowEmptyAllowedTargets !== true) {
    throw new FeishuBitableError('飞书客户端未配置显式 allowedTargets 白名单（fail-closed，拒绝全部目标）', {
      category: 'configError',
      retryable: false,
      code: 'ALLOWED_TARGETS_EMPTY',
    });
  }
  return client;
}

module.exports = {
  FeishuBitableError,
  createFeishuBitableClient,
  createFeishuClient,
  redactSensitive,
  parseAllowedTargets,
  TOKEN_INVALID_CODES,
};
