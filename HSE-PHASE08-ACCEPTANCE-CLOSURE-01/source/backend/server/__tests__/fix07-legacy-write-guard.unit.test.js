'use strict';

const path = require('path');
const { pathToFileURL } = require('url');

/**
 * FIX07 WP-B：旧 H5/Cloudflare Worker 写入入口收口验证。
 * 1) 适配器全部 5 个写函数在默认关闭时显式抛 LEGACY_FEISHU_WRITE_DISABLED，且不触发 fetch；
 * 2) Worker 路由入口对旧写路径返回 410 + 明确错误码，不静默丢弃；
 * 3) 只读路由不被误伤；仅当显式 LEGACY_FEISHU_WRITE_ENABLED === 'true' 才放行。
 */
function workerFile(rel) {
  return pathToFileURL(path.resolve(__dirname, '..', '..', 'grid-mobile-cloudflare', 'worker', rel)).href;
}

function runNodeModule(code) {
  const { spawnSync } = require('child_process');
  return spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', timeout: 30000 });
}

describe('FIX07 WP-B 旧 Worker 飞书写入口统一收口', () => {
  test('全部写函数默认 fail-closed：createRecords/updateRecord/batchDelete/ensureField/uploadMedia', () => {
    const code = `
      let fetchCalls = 0;
      globalThis.fetch = async () => { fetchCalls += 1; throw new Error('NETWORK_MUST_NOT_BE_CALLED'); };
      const mod = await import(${JSON.stringify(workerFile('storage/feishuAdapter.js'))});
      const cases = [
        ['createRecords', () => mod.createRecords({}, 'app', 'tbl', [{ a: 1 }])],
        ['updateRecord', () => mod.updateRecord({}, 'app', 'tbl', 'rec1', { a: 1 })],
        ['batchDelete', () => mod.batchDelete({}, 'app', 'tbl', ['rec1'])],
        ['ensureField', () => mod.ensureField({}, 'app', 'tbl', '新列', 1)],
        ['uploadMedia', () => mod.uploadMedia({}, new Uint8Array([1, 2, 3]), 'a.png', 'image/png')],
      ];
      for (const [name, call] of cases) {
        try { await call(); console.error('NO_THROW:' + name); process.exit(2); }
        catch (e) {
          if (e.code !== 'LEGACY_FEISHU_WRITE_DISABLED') { console.error('BAD_CODE:' + name + ':' + e.code + ':' + e.message); process.exit(3); }
        }
      }
      if (fetchCalls !== 0) { console.error('FETCH_CALLED:' + fetchCalls); process.exit(4); }
      console.log('ALL_FIVE_DENIED_NO_FETCH');
    `;
    const r = runNodeModule(code);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('ALL_FIVE_DENIED_NO_FETCH');
  });

  test('旧写路由默认 410 显式拒绝，只读路由保持可达且不误伤', () => {
    const code = `
      const worker = await import(${JSON.stringify(workerFile('index.js'))});
      const guard = await import(${JSON.stringify(workerFile('legacy-write-guard.js'))});
      const assert = (cond, msg) => { if (!cond) { console.error('ASSERT:' + msg); process.exit(2); } };
      const writePaths = [
        '/wps/records/create',
        '/api/mobile/upload',
        '/api/mobile/patrol/submit',
        '/api/mobile/patrol/attach',
        '/api/mobile/hazard/submit',
        '/api/mobile/hazard/assign',
        '/api/mobile/hazard/rectify',
        '/api/mobile/hazard/review',
        '/api/mobile/assign',
        '/api/mobile/assign/complete',
        '/api/mobile/wx/bind',
      ];
      for (const p of writePaths) {
        const res = await worker.default.fetch(new Request('https://legacy.invalid' + p, { method: 'POST' }), {}, {});
        assert(res.status === 410, 'status:' + p + ':' + res.status);
        const body = await res.json();
        assert(body.success === false && body.code === 'LEGACY_FEISHU_WRITE_DISABLED' && body.errorCode === 'LEGACY_FEISHU_WRITE_DISABLED' && body.path === p, 'body:' + p + ':' + JSON.stringify(body));
      }
      for (const p of ['/api/mobile/hazard/list', '/api/mobile/hazard/detail', '/api/mobile/patrol/meta']) {
        const res = await worker.default.fetch(new Request('https://legacy.invalid' + p, { method: 'GET' }), {}, {});
        assert(res.status !== 410, 'read_route_blocked:' + p);
      }
      assert(guard.isLegacyWriteRequest('POST', '/api/mobile/hazard/list') === false, 'read_post_allow');
      assert(guard.isLegacyWriteRequest('POST', '/api/mobile/hazard/submit') === true, 'write_post_block');
      assert(guard.isLegacyWriteRequest('GET', '/api/mobile/patrol/submit') === false, 'get_not_write');
      assert(guard.isLegacyWriteEnabled({ LEGACY_FEISHU_WRITE_ENABLED: 'false' }) === false, 'disabled_false');
      assert(guard.isLegacyWriteEnabled({ LEGACY_FEISHU_WRITE_ENABLED: 'true' }) === true, 'enabled_true');
      console.log('ROUTE_GUARD_OK');
    `;
    const r = runNodeModule(code);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('ROUTE_GUARD_OK');
  });

  test('显式开启时适配器守卫放行（不发起真实网络）', () => {
    const code = `
      const mod = await import(${JSON.stringify(workerFile('storage/feishuAdapter.js'))});
      mod.assertLegacyFeishuWriteEnabled({ LEGACY_FEISHU_WRITE_ENABLED: 'true' });
      console.log('EXPLICIT_TRUE_ALLOWED');
    `;
    const r = runNodeModule(code);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('EXPLICIT_TRUE_ALLOWED');
  });
});