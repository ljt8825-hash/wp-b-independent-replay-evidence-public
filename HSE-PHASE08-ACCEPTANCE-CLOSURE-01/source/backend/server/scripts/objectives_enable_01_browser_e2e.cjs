/**
 * OBJECTIVES-TARGET-DATA-ENABLE-01 · WP-08 真实浏览器端到端验证
 * 驱动：playwright-core 1.x + 本机 Chrome（headless，profile/cache 落 D 盘，避开 C 盘）。
 * 前置：隔离 dev 后端 5882（safety_dashboard_dev）+ vite 5299（vite.config.tv01.ts）。
 * 流程：目标责任书版本管理页进入 → UI 新建草稿 → UI 配置 10 指标（含三违=30）→
 *      UI 生效 → 刷新持久化 → 考核分析页（目标责任书 tab 读到真实目标 30 / 总览徽标）→
 *      Console/PageError/Network 收集 → 专用标记清理。
 */
const { createRequire } = require('node:module');
const path = require('node:path');
const fs = require('node:fs');

const require_ = createRequire(__filename);
const PW_DIR = (() => {
  const base = 'G:/hse-dashboard/安全看板vben/node_modules/.pnpm';
  const dirs = fs.readdirSync(base).filter((d) => d.startsWith('playwright-core@'));
  if (!dirs.length) throw new Error('playwright-core not found');
  return `${base}/${dirs[0]}/node_modules/playwright-core`;
})();
const { chromium } = require_(PW_DIR);

const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
];
const CHROME = CHROME_CANDIDATES.find((p) => fs.existsSync(p));
if (!CHROME) throw new Error('Chrome not found');

const ROOT = 'D:/hse-objectives-enable-01';
const EVIDENCE = `${ROOT}/docs/AI智能分析/OBJECTIVES-TARGET-DATA-ENABLE-01/evidence`;
fs.mkdirSync(EVIDENCE, { recursive: true });
const PROFILE = `${ROOT}/_tv01_browser/profile`;
const CACHE = `${ROOT}/_tv01_browser/cache`;
fs.mkdirSync(PROFILE, { recursive: true });
fs.mkdirSync(CACHE, { recursive: true });

const BASE = 'http://localhost:5299';
const results = [];
const consoleErrors = [];
const pageErrors = [];
const networkFailures = [];
let createdContractId = null;

