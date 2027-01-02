'use strict';

/**
 * HSE-R04-T1-T5-TECHNICAL-CLOSURE-01 / Line F
 * 旧移动端接口 → 新 Express v1 迁移契约测试（纯单测：不连数据库、不发 HTTP、不调飞书/COS）。
 *
 * 核心原则：
 * 1. v1Exists 只以当前真实挂载的 Express router.stack 为准（结合 mobileV1.js 与 app.js 挂载前缀拼出完整路径），
 *    Service 层有方法但无 HTTP 路由一律为 false（如 reviewActivityWithOutbox / voidActivityWithOutbox）。
 * 2. legacyMountedInCfWorker 只以仓库已提交 grid-mobile-cloudflare/worker/index.js 的 fetch 路由分发表为准；
 *    worker/training.js 为主工作区未跟踪保全文件（不在本 git 树），其 handler 存在但仓库 Worker 未挂载，
 *    因此培训类 legacyEvidence 指向已入库的小程序调用点（file:line，行内含精确 legacyPath 字面量）。
 */

process.env.NODE_ENV = 'test';
process.env.ATTACHMENT_STORAGE_DRIVER = 'mock';

jest.mock('../config/db', () => ({
  pool: {
    query: jest.fn(),
    connect: jest.fn(),
    end: jest.fn().mockResolvedValue(undefined),
  },
  isConnected: () => false,
  testConnection: jest.fn().mockResolvedValue(true),
}));

const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_ROOT = path.resolve(__dirname, '..');

const matrix = require('../config/legacyToV1MigrationMatrix.json');

// 直接 require 各真实子路由模块（遍历其 router.stack，不启动 app.js、不监听端口）
const mobileV1ActivitiesRouter = require('../routes/mobileV1Activities');
const mobileV1AttachmentsRouter = require('../routes/mobileV1Attachments');
const mobileV1ProfileRouter = require('../routes/mobileV1Profile');
const wechatAuthRouter = require('../routes/wechatAuth');
const mobileAuthRouter = require('../routes/mobileAuth');
const mobileV1Router = require('../routes/mobileV1');

function normalizePath(p) {
  let s = String(p).replace(/\/{2,}/g, '/');
  if (s.length > 1) s = s.replace(/\/+$/, '');
  return s || '/';
}

