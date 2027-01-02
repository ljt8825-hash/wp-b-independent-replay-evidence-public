'use strict';

/**
 * W2-A03：生产构建脚本契约（纯静态/AST 测试，不执行真实 vite build）。
 * 守护 build-prod.ps1 / build-prod.sh：默认 apps/web-naive、NODE_ENV=production、
 * 真实 dist 门禁（禁止控制/静态开关）、index.html 校验、非零退出透传。
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const SERVER_DIR = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(SERVER_DIR, '..');
const SCRIPTS_DIR = path.join(REPO_ROOT, '安全看板vben', 'scripts');
const PS1 = path.join(SCRIPTS_DIR, 'build-prod.ps1');
const SH = path.join(SCRIPTS_DIR, 'build-prod.sh');
const PS_EXE = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const GIT_BASH = 'C:\\Program Files\\Git\\bin\\bash.exe';
const TMP_ROOT = path.join('D:\\hse-temp-cache', 'temp', `w2-a03-script-contract-${process.pid}`);
const CHECKER_NAME = 'check-prod-mw-exclusion.mjs';
const FORBIDDEN_CONTROL_FLAG = '--expect' + '-mw';
const FORBIDDEN_STATIC_FLAG = '--static' + '-only';

function readScript(p) {
  return fs.readFileSync(p, 'utf8');
}

describe('W2-A03 build-prod 脚本契约（静态 + AST）', () => {
  let ps1;
  let sh;

  beforeAll(() => {
    fs.mkdirSync(TMP_ROOT, { recursive: true });
    ps1 = readScript(PS1);
    sh = readScript(SH);
  });

  afterAll(() => {
    fs.rmSync(TMP_ROOT, { recursive: true, force: true });
  });

  test('两脚本默认目标均为 apps/web-naive，默认构建路径绝不指向 apps/web-antd', () => {
    expect(ps1).toContain("'apps', 'web-naive'");
    expect(ps1).toContain('$AppDir = [System.IO.Path]::Combine($RepoRoot');
    expect(ps1).not.toMatch(/apps[\\/]+web-antd/i);
    expect(ps1).not.toContain("'web-antd'");
    expect(sh).toContain('APP_DIR="$REPO_ROOT/apps/web-naive"');
    expect(sh).not.toMatch(/apps[\\/]+web-antd/i);
    expect(sh).not.toContain('web-antd');
  });

  test('两脚本强制 NODE_ENV=production 并保留构建前清理 hook 变量', () => {
    expect(ps1).toContain("$env:NODE_ENV = 'production'");
    expect(ps1).toMatch(/Remove-Item Env:NODE_OPTIONS/);
    expect(ps1).toMatch(/Remove-Item Env:CODEBUDDY_SESSION_ID/);
    expect(sh).toContain('export NODE_ENV=production');
    expect(sh).toMatch(/^unset NODE_OPTIONS$/m);
    expect(sh).toMatch(/^unset CODEBUDDY_SESSION_ID$/m);
  });

  test('ps1 保留 RepoRoot 定位、Push-Location $AppDir 与 vite build --mode production', () => {
    expect(ps1).toContain('pnpm-workspace.yaml');
    expect(ps1).toContain('Push-Location -LiteralPath $AppDir');
    expect(ps1).toContain('Pop-Location');
    expect(ps1).toContain('& $ViteCmd build --mode production');
    expect(ps1).toContain('$buildExit = $LASTEXITCODE');
    expect(ps1).toMatch(/\$ViteCmd\s*=\s*\[System\.IO\.Path\]::Combine\(\$RepoRoot, 'node_modules', '\.bin', 'vite\.cmd'\)/);
  });

  test('两脚本对真实 dist 调用 check-prod-mw-exclusion.mjs --dist，且不包含控制/静态开关', () => {
    expect(ps1).toContain('check-prod-mw-exclusion.mjs');
    expect(ps1).toContain('& node $CheckerScript --dist $DistFull');
    expect(ps1).toContain('if ($LASTEXITCODE -ne 0)');
    expect(sh).toContain(`CHECKER="$APP_DIR/scripts/${CHECKER_NAME}"`);
    expect(sh).toContain('if ! node "$CHECKER" --dist "$DIST_DIR"; then');
    expect(ps1).not.toContain(FORBIDDEN_CONTROL_FLAG);
    expect(ps1).not.toContain(FORBIDDEN_STATIC_FLAG);
    expect(sh).not.toContain(FORBIDDEN_CONTROL_FLAG);
    expect(sh).not.toContain(FORBIDDEN_STATIC_FLAG);
  });

  test('两脚本校验 dist/index.html 存在且失败分支非零退出（构建退出码透传）', () => {
    expect(ps1).toContain("'index.html'");
    expect(ps1).toContain('Test-Path -LiteralPath $IndexHtml -PathType Leaf');
    expect(ps1).toContain('exit $buildExit');
    expect(ps1).toContain('exit 1');
    expect(ps1).toContain('exit 2');
    expect(ps1).toContain('exit 3');
    expect(sh).toContain('[ ! -f "$DIST_DIR/index.html" ]');
    expect(sh).toContain('exit "$BUILD_EXIT"');
    expect(sh).toContain('exit 1');
    expect(sh).toContain('exit 2');
    expect(sh).toContain('exit 3');
    expect(sh).toContain('set -euo pipefail');
  });

  test('两脚本保留 dist 备份为 move 语义（dist.bak.{timestamp}）', () => {
    expect(ps1).toContain('Move-Item -LiteralPath $DistDir');
    expect(ps1).toContain("'dist.bak.'");
    expect(sh).toContain('mv "$DIST_DIR" "$BAK"');
    expect(sh).toContain('dist.bak.');
  });

  test('PowerShell AST 解析 build-prod.ps1：Errors.Count === 0', () => {
    expect(fs.existsSync(PS_EXE)).toBe(true);
    const cmd = [
      '$errors = $null',
      '$tokens = $null',
      `[void][System.Management.Automation.Language.Parser]::ParseFile(${JSON.stringify(PS1)}, [ref]$tokens, [ref]$errors)`,
      'Write-Output $errors.Count',
    ].join('; ');
    const r = spawnSync(PS_EXE, ['-NoProfile', '-NonInteractive', '-Command', cmd], {
      encoding: 'utf8',
      timeout: 30000,
      cwd: TMP_ROOT,
      env: { ...process.env, TEMP: TMP_ROOT, TMP: TMP_ROOT },
    });
    expect(r.status).toBe(0);
    expect(String(r.stderr || '').trim()).toBe('');
    expect(Number(String(r.stdout || '').trim())).toBe(0);
  });

  test('Git Bash bash -n 解析 build-prod.sh：退出码 0 且无 stderr', () => {
    expect(fs.existsSync(GIT_BASH)).toBe(true);
    const bashPath = SH.replace(/\\/g, '/');
    const r = spawnSync(GIT_BASH, ['-n', bashPath], {
      encoding: 'utf8',
      timeout: 30000,
      cwd: TMP_ROOT,
      env: { ...process.env, TEMP: TMP_ROOT, TMP: TMP_ROOT },
    });
    expect(r.status).toBe(0);
    expect(String(r.stderr || '').trim()).toBe('');
  });
});