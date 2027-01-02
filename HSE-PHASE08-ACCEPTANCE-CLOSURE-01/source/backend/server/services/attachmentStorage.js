/**
 * R03 WP4 私有附件对象存储抽象（统一接口：put / get / delete / getSignedUrl）
 * 不引入任何第三方依赖，仅使用 Node 内置 crypto / https。
 */
'use strict';

const crypto = require('crypto');
const https = require('https');

const MAX_SIGNED_URL_SECONDS = 600;

function clampExpires(seconds) {
  const n = Number(seconds);
  if (!Number.isFinite(n)) return MAX_SIGNED_URL_SECONDS;
  return Math.min(MAX_SIGNED_URL_SECONDS, Math.max(1, Math.floor(n)));
}

function encodeKeyPath(key) {
  return String(key).split('/').map((seg) => encodeURIComponent(seg)).join('/');
}

function assertValidObjectKey(key) {
  if (
    typeof key !== 'string' ||
    key.length === 0 ||
    key.startsWith('/') ||
    key.includes('..') ||
    key.includes('\\')
  ) {
    throw new Error('非法对象键（禁止路径穿越或以 / 开头）');
  }
}

function hmacSha1Hex(key, data) {
  return crypto.createHmac('sha1', String(key)).update(String(data)).digest('hex');
}

/**
 * 腾讯云 COS XML API 签名（公开规范）
 * 固定 nowSec 时输出完全可复现；secretKey 绝不出现在返回的授权串中。
 */
function signCosAuthorization({
  secretId,
  secretKey,
  method,
  pathname,
  queryParams = {},
  headers = {},
  keyTime,
  expiresInSeconds = 600,
  nowSec,
} = {}) {
  if (!secretId || !secretKey) {
    throw new Error('COS 存储凭证未配置');
  }

  let kt = keyTime;
  if (!kt) {
    const start = nowSec != null && Number.isFinite(Number(nowSec))
      ? Math.floor(Number(nowSec))
      : Math.floor(Date.now() / 1000);
    const ttl = clampExpires(expiresInSeconds);
    kt = `${start};${start + ttl}`;
  }

  const signKey = hmacSha1Hex(secretKey, kt);

  const rawPath = String(pathname == null ? '' : pathname).replace(/^\/+/, '');
  const uriPathname = `/${rawPath.split('/').map((seg) => encodeURIComponent(seg)).join('/')}`;

  const queryKeys = Object.keys(queryParams || {}).sort();
  const sortedQueryString = queryKeys
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(queryParams[k] == null ? '' : String(queryParams[k]))}`)
    .join('&');
  const urlParamList = queryKeys.join(';');

  const lowerHeaders = {};
  for (const [k, v] of Object.entries(headers || {})) {
    lowerHeaders[String(k).toLowerCase()] = v;
  }
  const headerKeys = Object.keys(lowerHeaders).sort();
  const sortedHeaderString = headerKeys
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(lowerHeaders[k] == null ? '' : String(lowerHeaders[k]).trim())}`)
    .join('&');
  const headerList = headerKeys.join(';');

  const httpString = [
    String(method || 'GET').toLowerCase(),
    uriPathname,
    sortedQueryString,
    sortedHeaderString,
  ].join('\n') + '\n';

  const httpStringSha1 = crypto.createHash('sha1').update(httpString).digest('hex');
  const stringToSign = ['sha1', kt, httpStringSha1, ''].join('\n');
  const signature = hmacSha1Hex(signKey, stringToSign);

  const authParams = {
    'q-sign-algorithm': 'sha1',
    'q-ak': String(secretId),
    'q-sign-time': kt,
    'q-key-time': kt,
    'q-header-list': headerList,
    'q-url-param-list': urlParamList,
    'q-signature': signature,
  };
  const authorization = Object.entries(authParams)
    .map(([k, v]) => `${k}=${v}`)
    .join('&');

  return {
    authorization,
    Authorization: authorization,
    authParams,
    signature,
    Signature: signature,
    keyTime: kt,
    KeyTime: kt,
    headerList,
    urlParamList,
  };
}

class MockAttachmentStorage {
  constructor({ bucket = 'test-private-bucket', baseUrl = 'https://mock-cos.local' } = {}) {
    this.provider = 'mock';
    this.bucket = bucket;
    this.baseUrl = baseUrl;
    this.objects = new Map();
    this.calls = [];
    this._signingSecret = crypto.randomBytes(32).toString('hex');
    this._failureQueue = new Map();
  }

