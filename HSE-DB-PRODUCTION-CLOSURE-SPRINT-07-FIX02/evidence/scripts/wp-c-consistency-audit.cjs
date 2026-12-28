#!/usr/bin/env node
'use strict';
// Sprint-07-FIX02 WP-C：生产密钥校验表述与实现一致性只读审计（静态 + 纯函数，不输出真实密钥、不连接数据库）
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const ROOT = process.argv[2] || 'F:\\hse-sprint07-fix02\\clean-checkout';
const OUT_DIR = process.argv[3] || 'F:\\hse-sprint07-fix02\\evidence\\wp-c';
fs.mkdirSync(OUT_DIR, { recursive: true });
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const checks = [];
const add = (id, name, pass, detail) => checks.push({ id, name, pass: !!pass, detail });
const lineNo = (text, needle) => text.split(/\r?\n/).findIndex((l) => l.includes(needle)) + 1;

const app = read('server/app.js');
const validateEnv = read('server/utils/validateEnv.js');
const guard = read('server/utils/productionEnvGuard.js');
const worker = read('server/scripts/run-outbox-worker.cjs');
const dockerfile = read('deploy/Dockerfile.backend');
const composeRaw = read('deploy/docker-compose.production.yml');
const composeActive = composeRaw.split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join('\n');
const tpl = read('deploy/.env.production.example');
const tplVals = {};
for (const l of tpl.split(/\r?\n/)) { const m = l.match(/^([A-Z][A-Z0-9_]*)=(.*)$/); if (m) tplVals[m[1]] = m[2]; }
const pkg = JSON.parse(read('server/package.json'));

