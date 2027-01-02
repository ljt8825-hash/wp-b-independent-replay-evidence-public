/**
 * HSE-SAFETY-OVERVIEW-REAL-IMPLEMENTATION-01 · WP-06 真实浏览器端到端验证
 * 驱动：playwright-core + 本机 Chrome（headless，profile/cache 落 D 盘，避开 C 盘）。
 * 前置：隔离 dev 后端 5882（safety_dashboard_dev）+ vite 5299（vite.config.ov01.ts）。
 * 流程：UI 登录（滑块）→ 进入 /overview/safety-overview → A/B/C/D/E 区真实数据断言
 *      （隐患 119/三违 2534/事故 56 与库内实测一致）→ 周期切换 → 路由重入 →
 *      快捷入口跳转 → 刷新 → Console/PageError/Network 收集（本任务只读，无测试数据残留）。
 */
const { createRequire } = require('node:module');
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

const ROOT = 'D:/hse-overview-01';
const EVIDENCE = `${ROOT}/docs/AI智能分析/HSE-SAFETY-OVERVIEW-REAL-IMPLEMENTATION-01/evidence`;
fs.mkdirSync(EVIDENCE, { recursive: true });
const BROWSER_DIR = `${ROOT}/_ov01_browser`;
const PROFILE = `${BROWSER_DIR}/profile`;
const CACHE = `${BROWSER_DIR}/cache`;
fs.mkdirSync(PROFILE, { recursive: true });
fs.mkdirSync(CACHE, { recursive: true });
fs.mkdirSync(`${BROWSER_DIR}/tmp`, { recursive: true });

const BASE = 'http://localhost:5299';
const results = [];
const consoleErrors = [];
const pageErrors = [];
const networkFailures = [];