  failNext(method, err) {
    const list = this._failureQueue.get(method) || [];
    list.push(err || new Error(`Mock storage ${method} failure`));
    this._failureQueue.set(method, list);
    return this;
  }

  _recordAndMaybeFail(name, payload) {
    this.calls.push({ method: name, ...payload });
    const queue = this._failureQueue.get(name);
    if (queue && queue.length > 0) {
      throw queue.shift();
    }
  }

  async put({ bucket, key, body, contentType } = {}) {
    this._recordAndMaybeFail('put', { bucket, key, body, contentType });
    const buf = Buffer.isBuffer(body) ? Buffer.from(body) : Buffer.from(body || '');
    this.objects.set(key, buf);
    return { key, etag: crypto.createHash('md5').update(buf).digest('hex') };
  }

  async get({ bucket, key } = {}) {
    this._recordAndMaybeFail('get', { bucket, key });
    if (!this.objects.has(key)) {
      const err = new Error('Mock object not found');
      err.code = 'NoSuchKey';
      throw err;
    }
    return Buffer.from(this.objects.get(key));
  }

  async delete({ bucket, key } = {}) {
    this._recordAndMaybeFail('delete', { bucket, key });
    this.objects.delete(key);
    return {};
  }

  async getSignedUrl({ bucket, key, expiresInSeconds = 600, method = 'GET', nowMs } = {}) {
    const ttl = clampExpires(expiresInSeconds);
    this._recordAndMaybeFail('getSignedUrl', {
      bucket,
      key,
      expiresInSeconds: ttl,
      requestMethod: method,
    });
    const b = bucket || this.bucket;
    const nowSec = Math.floor((nowMs != null && Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now()) / 1000);
    const expiresAt = nowSec + ttl;
    const signature = crypto
      .createHmac('sha256', this._signingSecret)
      .update(`${String(method).toUpperCase()}\n${b}\n${key}\n${expiresAt}`)
      .digest('hex');
    const base = String(this.baseUrl).replace(/\/+$/, '');
    return `${base}/${encodeURIComponent(b)}/${encodeKeyPath(key)}?Expires=${expiresAt}&Signature=${signature}`;
  }
}

class CosXmlStorage {
  constructor(options = {}) {
    const opts = options || {};
    const env = opts.env || process.env;
    this.provider = 'cos';
    this.secretId = opts.secretId || opts.COS_SECRET_ID || env.COS_SECRET_ID;
    this.secretKey = opts.secretKey || opts.COS_SECRET_KEY || env.COS_SECRET_KEY;
    this.bucket = opts.bucket || opts.COS_BUCKET || env.COS_BUCKET;
    this.region = opts.region || opts.COS_REGION || env.COS_REGION;
  }

  assertConfigured() {
    if (!this.secretId || !this.secretKey || !this.bucket || !this.region) {
      throw new Error('COS 存储凭证未配置');
    }
  }

  _host(bucket) {
    return `${bucket || this.bucket}.cos.${this.region}.myqcloud.com`;
  }

  _redact(text) {
    let s = String(text == null ? '' : text);
    for (const secret of [this.secretKey, this.secretId]) {
      if (secret && String(secret).length >= 4) {
        s = s.split(String(secret)).join('[REDACTED]');
      }
    }
    return s.slice(0, 300);
  }

  _httpsRequest({ bucket, method, path, headers = {}, body = null, allowStatuses = [] }) {
    return new Promise((resolve, reject) => {
      const req = https.request(
        {
          hostname: this._host(bucket),
          port: 443,
          method,
          path,
          headers,
          timeout: 30000,
        },
        (res) => {
          const chunks = [];
          res.on('data', (chunk) => {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          });
          res.on('error', (err) => {
            reject(new Error(this._redact(err && err.message)));
          });
          res.on('end', () => {
            const status = res.statusCode || 0;
            const buf = Buffer.concat(chunks);
            if ((status >= 200 && status < 300) || allowStatuses.includes(status)) {
              resolve({
                buffer: buf,
                status,
                etag: res.headers && res.headers.etag ? String(res.headers.etag).replace(/^"|"$/g, '') : null,
                requestId: res.headers && res.headers['x-cos-request-id'] ? String(res.headers['x-cos-request-id']) : null,
              });
            } else {
              reject(new Error(`COS ${method} 请求失败 (HTTP ${status}): ${this._redact(buf.toString('utf8'))}`));
            }
          });
        }
      );
      req.on('error', (err) => {
        reject(new Error(this._redact((err && err.message) || 'COS 网络请求失败')));
      });
      if (typeof req.setTimeout === 'function') {
        req.setTimeout(30000, () => {
          if (typeof req.destroy === 'function') req.destroy(new Error('COS 请求超时'));
        });
      }
      if (body) req.write(body);
      req.end();
    });
  }

