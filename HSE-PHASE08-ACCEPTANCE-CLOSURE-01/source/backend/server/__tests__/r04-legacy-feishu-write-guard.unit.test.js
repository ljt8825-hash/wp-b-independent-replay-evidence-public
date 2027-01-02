'use strict';

const path = require('path');
const { spawnSync } = require('child_process');
const { pathToFileURL } = require('url');

describe('旧 Cloudflare Worker 飞书写入口默认停用保护', () => {
  const adapterPath = path.resolve(__dirname, '..', '..', 'grid-mobile-cloudflare', 'worker', 'storage', 'feishuAdapter.js');
  const href = pathToFileURL(adapterPath).href;

  test('未显式开启 LEGACY_FEISHU_WRITE_ENABLED 时 createRecords/updateRecord/batchDelete 均拒绝执行', () => {
    const code = `
      const mod = await import(${JSON.stringify(href)});
      for (const name of ['createRecords', 'updateRecord', 'batchDelete']) {
        const call = name === 'batchDelete'
          ? mod[name]({}, 'app', 'tbl', ['rec1'])
          : (name === 'updateRecord' ? mod[name]({}, 'app', 'tbl', 'rec1', { a: 1 }) : mod[name]({}, 'app', 'tbl', [{ a: 1 }]));
        try { await call; console.error('NO_THROW:' + name); process.exit(2); }
        catch (e) { if (e.code !== 'LEGACY_FEISHU_WRITE_DISABLED') { console.error('BAD_CODE:' + name + ':' + e.message); process.exit(3); } }
      }
      console.log('ALL_DENIED');
    `;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', timeout: 20000 });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('ALL_DENIED');
  });

  test('assertLegacyFeishuWriteEnabled 默认抛错，仅在明确 true 时放行且不发起网络请求', () => {
    const code = `
      const mod = await import(${JSON.stringify(href)});
      for (const env of [{}, { LEGACY_FEISHU_WRITE_ENABLED: 'false' }]) {
        try { mod.assertLegacyFeishuWriteEnabled(env); process.exit(2); } catch (e) { if (e.code !== 'LEGACY_FEISHU_WRITE_DISABLED') process.exit(3); }
      }
      mod.assertLegacyFeishuWriteEnabled({ LEGACY_FEISHU_WRITE_ENABLED: 'true' });
      console.log('GUARD_OK');
    `;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', timeout: 20000 });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('GUARD_OK');
  });
});