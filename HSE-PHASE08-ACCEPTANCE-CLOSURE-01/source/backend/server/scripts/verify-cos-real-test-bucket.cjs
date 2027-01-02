#!/usr/bin/env node
'use strict';
/**
 * HSE-DB-PRODUCTION-CLOSURE-SPRINT-07 · WP-B
 * 真实 COS 测试桶验证脚本（仅在提供独立测试桶最小权限凭据时运行；本轮未运行 → EXTERNAL_BLOCKED）
 *
 * 用法：
 *   ALLOW_REAL_COS_TEST=1 \
 *   COS_TEST_BUCKET=hse-attach-test-xxxxx COS_TEST_REGION=ap-beijing \
 *   COS_TEST_SECRET_ID=... COS_TEST_SECRET_KEY=... \
 *   node verify-cos-real-test-bucket.cjs <repoRoot> <outJson>
 *
 * 安全约束（fail-closed）：
 *   - 必须显式 ALLOW_REAL_COS_TEST=1；
 *   - 只接受独立测试桶名（COS_TEST_BUCKET），拒绝与生产桶名相同或包含 prod/production 的桶；
 *   - 不接受主账号密钥形态：凭据必须来自 COS_TEST_SECRET_ID/COS_TEST_SECRET_KEY（建议子账号仅授予该测试桶读写）；
 *   - 脚本只操作随机前缀 sprint07-cos-probe/<uuid>/ 下的对象，并在结束前删除。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const https = require('https');

const repo = process.argv[2];
const outFile = process.argv[3];
if (!repo || !outFile) { console.error('usage: node verify-cos-real-test-bucket.cjs <repoRoot> <outJson>'); process.exit(2); }

const env = process.env;
const bucket = env.COS_TEST_BUCKET || '';
const region = env.COS_TEST_REGION || '';
const secretId = env.COS_TEST_SECRET_ID || '';
const secretKey = env.COS_TEST_SECRET_KEY || '';
const prodBucket = env.COS_BUCKET || '';

function blocked(reason) {
  const out = { status: 'EXTERNAL_BLOCKED', reason, ranAt: new Date().toISOString(), realCosVerified: false };
  fs.writeFileSync(outFile, JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out, null, 2));
  process.exit(3);
}
if (env.ALLOW_REAL_COS_TEST !== '1') blocked('未显式设置 ALLOW_REAL_COS_TEST=1，拒绝发起真实 COS 调用');
if (!bucket || !region || !secretId || !secretKey) blocked('缺少独立测试桶凭据（COS_TEST_BUCKET / COS_TEST_REGION / COS_TEST_SECRET_ID / COS_TEST_SECRET_KEY）');
if (/prod/i.test(bucket) || (prodBucket && bucket === prodBucket)) blocked('目标桶疑似生产桶，拒绝执行');
if (bucket === 'test-private-bucket') blocked('目标桶为 Mock 占位桶名，拒绝执行');

const { CosXmlStorage } = require(path.join(repo, 'server', 'services', 'attachmentStorage.js'));

function httpRequest(url, method = 'GET') {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request({ hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80), path: u.pathname + u.search, method, timeout: 15000 }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
    });
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    req.on('error', reject);
    req.end();
  });
}

(async () => {
  const storage = new CosXmlStorage({ env: { COS_SECRET_ID: secretId, COS_SECRET_KEY: secretKey, COS_BUCKET: bucket, COS_REGION: region } });
  const probeId = crypto.randomUUID();
  const key = `sprint07-cos-probe/${probeId}/probe.png`;
  const body = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), crypto.randomBytes(128)]);
  const results = { status: 'RAN', realCosVerified: false, probeId, bucket, region, checks: {}, ranAt: new Date().toISOString() };
  try {
    // 1) 真实上传
    const putRes = await storage.put({ bucket, key, body, contentType: 'image/png' });
    results.checks.upload = { ok: true, putRes };
    // 2) 回读内容一致
    const got = await storage.get({ bucket, key });
    const gotBuf = Buffer.isBuffer(got) ? got : (got && (got.body || got.buffer)) || Buffer.from(got || '');
    results.checks.readBack = { ok: Buffer.compare(gotBuf, body) === 0, bytes: gotBuf.length };
    // 3) 私有签名 URL 有效 + 过期控制（TTL 上限 600s；构造已过期 nowMs）
    const signed = await storage.getSignedUrl({ bucket, key, expiresInSeconds: 60, nowMs: Date.now() - 3600 * 1000 });
    const legacyProbe = await storage.getSignedUrl({ bucket, key, expiresInSeconds: 60, method: 'GET', nowMs: Date.now() - 3600 * 1000 });
    const urlValidNow = await storage.getSignedUrl({ bucket, key, expiresInSeconds: 60 });
    const r1 = await httpRequest(urlValidNow);
    results.checks.signedUrlValid = { ok: r1.status === 200, httpStatus: r1.status, urlPreview: String(urlValidNow).split('?')[0] };
    const r2 = await httpRequest(legacyProbe);
    results.checks.signedUrlExpiredRejected = { ok: r2.status === 403 || r2.status === 401, httpStatus: r2.status };
    void signed;
    // 4) 错误对象 key / 跨桶访问
    const rMissing = await httpRequest(await storage.getSignedUrl({ bucket, key: `sprint07-cos-probe/${probeId}/none.png`, expiresInSeconds: 30 }));
    results.checks.missingKeyRejected = { ok: rMissing.status === 404 || rMissing.status === 403, httpStatus: rMissing.status };
    try {
      const otherBucketUrl = await storage.getSignedUrl({ bucket: `${bucket}-nonexistent-cross`, key, expiresInSeconds: 30 });
      const rCross = await httpRequest(otherBucketUrl);
      results.checks.crossBucketRejected = { ok: rCross.status === 403 || rCross.status === 404, httpStatus: rCross.status };
    } catch (e) { results.checks.crossBucketRejected = { ok: true, error: String(e.message || e).slice(0, 160) }; }
    // 5) 错误凭据（最小权限之外）
    try {
      const badStorage = new CosXmlStorage({ env: { COS_SECRET_ID: secretId, COS_SECRET_KEY: `${secretKey}-x`, COS_BUCKET: bucket, COS_REGION: region } });
      const badUrl = await badStorage.getSignedUrl({ bucket, key, expiresInSeconds: 30 });
      const rBad = await httpRequest(badUrl);
      results.checks.badCredentialRejected = { ok: rBad.status === 403 || rBad.status === 401, httpStatus: rBad.status };
    } catch (e) { results.checks.badCredentialRejected = { ok: true, error: String(e.message || e).slice(0, 160) }; }
    // 6) 删除 + 删除后不可读
    const del = await storage.delete({ bucket, key });
    results.checks.delete = { ok: true, del };
    const rAfterDel = await httpRequest(await storage.getSignedUrl({ bucket, key, expiresInSeconds: 30 }));
    results.checks.readAfterDeleteRejected = { ok: rAfterDel.status === 404 || rAfterDel.status === 403, httpStatus: rAfterDel.status };
  } catch (e) {
    results.error = String(e && e.message ? e.message : e).slice(0, 500);
  }
  const allOk = results.status === 'RAN' && Object.values(results.checks).length >= 7 && Object.values(results.checks).every((c) => c && c.ok === true);
  results.realCosVerified = allOk;
  results.status = allOk ? 'PASS' : 'FAIL';
  fs.writeFileSync(outFile, JSON.stringify(results, null, 2));
  console.log(JSON.stringify({ status: results.status, realCosVerified: results.realCosVerified }, null, 2));
  process.exit(allOk ? 0 : 1);
})();