  _buildAuth(method, key, headers = {}) {
    return signCosAuthorization({
      secretId: this.secretId,
      secretKey: this.secretKey,
      method,
      pathname: `/${key}`,
      headers,
      expiresInSeconds: MAX_SIGNED_URL_SECONDS,
    }).authorization;
  }

  async put({ bucket, key, body, contentType } = {}) {
    assertValidObjectKey(key);
    this.assertConfigured();
    const b = bucket || this.bucket;
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(body || '');
    const ct = contentType || 'application/octet-stream';
    const md5Hex = crypto.createHash('md5').update(buf).digest('hex');
    const md5Base64 = Buffer.from(md5Hex, 'hex').toString('base64');
    const authorization = this._buildAuth('PUT', key, { 'content-type': ct, 'content-md5': md5Base64 });
    const result = await this._httpsRequest({
      bucket: b,
      method: 'PUT',
      path: `/${encodeKeyPath(key)}`,
      headers: {
        'Content-Type': ct,
        'Content-Length': buf.length,
        'Content-MD5': md5Base64,
        Authorization: authorization,
      },
      body: buf,
    });
    const cleanEtag = result.etag ? String(result.etag).replace(/^"|"$/g, '') : null;
    // COS 非分片对象 ETag 为标准 32 位 MD5 hex；若返回标准 MD5 ETag 则强制比对本地 MD5，防传输篡改/截断静默落库
    if (cleanEtag && /^[0-9a-f]{32}$/i.test(cleanEtag) && cleanEtag.toLowerCase() !== md5Hex) {
      const err = new Error('COS 对象完整性校验失败（ETag 与本地 MD5 不一致）');
      err.code = 'ATTACHMENT_INTEGRITY_MISMATCH';
      throw err;
    }
    return { key, etag: result.etag, requestId: result.requestId };
  }

  async get({ bucket, key } = {}) {
    assertValidObjectKey(key);
    this.assertConfigured();
    const b = bucket || this.bucket;
    const authorization = this._buildAuth('GET', key);
    const result = await this._httpsRequest({
      bucket: b,
      method: 'GET',
      path: `/${encodeKeyPath(key)}`,
      headers: { Authorization: authorization },
    });
    return result.buffer;
  }

  async delete({ bucket, key } = {}) {
    assertValidObjectKey(key);
    this.assertConfigured();
    const b = bucket || this.bucket;
    const authorization = this._buildAuth('DELETE', key);
    await this._httpsRequest({
      bucket: b,
      method: 'DELETE',
      path: `/${encodeKeyPath(key)}`,
      headers: { Authorization: authorization },
      allowStatuses: [404],
    });
    return {};
  }

  async getSignedUrl({ bucket, key, expiresInSeconds = 600, method = 'GET', nowMs } = {}) {
    assertValidObjectKey(key);
    this.assertConfigured();
    const b = bucket || this.bucket;
    const ttl = clampExpires(expiresInSeconds);
    const nowSec = nowMs != null && Number.isFinite(Number(nowMs)) ? Math.floor(Number(nowMs) / 1000) : undefined;
    const { authParams } = signCosAuthorization({
      secretId: this.secretId,
      secretKey: this.secretKey,
      method,
      pathname: `/${key}`,
      expiresInSeconds: ttl,
      nowSec,
    });
    const qs = Object.entries(authParams)
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join('&');
    return `https://${this._host(b)}/${encodeKeyPath(key)}?${qs}`;
  }
}

function createStorageFromEnv(env = process.env) {
  const source = env || process.env;
  const driver = source.ATTACHMENT_STORAGE_DRIVER || 'cos';
  if (driver === 'mock') {
    if (source.NODE_ENV === 'production' && source.ALLOW_MOCK_STORAGE_IN_PROD !== 'true') {
      throw new Error('生产环境默认禁止启用 mock 附件存储驱动');
    }
    return new MockAttachmentStorage({
      bucket: source.COS_BUCKET || 'test-private-bucket',
      ...(source.COS_MOCK_BASE_URL ? { baseUrl: source.COS_MOCK_BASE_URL } : {}),
    });
  }
  if (driver === 'cos') {
    return new CosXmlStorage({ env: source });
  }
  throw new Error('不支持的附件存储驱动类型');
}

module.exports = {
  MockAttachmentStorage,
  CosXmlStorage,
  createStorageFromEnv,
  signCosAuthorization,
};