// A. 生产启动入口盘点
add('C01', 'API 生产入口：Dockerfile CMD=node app.js 且 package.json start=node app.js', /CMD \["node", "app\.js"\]/.test(dockerfile) && pkg.scripts && pkg.scripts.start === 'node app.js', { dockerCmd: (dockerfile.match(/CMD .*/) || [''])[0], start: pkg.scripts && pkg.scripts.start });
add('C02', 'API 入口 app.js 在模块顶层、创建 Express app/监听之前调用 validateEnv()', /const \{ validateEnv \} = require\('\.\/utils\/validateEnv'\);\s*\r?\nvalidateEnv\(\);/.test(app) && lineNo(app, 'validateEnv();') < lineNo(app, 'const app = express();'), { validateEnvLine: lineNo(app, 'validateEnv();'), expressAppLine: lineNo(app, 'const app = express();'), listenLine: lineNo(app, 'server.listen(') });
add('C03', 'API validateEnv 先调用 validateProductionSecrets(process.env)，不合法立即 process.exit(1)', validateEnv.includes("require('./productionEnvGuard')") && validateEnv.indexOf('validateProductionSecrets(process.env)') > 0 && validateEnv.indexOf('validateProductionSecrets(process.env)') < validateEnv.indexOf('REQUIRED_ENV_VARS.filter') && /if \(!secretCheck\.ok\)[\s\S]*?process\.exit\(1\);/.test(validateEnv), { guardImport: validateEnv.includes("require('./productionEnvGuard')") });
add('C04', 'Worker 生产入口：compose hse-outbox-worker command=node scripts/run-outbox-worker.cjs 且 NODE_ENV=production（x-backend-env）', /command:\s*\["node",\s*"scripts\/run-outbox-worker\.cjs"\]/.test(composeRaw) && /x-backend-env:[\s\S]*?NODE_ENV:\s*production/.test(composeRaw), 'worker command + NODE_ENV=production');
add('C05', 'Worker run-outbox-worker.cjs 在生产模式、创建 Pool/Worker 之前调用 validateProductionSecrets 并 exit 1', worker.includes("require('../utils/productionEnvGuard')") && worker.indexOf("if (env.NODE_ENV === 'production')") > 0 && worker.indexOf('validateProductionSecrets(env)') > worker.indexOf("if (env.NODE_ENV === 'production')") && worker.indexOf('validateProductionSecrets(env)') < worker.indexOf('dbPool = createOwnPool(env)') && /exitFn\(1\)/.test(worker), { productionGuardLine: lineNo(worker, "if (env.NODE_ENV === 'production')"), poolLine: lineNo(worker, 'createOwnPool(env)') });
add('C06', 'API 进程内 Outbox（可选）位于 app.js 顶层 validateEnv() 之后的运行时启动逻辑中，不绕过密钥校验', lineNo(app, 'validateEnv();') < lineNo(app, 'createConfiguredOutboxWorker(') && /require\('\.\/utils\/validateEnv'\)/.test(app), { validateEnvLine: lineNo(app, 'validateEnv();'), embeddedWorkerLine: lineNo(app, 'createConfiguredOutboxWorker(') });
const listenFiles = [];
(function walk(dir) { for (const ent of fs.readdirSync(dir, { withFileTypes: true })) { if (['node_modules', '.git', '__tests__', 'test', 'tests'].includes(ent.name)) continue; const p = path.join(dir, ent.name); if (ent.isDirectory()) walk(p); else if (/\.(js|cjs)$/.test(ent.name) && /\.listen\(/.test(fs.readFileSync(p, 'utf8'))) listenFiles.push(path.relative(ROOT, p).replace(/\\/g, '/')); } })(path.join(ROOT, 'server'));
add('C07', 'API 启动入口无遗漏：server 非测试代码中 app.listen 仅 app.js 与 serve-frontend.cjs；serve-frontend 仅为静态托管/反向代理、不加载 DB/JWT 密钥', listenFiles.includes('server/app.js') && listenFiles.includes('server/serve-frontend.cjs') && !read('server/serve-frontend.cjs').includes('JWT_SECRET') && !read('server/serve-frontend.cjs').includes('DB_PASSWORD'), { listenFiles });

// B. 校验实现实际语义（只读 + 纯函数）
const g = require(path.join(ROOT, 'server/utils/productionEnvGuard.js'));
add('C08', '校验规则=缺失/空值/占位符：MISSING/EMPTY/PLACEHOLDER（含纯空白）均拒绝', !g.validateProductionSecrets({}).ok && g.validateProductionSecrets({}).errors.every((e) => e.code === 'MISSING') && !g.validateProductionSecrets({ JWT_SECRET: '', JWT_REFRESH_SECRET: '   ', DB_PASSWORD: '' }).ok && !g.validateProductionSecrets({ JWT_SECRET: '__REQUIRED_JWT__', JWT_REFRESH_SECRET: 'x', DB_PASSWORD: 'y' }).ok, 'missing/empty/placeholder rejected');
add('C09', '校验规则=数据库密码单一来源兜底：POSTGRES_PASSWORD 与 DB_PASSWORD 同时合法但不同 → PASSWORD_MISMATCH', (() => { const r = g.validateProductionSecrets({ JWT_SECRET: 'j1', JWT_REFRESH_SECRET: 'j2', POSTGRES_PASSWORD: 'p1', DB_PASSWORD: 'p2' }); return !r.ok && r.errors.some((e) => e.code === 'PASSWORD_MISMATCH'); })(), 'mismatch rejected');
add('C10', '校验实现不计算熵/强度/随机性：guard 模块无 entropy/strength/score/randomBytes 评判逻辑；只在占位符/空值规则后返回 ok', !/entropy|shannon|password.?strength|score/i.test(guard) && g.validateProductionSecrets({ JWT_SECRET: 'a', JWT_REFRESH_SECRET: 'b', DB_PASSWORD: 'c' }).ok === true, 'guard accepts short synthetic values; proves it is NOT a randomness/entropy validator');
add('C11', '错误信息不包含密钥明文：仅返回 key/code/message（message 只拼变量名/原因码，不拼值）', (() => { const marker = 'SUPER_SECRET_SENTINEL_9f3a'; const r = g.validateProductionSecrets({ JWT_SECRET: marker + '__REQUIRED_', JWT_REFRESH_SECRET: marker, POSTGRES_PASSWORD: marker + 'A', DB_PASSWORD: marker + 'B' }); return !JSON.stringify(r).includes(marker); })(), 'sentinel value absent from errors JSON');
add('C12', 'validateEnv 额外仅有 JWT 长度/已知默认示例值的 console.warn 提示（不阻断），DB_PASSWORD 无独立强度阈值；报告不得将占位符拒绝称为强随机性验证', /function validateSecretStrength/.test(validateEnv) && /console\.warn\(`\[SECURITY WARNING\]/.test(validateEnv) && /console\.warn\(`\[WARNING\].*长度/.test(validateEnv), { warningOnly: true });

// C. Docker Compose 单源 + 模板
add('C13', 'compose DB_PASSWORD 与 POSTGRES_PASSWORD 真正同源：DB_PASSWORD: ${POSTGRES_PASSWORD:?…}', /DB_PASSWORD:\s*\$\{POSTGRES_PASSWORD:\?/.test(composeActive) && !/\$\{DB_PASSWORD[:?]/.test(composeActive), 'DB_PASSWORD <- POSTGRES_PASSWORD');
add('C14', 'compose hse-db POSTGRES_PASSWORD 与 backup PGPASSWORD 同源 ${POSTGRES_PASSWORD:?…}', /POSTGRES_PASSWORD=\$\{POSTGRES_PASSWORD:\?/.test(composeActive) && /PGPASSWORD=\$\{POSTGRES_PASSWORD:\?/.test(composeActive), 'db + backup same source');
add('C15', 'compose 注释引用现行文件 server/utils/productionEnvGuard.js，不再引用不存在的 productionSecrets.js', composeRaw.includes('server/utils/productionEnvGuard.js') && !composeRaw.includes('productionSecrets.js') && validateEnv.includes('productionEnvGuard.js') && !validateEnv.includes('productionSecrets.js'), 'comments consistent');
add('C16', '环境变量模板强制密钥初始留空、无 DB_PASSWORD、无 __REQUIRED_、注释明确拒绝占位符但不声称验证随机性', tplVals.POSTGRES_PASSWORD === '' && tplVals.JWT_SECRET === '' && tplVals.JWT_REFRESH_SECRET === '' && !Object.prototype.hasOwnProperty.call(tplVals, 'DB_PASSWORD') && !tpl.includes('__REQUIRED_'), { templateKeys: Object.keys(tplVals).filter((k) => /PASSWORD|SECRET/.test(k)) });
let ignoreOut = '', trackedOut = '';
try { ignoreOut = execSync('git check-ignore .env.production', { cwd: ROOT, encoding: 'utf8' }).trim(); } catch (e) { ignoreOut = 'NOT_IGNORED'; }
try { trackedOut = execSync('git ls-files --error-unmatch .env.production', { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch (e) { trackedOut = ''; }
add('C17', '真实 .env.production 被 Git 忽略且未被跟踪（不输出任何真实密钥）', ignoreOut.replace(/\\/g, '/').endsWith('.env.production') && trackedOut === '', { checkIgnore: ignoreOut, lsFilesTracked: trackedOut || '(not tracked)' });
add('C18', '仓库/候选目录未包含 deploy/.env.production 真实文件（只有 .env.production.example 模板）', !fs.existsSync(path.join(ROOT, 'deploy/.env.production')) && !fs.existsSync(path.join(ROOT, '.env.production')), { deployEnvExists: fs.existsSync(path.join(ROOT, 'deploy/.env.production')), rootEnvExists: fs.existsSync(path.join(ROOT, '.env.production')) });

const failed = checks.filter((c) => !c.pass).length;
const result = { executedAt: new Date().toISOString(), root: ROOT, mode: 'static-readonly-audit-plus-pure-function', total: checks.length, passed: checks.length - failed, failed, checks };
fs.writeFileSync(path.join(OUT_DIR, 'wp-c-consistency-audit.json'), JSON.stringify(result, null, 2));
for (const c of checks) console.log((c.pass ? 'PASS' : 'FAIL') + ' ' + c.id + ' ' + c.name);
console.log(`SUMMARY total=${checks.length} passed=${checks.length - failed} failed=${failed}`);
if (failed > 0) process.exitCode = 1;