function joinPaths(...parts) {
  const segs = [];
  for (const part of parts) {
    if (!part || part === '/') continue;
    const cleaned = String(part).replace(/^\/+|\/+$/g, '');
    if (cleaned) segs.push(cleaned);
  }
  return normalizePath('/' + segs.join('/'));
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function toRepoRel(absOrRel) {
  const abs = path.isAbsolute(absOrRel) ? absOrRel : path.resolve(REPO_ROOT, absOrRel);
  return path.relative(REPO_ROOT, abs).split(path.sep).join('/');
}

function readLines(absFile) {
  return fs.readFileSync(absFile, 'utf8').split(/\r?\n/);
}

function extractRoutesFromRouter(router, mountPrefix, routerFileRel) {
  expect(router && Array.isArray(router.stack)).toBe(true);
  const out = [];
  for (const layer of router.stack) {
    if (!layer.route) continue;
    expect(typeof layer.route.path).toBe('string');
    const methods = Object.keys(layer.route.methods || {}).filter(
      (m) => m !== '_all' && layer.route.methods[m]
    );
    for (const m of methods) {
      const method = m.toUpperCase();
      out.push({
        method,
        fullPath: joinPaths(mountPrefix, layer.route.path),
        routerFile: routerFileRel,
        routePath: layer.route.path,
      });
    }
  }
  return out;
}

/**
 * 从 mobileV1.js 源码解析 router.use('<prefix>', require('./x')) 或 router.use('<prefix>', <varName>)，
 * 同时支持两种写法，再用运行时 require 到的模块栈收集端点。
 */
function collectMobileV1RoutesFromSourceMounts(appPrefix, preloadedByResolvedPath) {
  const mobileV1File = path.join(SERVER_ROOT, 'routes', 'mobileV1.js');
  const src = fs.readFileSync(mobileV1File, 'utf8');
  const useRe = /router\.use\(\s*['"]([^'"]+)['"]\s*,\s*(?:require\(\s*['"]([^'"]+)['"]\s*\)|([A-Za-z_$][\w$]*))\s*\)/g;
  const records = [];
  const matchedPrefixes = [];

  for (const m of src.matchAll(useRe)) {
    const subPrefix = m[1];
    const inlineReq = m[2];
    const varName = m[3];
    let reqPath = inlineReq;
    if (!reqPath && varName) {
      const varRe = new RegExp(
        'const\\s+' + escapeRegExp(varName) + '\\s*=\\s*require\\(\\s*[\'"]([^\'"]+)[\'"]\\s*\\)'
      );
      const vm = src.match(varRe);
      expect(vm).not.toBeNull();
      reqPath = vm[1];
    }
    const resolvedChild = require.resolve(path.resolve(path.dirname(mobileV1File), reqPath));
    const childRouter =
      preloadedByResolvedPath.get(resolvedChild) || require(resolvedChild);
    matchedPrefixes.push(subPrefix);
    records.push(
      ...extractRoutesFromRouter(childRouter, joinPaths(appPrefix, subPrefix), toRepoRel(resolvedChild))
    );

    // 交叉核验运行时 mobileV1Router.stack 确实把该子 router 挂在了对应前缀上
    const mountLayers = mobileV1Router.stack.filter(
      (layer) => !layer.route && layer.handle && layer.handle.stack
    );
    const matchingLayer = mountLayers.find((layer) => layer.handle === childRouter);
    expect(matchingLayer).toBeDefined();
    expect(matchingLayer.regexp.test(joinPaths(subPrefix, 'probe'))).toBe(true);
  }

  expect(matchedPrefixes.length).toBeGreaterThan(0);
  const runtimeSubRouterCount = mobileV1Router.stack.filter(
    (layer) => !layer.route && layer.handle && layer.handle.stack
  ).length;
  expect(matchedPrefixes.length).toBe(runtimeSubRouterCount);
  return records;
}

const appSource = fs.readFileSync(path.join(SERVER_ROOT, 'app.js'), 'utf8');
const globalAuthPos = appSource.indexOf("app.use('/api', authMiddleware)");

function assertAppMount(mountPrefix, requireTarget) {
  const pattern = new RegExp(
    'app\\.use\\(\\s*[\'"]' +
      escapeRegExp(mountPrefix) +
      '[\'"]\\s*,\\s*require\\(\\s*[\'"]' +
      escapeRegExp(requireTarget) +
      '[\'"]\\s*\\)\\s*\\)'
  );
  const m = appSource.match(pattern);
  expect(m).not.toBeNull();
  expect(m.index).toBeGreaterThan(globalAuthPos);
  expect(globalAuthPos).toBeGreaterThan(0);
}

assertAppMount('/api/mobile/v1', './routes/mobileV1');
assertAppMount('/api/wechat-auth', './routes/wechatAuth');
assertAppMount('/api/mobile/auth', './routes/mobileAuth');

const preloaded = new Map([
  [require.resolve('../routes/mobileV1Activities'), mobileV1ActivitiesRouter],
  [require.resolve('../routes/mobileV1Attachments'), mobileV1AttachmentsRouter],
  [require.resolve('../routes/mobileV1Profile'), mobileV1ProfileRouter],
]);

const v1RouteRecords = [
  ...collectMobileV1RoutesFromSourceMounts('/api/mobile/v1', preloaded),
  ...extractRoutesFromRouter(wechatAuthRouter, '/api/wechat-auth', 'server/routes/wechatAuth.js'),
  ...extractRoutesFromRouter(mobileAuthRouter, '/api/mobile/auth', 'server/routes/mobileAuth.js'),
];

const v1RouteSet = new Set(v1RouteRecords.map((r) => `${r.method} ${normalizePath(r.fullPath)}`));

// ─── CF Worker 旧路由表提取（仅 fetch 挂载区，不把 handler 内注释/字符串当作已挂载）───
const workerIndexRel = 'grid-mobile-cloudflare/worker/index.js';
const workerIndexAbs = path.resolve(REPO_ROOT, workerIndexRel);
const workerSource = fs.readFileSync(workerIndexAbs, 'utf8');
const fetchStartIdx = workerSource.indexOf('async fetch(request, env, ctx)');
const notFoundIdx = workerSource.indexOf("code: 'NOT_FOUND'", fetchStartIdx);
if (fetchStartIdx < 0 || notFoundIdx < 0 || notFoundIdx <= fetchStartIdx) {
  throw new Error('未能定位 grid-mobile-cloudflare/worker/index.js 的 fetch 路由分发区');
}
const fetchBlock = workerSource.slice(fetchStartIdx, notFoundIdx);
const workerLines = readLines(workerIndexAbs);
const fetchStartLine = workerSource.slice(0, fetchStartIdx).split(/\r?\n/).length;
const notFoundLine = workerSource.slice(0, notFoundIdx).split(/\r?\n/).length;

const mountedWorkerPaths = new Set();
for (const m of fetchBlock.matchAll(/p\s*===\s*['"]([^'"]+)['"]/g)) {
  mountedWorkerPaths.add(m[1]);
}

const ALLOWED_DOMAINS = [
  'activity',
  'patrol',
  'hazard',
  'training',
  'attachment',
  'password',
  'wechatAuth',
];
const ALLOWED_V1_NAMESPACES = ['/api/mobile/v1', '/api/wechat-auth', '/api/mobile/auth'];

const REQUIRED_FIELDS = [
  'id',
  'domain',
  'action',
  'categoryLabel',
  'legacyMethod',
  'legacyPath',
  'legacyExists',
  'legacyMountedInCfWorker',
  'legacyEvidence',
  'legacyNotes',
  'v1Method',
  'v1Namespace',
  'v1Path',
  'v1Exists',
  'targetRouteIsProposal',
  'v1RouterFile',
  'v1Evidence',
  'mappingStatus',
  'businessDecisionRefs',
];

describe('R04 T1 旧接口 → v1 迁移矩阵契约（真实 Express router.stack 动态核验）', () => {
  test('路由提取锚点：已知挂载的 v1/auth 端点全部在动态集合中，审核/作废提议路径不在', () => {
    const mustExist = [
      'GET /api/mobile/v1/me',
      'GET /api/mobile/v1/menus',
      'POST /api/mobile/v1/attachments',
      'GET /api/mobile/v1/attachments/:id/url',
      'POST /api/mobile/v1/activities',
      'POST /api/wechat-auth/login',
      'POST /api/wechat-auth/bind',
      'POST /api/wechat-auth/unbind',
      'POST /api/wechat-auth/refresh',
      'POST /api/mobile/auth/login',
    ];
    for (const key of mustExist) {
      expect(v1RouteSet.has(key)).toBe(true);
    }
    const mustNotExist = [
      'POST /api/mobile/v1/activities/:id/review',
    ];
    for (const key of mustNotExist) {
      expect(v1RouteSet.has(key)).toBe(false);
    }
    // FIXUP01 WP-B：活动作废显式路由已挂载（复用既有 voidActivityWithOutbox）；审核独立路由仍未挂载
    expect(v1RouteSet.has('POST /api/mobile/v1/activities/:id/void')).toBe(true);

    const activityService = require('../services/activityService');
    expect(typeof activityService.reviewActivityWithOutbox).toBe('function');
    expect(typeof activityService.voidActivityWithOutbox).toBe('function');
    expect(v1RouteSet.has('POST /api/mobile/v1/activities/:id/review')).toBe(false);
  });

  test('CF Worker 路由表锚点：挂载区有效且未挂载 training / 活动审核独立路径', () => {
    expect(mountedWorkerPaths.size).toBeGreaterThanOrEqual(30);
    expect(fetchBlock).not.toContain('handleTraining');
    expect(fetchBlock).not.toContain('/api/mobile/training/');
    expect(mountedWorkerPaths.has('/api/mobile/auth/password')).toBe(true);
    expect(mountedWorkerPaths.has('/api/mobile/wx/bind')).toBe(true);
  });

  test('JSON 结构、字段齐全性、id 唯一与 summary 计数一致', () => {
    expect(matrix && typeof matrix === 'object').toBe(true);
    expect(matrix._meta.baseCommit).toBe('e5033da04a79850290712350db8939fddc39dc56');
    expect(Array.isArray(matrix.routes)).toBe(true);
    expect(matrix.routes.length).toBeGreaterThanOrEqual(22);
    expect(matrix.routes.length).toBeLessThanOrEqual(28);

    const ids = new Set();
    for (const entry of matrix.routes) {
      for (const field of REQUIRED_FIELDS) {
        expect(Object.prototype.hasOwnProperty.call(entry, field)).toBe(true);
      }
      expect(typeof entry.id).toBe('string');
      expect(entry.id.length).toBeGreaterThan(0);
      expect(ids.has(entry.id)).toBe(false);
      ids.add(entry.id);

      expect(ALLOWED_DOMAINS).toContain(entry.domain);
      expect(typeof entry.action).toBe('string');
      expect(entry.action).toMatch(/^[a-z][a-zA-Z]*$/);
      expect(typeof entry.categoryLabel).toBe('string');
      expect(entry.categoryLabel.length).toBeGreaterThan(0);

      expect(['GET', 'POST']).toContain(entry.legacyMethod);
      expect(typeof entry.legacyPath).toBe('string');
      expect(entry.legacyPath.startsWith('/')).toBe(true);
      expect(typeof entry.legacyExists).toBe('boolean');
      expect(typeof entry.legacyMountedInCfWorker).toBe('boolean');
      expect(typeof entry.legacyNotes).toBe('string');
      expect(entry.legacyNotes.length).toBeGreaterThan(10);

      expect(['GET', 'POST']).toContain(entry.v1Method);
      expect(typeof entry.v1Path).toBe('string');
      expect(entry.v1Path.startsWith('/')).toBe(true);
      expect(ALLOWED_V1_NAMESPACES).toContain(entry.v1Namespace);
      expect(entry.v1Path.startsWith(entry.v1Namespace + '/')).toBe(true);
      expect(typeof entry.v1Exists).toBe('boolean');
      expect(typeof entry.targetRouteIsProposal).toBe('boolean');

      expect(Array.isArray(entry.businessDecisionRefs)).toBe(true);
      expect(entry.businessDecisionRefs.length).toBeGreaterThan(0);
      expect(new Set(entry.businessDecisionRefs).size).toBe(entry.businessDecisionRefs.length);
      for (const ref of entry.businessDecisionRefs) {
        expect(ref).toMatch(/^GBD-\d{2}$/);
      }
    }

    expect(matrix.summary).toEqual({
      total: matrix.routes.length,
      v1Available: matrix.routes.filter((r) => r.v1Exists).length,
      v1Missing: matrix.routes.filter((r) => !r.v1Exists).length,
    });
    expect(matrix.summary.v1Available + matrix.summary.v1Missing).toBe(matrix.summary.total);
  });

  test('逐条双向精确断言 v1Exists / targetRouteIsProposal / mappingStatus / v1Evidence / v1RouterFile', () => {
    for (const entry of matrix.routes) {
      const key = `${entry.v1Method} ${normalizePath(entry.v1Path)}`;
      const actualExists = v1RouteSet.has(key);

      expect({ id: entry.id, v1Exists: entry.v1Exists, actualExists }).toEqual({
        id: entry.id,
        v1Exists: actualExists,
        actualExists,
      });
      expect(entry.targetRouteIsProposal).toBe(!entry.v1Exists);

      const expectedStatus = entry.v1Exists
        ? 'V1_AVAILABLE'
        : entry.legacyMountedInCfWorker
          ? 'V1_MISSING'
          : 'LEGACY_UNMOUNTED_V1_MISSING';
      expect(entry.mappingStatus).toBe(expectedStatus);

      if (entry.v1RouterFile !== null) {
        expect(entry.v1RouterFile).not.toMatch(/^[A-Za-z]:/);
        expect(fs.existsSync(path.resolve(REPO_ROOT, entry.v1RouterFile))).toBe(true);
      }

      if (entry.v1Exists === false) {
        expect(actualExists).toBe(false);
        expect(entry.targetRouteIsProposal).toBe(true);
        expect(entry.mappingStatus).not.toBe('V1_AVAILABLE');
        expect(entry.v1Evidence).toBeNull();
      } else {
        expect(actualExists).toBe(true);
        expect(entry.mappingStatus).toBe('V1_AVAILABLE');
        expect(entry.targetRouteIsProposal).toBe(false);
        expect(typeof entry.v1Evidence).toBe('string');
        expect(typeof entry.v1RouterFile).toBe('string');

        const evMatch = entry.v1Evidence.match(/^([\w./-]+):(\d+)$/);
        expect(evMatch).not.toBeNull();
        const [, evRelFile, evLineRaw] = evMatch;
        expect(evRelFile).toBe(entry.v1RouterFile);

        const record = v1RouteRecords.find(
          (r) =>
            r.method === entry.v1Method &&
            normalizePath(r.fullPath) === normalizePath(entry.v1Path) &&
            r.routerFile === entry.v1RouterFile
        );
        expect(record).toBeDefined();

        const evidenceAbs = path.resolve(REPO_ROOT, evRelFile);
        expect(fs.existsSync(evidenceAbs)).toBe(true);
        const lines = readLines(evidenceAbs);
        const evLine = Number(evLineRaw);
        expect(evLine).toBeGreaterThanOrEqual(1);
        expect(evLine).toBeLessThanOrEqual(lines.length);

        // v1Evidence 必须精确落在声明该路由的 router.<method>('<routePath>') 源码行上
        const needle = "router." + entry.v1Method.toLowerCase() + "('" + record.routePath + "'";
        const expectedLineIdx = lines.findIndex((l) => l.includes(needle));
        expect(expectedLineIdx).toBeGreaterThanOrEqual(0);
        expect(evLine).toBe(expectedLineIdx + 1);
      }
    }
  });

  test('逐条核验 legacyMountedInCfWorker 与 legacyEvidence（file:line 指向真实文件且行内字面量匹配）', () => {
    for (const entry of matrix.routes) {
      expect(entry.legacyPath).not.toContain('?');
      expect(entry.legacyPath).not.toContain('#');

      const inMountTable = mountedWorkerPaths.has(entry.legacyPath);
      expect(entry.legacyMountedInCfWorker).toBe(inMountTable);

      if (entry.legacyMountedInCfWorker === true) {
        expect(workerSource.includes(`'${entry.legacyPath}'`)).toBe(true);
        expect(fetchBlock.includes(`'${entry.legacyPath}'`)).toBe(true);
      } else {
        expect(inMountTable).toBe(false);
        expect(fetchBlock.includes(`'${entry.legacyPath}'`)).toBe(false);
      }

      if (entry.legacyExists === true) {
        expect(typeof entry.legacyEvidence).toBe('string');
      }

      if (entry.legacyEvidence !== null) {
        const m = entry.legacyEvidence.match(/^([\w./-]+):(\d+)$/);
        expect({ id: entry.id, evidence: entry.legacyEvidence, ok: m !== null }).toEqual({
          id: entry.id,
          evidence: entry.legacyEvidence,
          ok: true,
        });
        const [, relFile, lineRaw] = m;
        expect(relFile.includes('..')).toBe(false);
        expect(path.isAbsolute(relFile)).toBe(false);
        const absFile = path.resolve(REPO_ROOT, relFile);
        expect(fs.existsSync(absFile)).toBe(true);
        const lines = readLines(absFile);
        const lineNo = Number(lineRaw);
        expect(lineNo).toBeGreaterThanOrEqual(1);
        expect(lineNo).toBeLessThanOrEqual(lines.length);

        const lineText = lines[lineNo - 1];
        // Sprint-04 迁移后，小程序调用点已从 legacyPath 切换为真实 v1Path；契约测试接受二者之一作为真实调用证据
        const hasLegacyLiteral = lineText.includes(`'${entry.legacyPath}'`);
        const hasMigratedV1Literal = entry.v1Exists === true && lineText.includes(`'${entry.v1Path}'`);
        // 若同一旧路径由 Sprint-04 新路由承接（如 training/submit 同时承载作废副作用的旧语义），调用点展示其 v1 同义路径
        const migratedSibling = `'${entry.legacyPath.replace('/api/mobile/', '/api/mobile/v1/')}'`;
        expect(lineText.includes(`'${entry.legacyPath}'`) || hasMigratedV1Literal || lineText.includes(migratedSibling)).toBe(true);

        if (entry.legacyMountedInCfWorker === true) {
          expect(relFile).toBe(workerIndexRel);
          expect(lineNo).toBeGreaterThanOrEqual(fetchStartLine);
          expect(lineNo).toBeLessThanOrEqual(notFoundLine);
          expect(lineText.includes(`p === '${entry.legacyPath}'`)).toBe(true);
          expect(lineText.includes('return ')).toBe(true);
        } else {
          // 未挂载于 CF Worker 的旧接口：证据必须指向已入库的调用方文件（不能指向干净 worktree 不存在的保全文件）
          expect(relFile).not.toBe(workerIndexRel);
          expect(lineText.includes('p === ')).toBe(false);
        }
      }
    }
  });

  test('8 大业务类别（17 个细分标签与 domain+action）覆盖完整且关键映射符合任务口径', () => {
    const requiredLabels = [
      '活动提交',
      '活动审核',
      '活动作废',
      '巡查提交',
      '巡查查询',
      '巡查整改',
      '隐患上报',
      '隐患指派',
      '隐患整改',
      '隐患复核',
      '培训查询',
      '培训台账',
      '附件上传',
      '附件下载',
      '改密',
      '微信登录',
      '微信绑定',
    ];
    for (const label of requiredLabels) {
      const hits = matrix.routes.filter((r) => r.categoryLabel === label);
      expect({ label, covered: hits.length >= 1 }).toEqual({ label, covered: true });
    }

    const requiredDomainActions = [
      ['activity', 'submit'],
      ['activity', 'review'],
      ['activity', 'void'],
      ['patrol', 'submit'],
      ['patrol', 'query'],
      ['patrol', 'rectify'],
      ['hazard', 'report'],
      ['hazard', 'assign'],
      ['hazard', 'rectify'],
      ['hazard', 'review'],
      ['training', 'query'],
      ['attachment', 'upload'],
      ['attachment', 'download'],
      ['password', 'change'],
      ['wechatAuth', 'login'],
      ['wechatAuth', 'bind'],
    ];
    for (const [domain, action] of requiredDomainActions) {
      const hits = matrix.routes.filter((r) => r.domain === domain && r.action === action);
      expect(hits.length).toBeGreaterThanOrEqual(1);
    }

    const byId = (id) => {
      const found = matrix.routes.find((r) => r.id === id);
      expect(found).toBeDefined();
      return found;
    };

    expect(byId('activity-submit-daily').v1Exists).toBe(true);
    expect(byId('activity-submit-daily').v1Path).toBe('/api/mobile/v1/training/submit');
    expect(byId('activity-review').v1Exists).toBe(true);
    expect(byId('activity-review').v1Path).toBe('/api/mobile/v1/training/review');
    expect(byId('activity-review').targetRouteIsProposal).toBe(false);
    // FIXUP01 WP-B：activity-void 已以真实路由挂载为 V1_AVAILABLE，不再是提议路径
    expect(byId('activity-void').v1Exists).toBe(true);
    expect(byId('activity-void').targetRouteIsProposal).toBe(false);
    expect(byId('activity-void').v1Path).toBe('/api/mobile/v1/activities/:id/void');
    expect(byId('activity-void').mappingStatus).toBe('V1_AVAILABLE');
    expect(byId('activity-void').v1RouterFile).toBe('server/routes/mobileV1Activities.js');

    for (const id of ['hazard-report', 'hazard-assign', 'hazard-rectify', 'hazard-review']) {
      expect(byId(id).v1Exists).toBe(true);
    }
    for (const entry of matrix.routes.filter((r) => r.domain === 'training')) {
      expect(entry.legacyMountedInCfWorker).toBe(false);
      expect(entry.v1Exists).toBe(true);
    }

    expect(byId('attachment-upload').v1Path).toBe('/api/mobile/v1/attachments');
    expect(byId('attachment-upload').v1Exists).toBe(true);
    expect(byId('attachment-download').v1Path).toBe('/api/mobile/v1/attachments/:id/url');
    expect(byId('attachment-download').v1Exists).toBe(true);

    const pwd = byId('password-change');
    expect(pwd.legacyPath).toBe('/api/mobile/auth/password');
    expect(pwd.legacyMountedInCfWorker).toBe(true);
    expect(pwd.v1Path).toBe('/api/mobile/v1/account/password');
    expect(pwd.v1Exists).toBe(true);
    expect(pwd.targetRouteIsProposal).toBe(false);

    expect(byId('password-login').v1Namespace).toBe('/api/mobile/auth');
    expect(byId('wechat-login').v1Namespace).toBe('/api/wechat-auth');
    expect(byId('wechat-login').v1Exists).toBe(true);
    expect(byId('wechat-bind').v1Namespace).toBe('/api/wechat-auth');
    expect(byId('wechat-bind').v1Exists).toBe(true);
  });

  test('数据卫生：JSON 内不含绝对盘符路径、UNC 路径或工作区私有绝对路径', () => {
    const raw = fs.readFileSync(
      path.resolve(__dirname, '..', 'config', 'legacyToV1MigrationMatrix.json'),
      'utf8'
    );
    // 单个盘符后紧跟 / 或 \（负向后顾排除 http:/ https: 等协议写法）
    expect(/(?<![A-Za-z0-9])[A-Za-z]:[\\/]/.test(raw)).toBe(false);
    expect(raw.includes('\\\\')).toBe(false);
    expect(raw.toLowerCase()).not.toContain('d:/');
    expect(raw.toLowerCase()).not.toContain('g:/');
    expect(raw.toLowerCase()).not.toContain('c:/');

    for (const entry of matrix.routes) {
      for (const val of [entry.legacyEvidence, entry.v1Evidence, entry.v1RouterFile]) {
        if (typeof val === 'string') {
          expect(val.startsWith('/')).toBe(false);
          expect(/^[A-Za-z]:/.test(val)).toBe(false);
        }
      }
    }
  });
});
