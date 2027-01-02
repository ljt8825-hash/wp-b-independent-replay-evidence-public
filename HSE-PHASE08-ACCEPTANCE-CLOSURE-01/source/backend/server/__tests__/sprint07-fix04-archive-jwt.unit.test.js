'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const jwt = require('jsonwebtoken');

const ARCHIVE_DIR = path.resolve(__dirname, '..', 'scripts', '_archive');
const SCRIPTS = [
  '_r6_cmp_api_sql.js',
  '_r6_confirm_api.js',
  '_r6_gen_token.js',
  '_r6_probe_api.js',
  '_r6_probe_bc.js',
  '_r6_upload_api.js',
];
const TEST_SECRET = 'fix04-test-only-secret-0123456789abcdef';

function makePreload(tmpDir) {
  const preloadPath = path.join(tmpDir, 'archive-preload.cjs');
  const source = `'use strict';
const Module = require('module');
const fs = require('fs');
const origLoad = Module._load;
Module._load = function(request, parent, isMain) {
  if (/config[\\\\/]db(\\.js)?$/i.test(request)) {
    return { pool: { query: async () => ({ rows: [{ id: 1, employee_id: 1, employee_name: '测试', score_total: 1 }] }), end: async () => {} } };
  }
  return origLoad.apply(this, arguments);
};
global.fetch = async (url) => {
  console.error('TEST_FETCH_REACHED ' + String(url).replace(/\\?.*$/, ''));
  return {
    status: 200,
    ok: true,
    json: async () => ({ data: { list: [{ id: 1, employeeId: 1, employeeName: '测试', scoreTotal: 1 }], total: 0 } }),
    text: async () => '{"ok":true,"list":[]}',
  };
};
const origRead = fs.readFileSync;
fs.readFileSync = function(p) {
  if (String(p).endsWith('_r6_backfill_zhangzhonghua.xlsx')) return Buffer.from('fake-xlsx-fixture-for-test');
  return origRead.apply(fs, arguments);
};
`;
  fs.writeFileSync(preloadPath, source);
  return preloadPath;
}

function runScript(script, { secret, preloadPath } = {}) {
  const env = { ...process.env };
  delete env.JWT_SECRET;
  delete env.NODE_OPTIONS;
  if (secret !== undefined) env.JWT_SECRET = secret;
  const args = preloadPath ? ['-r', preloadPath, path.join(ARCHIVE_DIR, script)] : [path.join(ARCHIVE_DIR, script)];
  return spawnSync(process.execPath, args, { env, encoding: 'utf8', timeout: 30000 });
}

describe('Sprint-07-FIX04 WP-B：6 个归档脚本 JWT_SECRET 防回归真实执行测试', () => {
  let tmpDir;
  let preloadPath;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix04-archive-jwt-'));
    preloadPath = makePreload(tmpDir);
  });

  afterAll(() => {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  });

  test.each(SCRIPTS)('%s：缺失 JWT_SECRET 时 fail-closed 且不进入业务执行', (script) => {
    const r = runScript(script, { preloadPath });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('JWT_SECRET 未设置或为空');
    expect(r.stderr).not.toContain('ReferenceError');
    expect(r.stdout || '').toBe('');
    expect(r.stderr).not.toContain('TEST_FETCH_REACHED');
  });

  test.each(SCRIPTS)('%s：空字符串/空白 JWT_SECRET 时 fail-closed', (script) => {
    for (const secret of ['', '   ', '\t\n']) {
      const r = runScript(script, { secret, preloadPath });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain('JWT_SECRET 未设置或为空');
      expect(r.stderr).not.toContain('ReferenceError');
      expect(r.stderr).not.toContain('TEST_FETCH_REACHED');
    }
  });

  test.each(SCRIPTS)('%s：__REQUIRED_/please_change_this/placeholder 等占位符 fail-closed', (script) => {
    for (const secret of ['__REQUIRED_JWT_SECRET__', 'please_change_this_to_a_strong_random_secret', 'change-me', 'placeholder']) {
      const r = runScript(script, { secret, preloadPath });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain('JWT_SECRET 为占位符');
      expect(r.stderr).not.toContain('ReferenceError');
      expect(r.stderr).not.toContain('TEST_FETCH_REACHED');
    }
  });

  test('_r6_gen_token.js：配置有效 JWT_SECRET 后真实执行并签发可校验 JWT，输出不回显密钥', () => {
    const r = runScript('_r6_gen_token.js', { secret: TEST_SECRET });
    if (r.status !== 0) throw new Error('gen_token failed with status ' + r.status);
    const token = String(r.stdout || '').trim();
    let verified;
    try { verified = jwt.verify(token, TEST_SECRET); } catch (_) { throw new Error('gen_token output is not a valid JWT for configured secret'); }
    expect(verified.id).toBe(1);
    expect(verified.role).toBe('admin');
    expect(String(r.stdout || '')).not.toContain(TEST_SECRET);
    expect(String(r.stderr || '')).not.toContain(TEST_SECRET);
  });

  test.each(['_r6_cmp_api_sql.js', '_r6_confirm_api.js', '_r6_probe_api.js', '_r6_probe_bc.js', '_r6_upload_api.js'])(
    '%s：配置有效 JWT_SECRET 后真实走完执行路径，未回显密钥',
    (script) => {
      const r = runScript(script, { secret: TEST_SECRET, preloadPath });
      if (r.status !== 0) throw new Error(script + ' failed with status ' + r.status + ' :: ' + String(r.stderr || '').slice(0, 200));
      const out = String(r.stdout || '') + String(r.stderr || '');
      expect(out).not.toContain(TEST_SECRET);
      expect(out).not.toContain('ReferenceError');
      expect(r.stderr).toContain('TEST_FETCH_REACHED');
    }
  );

  test('归档脚本中不存在旧式 process.env.JWT_SECRET; 未赋值引用或硬编码 JWT 字面量赋值', () => {
    for (const script of SCRIPTS) {
      const src = fs.readFileSync(path.join(ARCHIVE_DIR, script), 'utf8');
      expect(src).not.toMatch(/(^|\n)\s*process\.env\.JWT_SECRET\s*;\s*if\s*\(/);
      expect(src).not.toMatch(/const\s+JWT_SECRET\s*=\s*['"]/);
    }
  });
});