function push(step, ok, detail) {
  results.push({ step, ok, detail: String(detail).slice(0, 400) });
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${step} | ${String(detail).slice(0, 180)}`);
}

async function shot(page, name) {
  await page.screenshot({ path: `${EVIDENCE}/${name}`, fullPage: false });
  console.log(`  [shot] ${name}`);
}

async function login(page) {
  await page.goto(`${BASE}/auth/login`, { waitUntil: 'domcontentloaded', timeout: 90000 });
  await page.waitForTimeout(6000);
  if (!page.url().includes('/auth/login')) return 'already-logged-in';
  await page.waitForSelector('input', { timeout: 120000 }).catch(async () => {
    const body = await page.locator('body').innerText().catch(() => '(no body)');
    throw new Error('login page no input; url=' + page.url() + ' body=' + body.slice(0, 200));
  });
  await page.waitForTimeout(3000);
  if (!page.url().includes('/auth/login')) return 'already-logged-in';
  await page.locator('input').first().fill('admin');
  await page.locator('input[type="password"]').fill('admin123');
  await shot(page, '00-login-filled.png');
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
  await page.locator('button:has-text("登录")').first().click();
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
    env: { ...process.env, TMP: `${BROWSER_DIR}\\tmp`, TEMP: `${BROWSER_DIR}\\tmp` },
  });
  const page = ctx.pages()[0] || (await ctx.newPage());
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

  // 0. UI 登录
  const loginState = await login(page);
  push('UI 登录（admin + 滑块）', loginState === 'logged-in' || loginState === 'already-logged-in', loginState);

  // 1. 进入安全总览页
  await page.goto(`${BASE}/overview/safety-overview`, { waitUntil: 'domcontentloaded', timeout: 90000 });
  await page.waitForSelector('[data-testid="ov-meta"]', { timeout: 60000 });
  await page.waitForTimeout(2500);
  const metaText = await page.locator('[data-testid="ov-meta"]').innerText();
  push('页面进入：安全总览（A 区概况渲染）', metaText.includes('统计周期'), metaText.slice(0, 120).replace(/\s+/g, ' '));
  await shot(page, '01-overview-top.png');

  // 2. B 区核心指标：真实数值断言（与 dev 库实测一致）
  const statsText = await page.locator('[data-testid="ov-stats"]').innerText();
  push('B 区隐患总量=119（真实接口）', statsText.includes('119'), statsText.slice(0, 150).replace(/\s+/g, ' '));
  // FIX-01 WP-01 清理后：14 条 E2E 三违已删，2534→2520
  push('B 区三违数量=2520（活表，E2E 残留 14 条已清理）', statsText.includes('2520') && !statsText.includes('2534'), 'violation_records');
  push('B 区事故事件=56', statsText.includes('56'), 'accidents');
  await shot(page, '02-overview-stats.png');

  // 3. A 区完整性：9 域正常标签
  const integrityText = await page.locator('[data-testid="ov-integrity"]').allInnerTexts().catch(() => []);
  const okTag = integrityText.find((t) => t.includes('个业务域正常'));
  push('A 区完整性标签（9 域正常）', Boolean(okTag && okTag.includes('9')), integrityText.join('|').slice(0, 120));

  // 4. C 区目标责任落实：未配置语义
  const targetsText = await page.locator('[data-testid="ov-targets"]').innerText();
  const unconfigured = targetsText.includes('尚未配置') || targetsText.includes('未配置');
  push('C 区目标未配置语义（不以默认值冒充）', unconfigured, targetsText.slice(0, 150).replace(/\s+/g, ' '));
  await shot(page, '03-overview-targets-unconfigured.png');

  // 5. D 区组织情况：分层展示 + 真实组织名
  const orgText = await page.locator('[data-testid="ov-org"]').innerText();
  push('D 区组织分层（公司/部门/乡镇作业中心）', orgText.includes('公司') && orgText.includes('乡镇作业中心'), orgText.slice(0, 150).replace(/\s+/g, ' '));
  push('D 区真实组织名（宁津项目公司）', orgText.includes('宁津项目公司'), 'hse_org_unit');
  // FIX-01 WP-01：组织区不再受 E2E 测试组织污染
  push('D 区无 E2E 测试组织残留（E2E公司/IMPL03E2E/impl04E2E 不出现）', !orgText.includes('E2E公司') && !orgText.includes('IMPL03E2E') && !orgText.includes('impl04E2E'), orgText.slice(0, 150).replace(/\s+/g, ' '));
  await shot(page, '04-overview-org.png');

  // 6. E 区快捷入口
  const entriesText = await page.locator('[data-testid="ov-entries"]').innerText();
  push('E 区快捷入口齐全', ['隐患排查治理', '三违台账', '事故管理', '考核分析'].every((k) => entriesText.includes(k)), entriesText.slice(0, 150).replace(/\s+/g, ' '));
  await shot(page, '05-overview-entries.png');

  // 7. 周期切换（11 月）：固定头部遮挡使 hit-test 点击不可行，改 DOM click 打开
  //    下拉 + 滚动虚拟列表挂载「11月」选项后 DOM click（NSelect 虚拟滚动只挂载前 ~10 项）
  const monthSel = page.locator('[data-testid="ov-meta"] .n-base-selection').nth(1);
  await monthSel.scrollIntoViewIfNeeded();
  await page.waitForTimeout(600);
  await monthSel.evaluate((el) => el.click());
  await page.waitForTimeout(900);
  const menu = page.locator('.n-base-select-menu:visible');
  await menu.locator('.n-virtual-list').evaluate((el) => { el.scrollTop = 400; });
  await page.waitForTimeout(500);
  const opt = menu.locator('.n-base-select-option:has-text("11月")').last();
  await opt.evaluate((el) => el.click());
  await page.waitForTimeout(2500);
  const metaAfter = await page.locator('[data-testid="ov-meta"]').innerText();
  push('周期切换：2026年11月', metaAfter.includes('2026年11月'), metaAfter.slice(0, 120).replace(/\s+/g, ' '));
  await shot(page, '06-overview-month-switch.png');

  // 8. 路由重入
  await page.goto(`${BASE}/overview/assessment-analysis`, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(2500);
  await page.goto(`${BASE}/overview/safety-overview`, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForSelector('[data-testid="ov-meta"]', { timeout: 60000 });
  await page.waitForTimeout(2000);
  push('路由重入正常', (await page.locator('[data-testid="ov-stats"]').count()) === 1, page.url());

  // 9. 刷新
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForSelector('[data-testid="ov-stats"]', { timeout: 60000 });
  await page.waitForTimeout(2000);
  const statsAfter = await page.locator('[data-testid="ov-stats"]').innerText();
  push('刷新后数据仍在（真实接口非内存态）', statsAfter.includes('119'), statsAfter.slice(0, 100).replace(/\s+/g, ' '));
  await shot(page, '07-overview-after-refresh.png');

  // 10. 快捷入口跳转（点击隐患排查治理 → /hazards/list）
  //     固定头部遮挡 hit-test，与第 7 步同款 DOM click 绕过
  const entryBtn = page
    .locator('[data-testid="ov-entries"] button:has-text("隐患排查治理")')
    .first();
  await entryBtn.scrollIntoViewIfNeeded();
  await page.waitForTimeout(600);
  await entryBtn.evaluate((el) => el.click());
  await page.waitForTimeout(3500);
  push('快捷入口跳转：/hazards/list', page.url().includes('/hazards/list'), page.url());
  await page.goBack();
  await page.waitForTimeout(2000);

  // 11. Console/PageError/Network 汇总
  push('Console 错误=0', consoleErrors.length === 0, `count=${consoleErrors.length} ${consoleErrors[0] || ''}`);
  push('PageError=0', pageErrors.length === 0, `count=${pageErrors.length} ${pageErrors[0] || ''}`);
  push('网络失败/4xx=0', networkFailures.length === 0, `count=${networkFailures.length} ${networkFailures[0] || ''}`);

  const pass = results.filter((x) => x.ok).length;
  console.log(`\nSUMMARY: ${pass}/${results.length} PASS`);
  console.log(`consoleErrors=${consoleErrors.length} pageErrors=${pageErrors.length} networkFailures=${networkFailures.length}`);
  fs.writeFileSync(
    `${EVIDENCE}/ov01_browser_result.json`,
    JSON.stringify({ summary: `${pass}/${results.length}`, consoleErrors, pageErrors, networkFailures, results }, null, 2),
  );
  await ctx.close();
  process.exit(pass === results.length ? 0 : 1);
}

main().catch((e) => {
  console.error('E2E FAILED:', e.message);
  process.exit(1);
});