function push(step, ok, detail) {
  results.push({ step, ok, detail: String(detail).slice(0, 400) });
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${step} | ${String(detail).slice(0, 180)}`);
}

async function shot(page, name) {
  await page.screenshot({ path: `${EVIDENCE}/${name}`, fullPage: false });
  console.log(`  [shot] ${name}`);
}

async function waitMessage(page, keyword, timeout = 8000) {
  try {
    await page.waitForSelector(`.n-message:has-text("${keyword}")`, { timeout });
    return true;
  } catch {
    // 降级：全局扫描 message 内容
    const texts = await page.locator('.n-message').allTextContents().catch(() => []);
    return texts.some((t) => t.includes(keyword));
  }
}

async function login(page) {
  await page.goto(`${BASE}/auth/login`, { waitUntil: 'domcontentloaded', timeout: 90000 });
  // dev 自动登录（VITE_DEV_USERNAME=admin）成功时会直接跳走；先判 URL 再等输入框
  await page.waitForTimeout(6000);
  if (!page.url().includes('/auth/login')) return 'already-logged-in';
  // 首次访问触发全量编译，放宽等待
  await page.waitForSelector('input', { timeout: 120000 }).catch(async () => {
    const body = await page.locator('body').innerText().catch(() => '(no body)');
    throw new Error('login page no input; url=' + page.url() + ' body=' + body.slice(0, 200));
  });
  await page.waitForTimeout(3000);
  if (!page.url().includes('/auth/login')) return 'already-logged-in';
  // 填账号密码（登录表单可能已预填 admin，显式输入覆盖）
  const userInput = page.locator('input').first();
  await userInput.fill('admin');
  const pwdInput = page.locator('input[type="password"]');
  await pwdInput.fill('admin123');
  await shot(page, '00-login-filled.png');
  // 滑块验证：把手为 div[name="captcha-action"]，拖到其父条最右
  const handle = page.locator('div[name="captcha-action"]').first();
  await handle.waitFor({ state: 'visible', timeout: 15000 });
  const hBox = await handle.boundingBox();
  const barBox = await handle.locator('xpath=..').boundingBox();
  if (!hBox || !barBox) throw new Error('slider handle/bar not found');
  await page.mouse.move(hBox.x + hBox.width / 2, hBox.y + hBox.height / 2);
  await page.mouse.down();
  const targetX = barBox.x + barBox.width - 5;
  for (let i = 1; i <= 14; i++) {
    await page.mouse.move(hBox.x + hBox.width / 2 + ((targetX - hBox.x - hBox.width / 2) * i) / 14, hBox.y + hBox.height / 2, { steps: 3 });
    await page.waitForTimeout(60);
  }
  await page.mouse.up();
  await page.waitForTimeout(1000);
  await shot(page, '00b-after-slider.png');
  // 点击登录
  await page.locator('button:has-text("登录")').first().click();
  await page.waitForTimeout(3000);
  await shot(page, '00c-after-login-click.png');
  const bodyAfter = await page.locator('body').innerText().catch(() => '');
  console.log('  [login-after-click URL]', page.url(), '| body:', bodyAfter.slice(0, 200).replace(/\s+/g, ' '));
  await page.waitForURL((u) => !String(u).includes('/auth/login'), { timeout: 30000 });
  await page.waitForTimeout(2000);
  return 'logged-in';
}

async function main() {
  const ctx = await chromium.launchPersistentContext(PROFILE, {
    headless: true,
    executablePath: CHROME,
    viewport: { width: 1440, height: 900 },
    args: ['--no-sandbox', '--disable-gpu', '--disable-crashpad', `--disk-cache-dir=${CACHE}`],
    env: { ...process.env, TMP: 'D:\\hse-objectives-enable-01\\_tv01_browser\\tmp', TEMP: 'D:\\hse-objectives-enable-01\\_tv01_browser\\tmp' },
  });
  fs.mkdirSync(`${ROOT}/_tv01_browser/tmp`, { recursive: true });
  const page = ctx.pages()[0] || await ctx.newPage();
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text().slice(0, 300));
  });
  page.on('pageerror', (err) => pageErrors.push(String(err).slice(0, 300)));
  page.on('requestfailed', (req) => {
    networkFailures.push(`${req.method()} ${req.url().slice(0, 120)} :: ${req.failure()?.errorText}`);
  });
  page.on('response', (res) => {
    if (res.status() >= 400 && res.url().includes('/api/')) {
      networkFailures.push(`HTTP${res.status()} ${res.request().method()} ${res.url().slice(0, 120)}`);
    }
  });

  const year = new Date().getFullYear();

  // 0. UI 登录（真实表单 + 滑块验证）
  const loginState = await login(page);
  push('UI 登录（admin + 滑块）', loginState === 'logged-in' || loginState === 'already-logged-in', loginState);

  // 1. 进入目标责任书版本管理页
  await page.goto(`${BASE}/objectives/target-version`, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForSelector('text=责任书编号', { timeout: 45000 });
  await page.waitForTimeout(1500);
  push('页面进入：目标责任书版本管理', true, 'table header rendered');
  await shot(page, '01-target-version-list.png');

  // 2. UI 新建版本（公司级草稿）
  await page.locator('button:has-text("新增")').first().click();
  await page.waitForSelector('.n-modal:has-text("新建目标责任书版本")', { timeout: 8000 });
  await shot(page, '02-create-modal.png');
  await page.locator('.n-modal button:has-text("保存")').click();
  const created = await waitMessage(page, '版本已创建');
  push('UI 新建草稿版本', created, 'modal save + message');
  await page.waitForTimeout(1500);
  await shot(page, '03-after-create-list.png');

  // 记录创建的 contract_no（专用标记 TV- 前缀）以便清理
  const rowText = await page.locator('.vxe-table--body-wrapper').first().innerText();
  const noMatch = rowText.match(/TV-\d{4}-\d{6}/);
  push('列表出现新草稿（TV- 编号）', !!noMatch, noMatch ? noMatch[0] : rowText.slice(0, 120));

  // 3. UI 配置指标（10 项全部确认；三违=30）
  await page.locator('button:has-text("配置指标")').first().click();
  await page.waitForSelector('.n-modal:has-text("指标配置")', { timeout: 8000 });
  await page.waitForTimeout(1200);
  const cards = page.locator('.indicator-edit-list .n-card');
  const cardCount = await cards.count();
  const indicatorValues = [0, 0, 0, 30, 95, 98, 5, 10, 80, 90]; // 目录序：事故/重大/指数/三违/培训/整改/高风险/驾驶/风险均分/网格
  for (let i = 0; i < cardCount; i++) {
    const card = cards.nth(i);
    const input = card.locator('.n-input-number input');
    await input.click({ clickCount: 3 });
    await input.fill(String(indicatorValues[i] ?? 0));
    await input.press('Tab');
    const select = card.locator('.n-base-selection').first();
    await select.click();
    await page.waitForTimeout(600);
    const opt = page.locator('.n-base-select-option:visible:has-text("已确认")').last();
    await opt.waitFor({ state: 'visible', timeout: 8000 });
    await opt.click();
    await page.waitForTimeout(350);
  }
  await shot(page, '04-indicators-configured.png');
  await page.locator('.n-modal button:has-text("保存指标")').click();
  const savedMsg = await waitMessage(page, '指标目标值已保存');
  push('UI 配置 10 指标并保存', savedMsg && cardCount === 10, `cards=${cardCount}`);
  await page.waitForTimeout(1200);

  // 4. UI 生效（popconfirm 确认）
  await page.locator('button:has-text("生效")').first().click();
  await page.waitForTimeout(600);
  const confirmBtn = page.locator('.n-popconfirm button').last();
  await confirmBtn.click();
  const activatedMsg = await waitMessage(page, '版本已生效');
  push('UI 生效版本', activatedMsg, 'popconfirm confirmed');
  await page.waitForTimeout(1800);
  await shot(page, '05-activated-signed.png');

  // 5. 刷新持久化
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('text=责任书编号', { timeout: 45000 });
  await page.waitForTimeout(1500);
  const afterReload = await page.locator('.vxe-table--body-wrapper').first().innerText();
  const persisted = afterReload.includes('生效中') && afterReload.includes('TV-');
  push('刷新后数据保留（生效中 + TV- 编号）', persisted, afterReload.slice(0, 150).replace(/\s+/g, ' '));
  await shot(page, '06-refresh-persisted.png');

  // 6. 详情查看（责任对象/指标/目标值）
  await page.locator('button:has-text("详情")').first().click();
  await page.waitForSelector('.n-modal:has-text("版本详情")', { timeout: 8000 });
  await page.waitForTimeout(800);
  const detailText = await page.locator('.n-modal').last().innerText();
  const detailOk = detailText.includes('三违次数控制') && detailText.includes('30') && detailText.includes('已确认');
  push('版本详情：指标/目标值/确认状态可见', detailOk, detailText.slice(0, 150).replace(/\s+/g, ' '));
  await shot(page, '07-version-detail.png');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(500);

  // 7. 考核分析页：目标责任书 tab 读取真实目标
  await page.goto(`${BASE}/overview/assessment-analysis`, { waitUntil: 'domcontentloaded', timeout: 90000 });
  await page.waitForSelector('.n-tabs', { timeout: 150000 }).catch(async () => {
    const body = await page.locator('body').innerText().catch(() => '(no body)');
    throw new Error('assessment no tabs; url=' + page.url() + ' body=' + body.slice(0, 250).replace(/\s+/g, ' '));
  });
  await page.waitForTimeout(2500);
  await page.locator('.n-tabs-tab:has-text("目标责任书")').click();
  await page.waitForTimeout(2000);
  const goalsText = await page.locator('.goals-association').innerText().catch(() => '');
  push('考核分析·目标责任书 tab：真实目标已接入（版本横幅+三违30+无未配置）',
    goalsText.includes('2026年度目标责任书') && goalsText.includes('生效中')
      && goalsText.includes('三违次数控制') && goalsText.includes('目标值')
      && goalsText.includes('30')
      && !goalsText.includes('暂无生效的目标责任书版本'),
    goalsText.slice(0, 220).replace(/\s+/g, ' '));
  await shot(page, '08-assessment-goals-real-target.png');

  // 8. 指标分析 tab：目标值列显示真实值（三违 30）
  await page.locator('.n-tabs-tab:has-text("指标分析")').click();
  await page.waitForTimeout(1800);
  const indicatorText = await page.locator('.n-data-table').first().innerText().catch(() => '');
  push('考核分析·指标分析 tab：三违目标 30', indicatorText.includes('30'), indicatorText.slice(0, 180).replace(/\s+/g, ' '));
  await shot(page, '09-assessment-indicator-analysis.png');

  // 9. 考核总览 tab
  await page.locator('.n-tabs-tab:has-text("考核总览")').click();
  await page.waitForTimeout(1800);
  const overviewText = await page.locator('.assessment-overview').innerText().catch(() => '');
  push('考核分析·考核总览 tab：三违目标 30 + 完成率非未配置',
    overviewText.includes('30') && !overviewText.includes('目标未配置'),
    overviewText.slice(0, 160).replace(/\s+/g, ' '));
  await shot(page, '10-assessment-overview.png');

  // 10. 路由重入（回到版本管理页）
  await page.goto(`${BASE}/objectives/target-version`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('text=责任书编号', { timeout: 45000 });
  await page.waitForTimeout(1200);
  push('路由重入：版本管理页正常', true, 're-entered');

  // 11. Console / PageError / Network 汇总
  const realConsoleErrors = consoleErrors.filter(
    (e) => !e.includes('favicon') && !e.includes('sourcemap') && !e.includes('DevTools'),
  );
  push('Console error = 0', realConsoleErrors.length === 0, realConsoleErrors.slice(0, 3).join(' | ') || 'clean');
  push('PageError = 0', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | ') || 'clean');
  push('API 网络失败 = 0', networkFailures.length === 0, networkFailures.slice(0, 3).join(' | ') || 'clean');

  // 12. 清理专用标记数据（TV- 前缀 + 本轮创建的生效版本）
  const { Client } = require_('pg');
  const client = new Client({
    host: process.env.PGHOST || '127.0.0.1',
    port: parseInt(process.env.PGPORT || '5432'),
    user: process.env.PGUSER || 'postgres',
    password: process.env.PGPASSWORD || undefined,
    database: 'safety_dashboard_dev',
  });
  try {
    await client.connect();
    const dbAssert = await client.query('SELECT current_database() AS db');
    if (dbAssert.rows[0].db !== 'safety_dashboard_dev') throw new Error('not dev db');
    // 清理全部 TV- 前缀专用测试版本（本服务独有编号前缀；真实数据无此前缀）
    const find = await client.query(
      `SELECT id FROM hse_target_contracts WHERE contract_no LIKE 'TV-%'`,
    );
    for (const r of find.rows) {
      await client.query('DELETE FROM hse_target_contract_indicators WHERE contract_id=$1', [r.id]);
      await client.query('DELETE FROM hse_target_contracts WHERE id=$1', [r.id]);
    }
    const residual = await client.query(
      `SELECT COUNT(*)::int AS c FROM hse_target_contracts WHERE contract_no LIKE 'TV-%'`,
    );
    push('清理专用测试版本（TV- 前缀零残留）', residual.rows[0].c === 0,
      `removed=${find.rows.length} (含本轮 ${noMatch ? noMatch[0] : 'n/a'})`);
  } finally {
    await client.end().catch(() => {});
  }

  const fails = results.filter((x) => !x.ok);
  fs.writeFileSync(`${EVIDENCE}/browser-result.json`, JSON.stringify({
    results, consoleErrors: realConsoleErrors, pageErrors, networkFailures,
  }, null, 2));
  console.log(`\n===== BROWSER SUMMARY: ${results.length - fails.length}/${results.length} PASS =====`);
  await ctx.close();
  process.exit(fails.length ? 1 : 0);
}

main().catch((e) => { console.error('BROWSER E2E ERROR:', e); process.exit(3); });
