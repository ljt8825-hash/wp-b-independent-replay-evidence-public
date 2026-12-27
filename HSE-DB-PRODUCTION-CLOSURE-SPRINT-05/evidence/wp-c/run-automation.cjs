const fs = require('fs');
const path = require('path');
const automator = require('D:/hse-temp-cache/wave2-closure-sprint-05/tools/node_modules/miniprogram-automator');
const outDir = 'D:/hse-temp-cache/wave2-closure-sprint-05/evidence/wp-c';
const session = JSON.parse(fs.readFileSync('D:/hse-temp-cache/wave2-closure-sprint-05/evidence/mp-session.json', 'utf8'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const exceptions = [];
const consoles = [];

async function snap(miniProgram, name) {
  const p = path.join(outDir, `shot-${name}.png`);
  await miniProgram.screenshot({ path: p });
  return p;
}
async function inspect(miniProgram, page, name) {
  let data = {};
  try { data = await page.data(); } catch (e) { data = { _error: e.message }; }
  const keys = Object.keys(data || {});
  const summary = {};
  for (const k of ['loading', 'error', 'message', 'records', 'items', 'groups', 'todos', 'admins', 'managers', 'others', 'employee', 'summary', 'totals', 'candidates']) {
    if (k in data) {
      const v = data[k];
      summary[k] = Array.isArray(v) ? { length: v.length, sample: v[0] ? Object.keys(v[0]).slice(0, 8) : [] } : (typeof v === 'object' && v !== null ? Object.keys(v) : v);
    }
  }
  const shot = await snap(miniProgram, name);
  return { name, path: page.path, dataKeys: keys.slice(0, 40), summary, screenshot: path.basename(shot) };
}

(async () => {
  let miniProgram;
  try {
    miniProgram = await automator.connect({ wsEndpoint: 'ws://127.0.0.1:9420', timeout: 60000 });
    await sleep(5000);
    miniProgram.on('exception', (e) => exceptions.push(String(e && (e.message || e))).slice(0, 300));
    miniProgram.on('console', (e) => { if (e && (e.type === 'error' || e.type === 'warn')) consoles.push(String(e.args ? e.args.join(' ') : e).slice(0, 300)); });
    await miniProgram.evaluate(function (s) { wx.setStorageSync('hse_mp_session', s); return wx.getStorageSync('hse_mp_session'); }, session);
    await sleep(500);
    console.log('session injected');

    const pages = [
      ['home', '/pages/home/home'],
      ['me', '/pages/me/me'],
      ['hazard-list', '/pages/hazard/list/list'],
      ['training-home', '/pages/training/home/home'],
      ['records', '/pages/records/records'],
      ['check', '/pages/check/check'],
      ['person', '/pages/person/person'],
    ];
    for (const [name, route] of pages) {
      let page;
      try {
        page = await miniProgram.reLaunch(route);
      } catch (e) {
        page = await miniProgram.navigateTo(route).catch(() => null);
      }
      await sleep(3500);
      let cur = null;
      try { cur = await miniProgram.currentPage(); } catch (_) {}
      if (!cur) {
        // reLaunch on tab page may keep current; use currentPage
        cur = await miniProgram.currentPage();
      }
      const info = await inspect(miniProgram, cur, name);
      info.requestedRoute = route;
      results.push(info);
      console.log('page done', name, cur.path, JSON.stringify(info.summary));
    }

    // 异常处理：破坏 token 后打开 me 页面，应清理失效会话并跳转登录页，不得静默成功
    const badSession = { ...session, token: 'invalid.token.value' };
    await miniProgram.evaluate(function (s) { wx.setStorageSync('hse_mp_session', s); return true; }, badSession);
    await miniProgram.evaluate(function () { wx.reLaunch({ url: '/pages/me/me' }); return true; });
    await sleep(6000);
    const badPage = await miniProgram.currentPage();
    const badData = await badPage.data().catch(() => ({}));
    const badShot = await snap(miniProgram, 'invalid-token');
    const storedAfter = await miniProgram.evaluate(function () { return wx.getStorageSync('hse_mp_session'); });
    results.push({ name: 'invalid-token', path: badPage.path, dataKeys: Object.keys(badData || {}), screenshot: path.basename(badShot), sessionCleared: !storedAfter || !storedAfter.token, storedType: typeof storedAfter });

    // 恢复会话
    await miniProgram.evaluate(function (s) { wx.setStorageSync('hse_mp_session', s); return true; }, session);
    await sleep(300);
    const info = await miniProgram.systemInfo();
    const out = { ok: true, connected: true, systemInfo: { model: info.model, platform: info.platform, SDKVersion: info.SDKVersion, system: info.system }, pages: results, exceptions, consoleWarnings: consoles.slice(0, 30) };
    fs.writeFileSync(path.join(outDir, 'automation-results.json'), JSON.stringify(out, null, 2));
    console.log(JSON.stringify({ ok: true, pages: results.map((r) => ({ name: r.name, path: r.path, screenshot: r.screenshot, summary: r.summary, sessionCleared: r.sessionCleared })), exceptions: exceptions.slice(0, 5) }, null, 2));
    await miniProgram.disconnect().catch(() => {});
  } catch (e) {
    fs.writeFileSync(path.join(outDir, 'automation-error.json'), JSON.stringify({ ok: false, error: e && (e.stack || e.message || String(e)) }, null, 2));
    console.error('AUTOMATION_FAILED', e && (e.stack || e.message || e));
    try { if (miniProgram) await miniProgram.disconnect(); } catch (_) {}
    process.exitCode = 1;
  }
})();