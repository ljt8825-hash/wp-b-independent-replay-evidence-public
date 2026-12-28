#!/usr/bin/env node
'use strict';
// Sprint-07-FIX01 WP-B/WP-C：Docker Worker 健康检查 + 生产密钥模板静态校验
// 仅静态解析/规则校验/纯函数校验；无 Docker 运行环境时真实构建/容器运行标记 EXTERNAL_BLOCKED。
const fs = require('fs');
const path = require('path');
const { createRequire } = require('module');
const { execSync, spawnSync } = require('child_process');
const ROOT = process.argv[2] || 'F:\\hse-sprint07\\clean-checkout';
const OUT_DIR = process.argv[3] || 'F:\\hse-sprint07-fix01\\evidence\\wp-b';
const req = createRequire(path.join(ROOT, 'server', 'package.json'));
const yaml = req('js-yaml');
fs.mkdirSync(OUT_DIR, { recursive: true });
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const checks = [];
const add = (id, name, pass, detail) => checks.push({ id, name, pass: !!pass, detail });

// ---- A. Dockerfile / API / Worker 健康检查 ----
const df = read('deploy/Dockerfile.backend');
const dfActive = df.split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join('\n');
add('B01', 'Dockerfile.backend 可执行指令不含 curl', !/curl/.test(dfActive), 'no curl in active Dockerfile lines');
add('B02', 'Dockerfile.backend API HEALTHCHECK 使用 node 内置 fetch /api/health', /HEALTHCHECK[\s\S]*?node[\s\S]*?fetch\('http:\/\/127\.0\.0\.1:3000\/api\/health'\)/.test(df), 'API HTTP healthcheck preserved');

const rawCompose = read('deploy/docker-compose.production.yml');
let compose = null, parseErr = null;
try { compose = yaml.load(rawCompose); } catch (e) { parseErr = e.message; }
add('B03', '权威 deploy/docker-compose.production.yml 可被 YAML 解析', !!compose && !parseErr, parseErr || 'ok');
const svcs = (compose && compose.services) || {};
const api = svcs['hse-backend'] || {};
const worker = svcs['hse-outbox-worker'] || {};
const db = svcs['hse-db'] || {};
const backup = svcs['backup'] || {};

add('B04', 'API compose healthcheck 仍为 HTTP /api/health（node fetch，无 curl）', !!api.healthcheck && JSON.stringify(api.healthcheck.test).includes("fetch('http://127.0.0.1:3000/api/health')") && !JSON.stringify(api.healthcheck.test).includes('curl'), api.healthcheck && api.healthcheck.test);
add('B05', 'API healthcheck 启用且未 disable，interval/timeout/retries 保留', !!api.healthcheck && api.healthcheck.disable !== true && !!api.healthcheck.interval && !!api.healthcheck.timeout && !!api.healthcheck.retries, api.healthcheck && { disable: api.healthcheck.disable, interval: api.healthcheck.interval, timeout: api.healthcheck.timeout, retries: api.healthcheck.retries });
add('B06', 'Worker 显式禁用从镜像继承的 HTTP HEALTHCHECK（healthcheck.disable: true）', !!worker.healthcheck && worker.healthcheck.disable === true, worker.healthcheck);
add('B07', 'Worker 无 healthcheck.test / 端口探测 / start_period / retries 等执行项', !!worker.healthcheck && worker.healthcheck.test === undefined && worker.healthcheck.port === undefined && worker.healthcheck.start_period === undefined && worker.healthcheck.retries === undefined, worker.healthcheck);
add('B08', 'Worker command 仅运行 node scripts/run-outbox-worker.cjs（不含 3000、/api/health、curl、wget、http 服务器）', JSON.stringify(worker.command) === JSON.stringify(['node', 'scripts/run-outbox-worker.cjs']) && !/3000|api\/health|curl|wget|http\.createServer|express/i.test(JSON.stringify(worker.command)), worker.command);
add('B09', 'Worker 无任何 ports 暴露（不会监听/暴露 3000）', !worker.ports || worker.ports.length === 0, worker.ports || null);
add('B10', 'Worker 与 API 使用同一构建与同一镜像 hse-backend:prod', JSON.stringify(worker.build) === JSON.stringify(api.build) && worker.image === api.image, { workerBuild: worker.build, apiBuild: api.build, image: worker.image });
add('B11', 'Worker 与 API 的 environment 完全一致（同数据库配置来源）', JSON.stringify(worker.environment) === JSON.stringify(api.environment), worker.environment);
add('B12', 'Worker 与 API 的 env_file 完全一致（../.env.production）', JSON.stringify(worker.env_file) === JSON.stringify(api.env_file), worker.env_file);
add('B13', 'Worker 与 API 的 DB_HOST=hse-db、DB_PORT=5432、DB_NAME/DB_USER 相同', worker.environment.DB_HOST === 'hse-db' && String(worker.environment.DB_PORT) === '5432' && worker.environment.DB_NAME === api.environment.DB_NAME && worker.environment.DB_USER === api.environment.DB_USER, { host: worker.environment.DB_HOST, port: worker.environment.DB_PORT });
add('B14', 'Worker 依赖 hse-db service_healthy 启动；API 同样依赖 DB healthy', worker.depends_on && worker.depends_on['hse-db'] && worker.depends_on['hse-db'].condition === 'service_healthy' && api.depends_on['hse-db'].condition === 'service_healthy', { worker: worker.depends_on, api: api.depends_on });
add('B15', 'Worker restart=unless-stopped（退出/异常退出后 Docker 自动重启并可观测 RestartCount）', worker.restart === 'unless-stopped', worker.restart);
add('B16', 'Worker 具备 stop_grace_period（SIGTERM 优雅停机归还租约）且只读根文件系统/cap_drop ALL/no-new-privileges', !!worker.stop_grace_period && worker.read_only === true && Array.isArray(worker.cap_drop) && worker.cap_drop.includes('ALL') && worker.security_opt.some((x) => x.includes('no-new-privileges')), { stop_grace_period: worker.stop_grace_period, read_only: worker.read_only });
add('B17', 'Worker 资源限制与日志轮转保留', !!worker.deploy.resources.limits.memory && worker.logging && worker.logging.driver === 'json-file', { limits: worker.deploy.resources.limits, logging: worker.logging });
add('B18', 'Worker 配置未使用固定成功 healthcheck 伪造 healthy（无 test: ["CMD","true"] 等）', !!worker.healthcheck && worker.healthcheck.disable === true && !/"true"|exit 0|\/bin\/true/.test(JSON.stringify(worker.healthcheck)), 'disabled, not faked healthy');
const doc = read('docs/HSE-SPRINT07-FIX01-WP-B-WORKER-HEALTHCHECK.md');
add('B19', '监控替代文档覆盖：进程/异常退出、restart 次数/事件、租约超时、Outbox 积压/死信、不伪造健康', /进程退出/.test(doc) && /异常退出/.test(doc) && /RestartCount|docker events/.test(doc) && /租约/.test(doc) && /积压/.test(doc) && /dead/.test(doc) && /不伪造/.test(doc), 'doc coverage ok');
add('B20', '根 docker-compose.production.yml 仍为 DEPRECATED 指引桩（唯一权威入口不变）', /DEPRECATED/.test(read('docker-compose.production.yml')) && /deploy\/docker-compose\.production\.yml/.test(read('docker-compose.production.yml')), 'deprecated root stub');

// ---- B. WP-C 密钥模板与单源数据库密码 ----
const tpl = read('deploy/.env.production.example');
const tplValues = {};
for (const l of tpl.split(/\r?\n/)) {
  const m = l.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
  if (m) tplValues[m[1]] = m[2];
}
add('C01', '模板强制密钥初始值留空（POSTGRES_PASSWORD/JWT_SECRET/JWT_REFRESH_SECRET 均为空）', tplValues.POSTGRES_PASSWORD === '' && tplValues.JWT_SECRET === '' && tplValues.JWT_REFRESH_SECRET === '', { POSTGRES_PASSWORD: tplValues.POSTGRES_PASSWORD, JWT_SECRET: tplValues.JWT_SECRET, JWT_REFRESH_SECRET: tplValues.JWT_REFRESH_SECRET });
add('C02', '模板不单独定义 DB_PASSWORD，且全文不含 __REQUIRED_ 占位符', !Object.prototype.hasOwnProperty.call(tplValues, 'DB_PASSWORD') && !tpl.includes('__REQUIRED_'), 'template has no DB_PASSWORD / __REQUIRED_');
const active = rawCompose.split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join('\n');
add('C03', 'compose 中 API/Worker 的 DB_PASSWORD 取自 POSTGRES_PASSWORD（单一来源）', /DB_PASSWORD:\s*\$\{POSTGRES_PASSWORD:\?/.test(active), 'DB_PASSWORD <- POSTGRES_PASSWORD');
add('C04', 'compose 中 hse-db 的 POSTGRES_PASSWORD 与 backup 的 PGPASSWORD 均取自 POSTGRES_PASSWORD', /POSTGRES_PASSWORD=\$\{POSTGRES_PASSWORD:\?/.test(active) && /PGPASSWORD=\$\{POSTGRES_PASSWORD:\?/.test(active), 'db + backup same source');
add('C05', 'compose 不再存在 ${DB_PASSWORD:?}/${DB_PASSWORD:-} 独立插值来源', !/\$\{DB_PASSWORD[:?]/.test(active), 'no separate DB_PASSWORD interpolation');

const guard = require(path.join(ROOT, 'server', 'utils', 'productionEnvGuard.js'));
const gMissing = guard.validateProductionSecrets({});
add('C06', '密钥校验：环境变量未设置 → 拒绝（MISSING）', !gMissing.ok && gMissing.errors.some((e) => e.key === 'JWT_SECRET' && e.code === 'MISSING') && gMissing.errors.some((e) => e.key === 'DB_PASSWORD' && e.code === 'MISSING'), gMissing.errors);
const gEmpty = guard.validateProductionSecrets({ JWT_SECRET: '', JWT_REFRESH_SECRET: '', DB_PASSWORD: '', POSTGRES_PASSWORD: '' });
add('C07', '密钥校验：空字符串 → 拒绝（EMPTY）', !gEmpty.ok && gEmpty.errors.length === 4 && gEmpty.errors.every((e) => e.code === 'EMPTY'), gEmpty.errors);
const gPlaceholder = guard.validateProductionSecrets({ JWT_SECRET: '__REQUIRED_JWT_SECRET__', JWT_REFRESH_SECRET: '__REQUIRED_JWT_REFRESH_SECRET__', DB_PASSWORD: '__REQUIRED_STRONG_DB_PASSWORD__', POSTGRES_PASSWORD: '__REQUIRED_STRONG_DB_PASSWORD__' });
add('C08', '密钥校验：示例占位符（含 __REQUIRED_）→ 全部拒绝（PLACEHOLDER）', !gPlaceholder.ok && gPlaceholder.errors.length === 4 && gPlaceholder.errors.every((e) => e.code === 'PLACEHOLDER'), gPlaceholder.errors);
const gMismatch = guard.validateProductionSecrets({ JWT_SECRET: 'a'.repeat(64), JWT_REFRESH_SECRET: 'b'.repeat(64), POSTGRES_PASSWORD: 'S7fix01-Strong-Db-Pass-9xQ!', DB_PASSWORD: 'S7fix01-Other-Db-Pass-8mW!' });
add('C09', '密钥校验：POSTGRES_PASSWORD 与 DB_PASSWORD 不一致 → 拒绝（PASSWORD_MISMATCH）', !gMismatch.ok && gMismatch.errors.some((e) => e.code === 'PASSWORD_MISMATCH'), gMismatch.errors);
const legitimate = { POSTGRES_PASSWORD: 'S7fix01-Strong-Db-Pass-9xQ!', DB_PASSWORD: 'S7fix01-Strong-Db-Pass-9xQ!', JWT_SECRET: 'a'.repeat(64), JWT_REFRESH_SECRET: 'b'.repeat(64) };
const gValid = guard.validateProductionSecrets(legitimate);
add('C10', '密钥校验：合法强随机密钥配置通过', gValid.ok && gValid.errors.length === 0, gValid.errors);
const gTemplate = guard.validateProductionSecrets(tplValues);
add('C11', '模板空值直接用于启动校验 → 拒绝', !gTemplate.ok && gTemplate.errors.some((e) => e.key === 'POSTGRES_PASSWORD' && e.code === 'EMPTY') && gTemplate.errors.some((e) => e.key === 'JWT_SECRET' && e.code === 'EMPTY'), gTemplate.errors);

// 静态模拟 compose 插值（仅 POSTGRES_PASSWORD 是 ${VAR:?}; :? 对未设置/空字符串失败，对占位符不失败 → 依赖应用启动校验拒绝）
function simulateInterpolation(text, env) {
  const errors = [];
  const activeText = text.split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join('\n');
  const out = activeText.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(:-|:\?)([^}]*)\}/g, (m, name, op, msg) => {
    const val = env[name];
    if (op === ':-') return val && String(val).length ? val : msg;
    if (val === undefined || val === null || String(val) === '') { errors.push(`required variable ${name} is missing: ${msg}`); return ''; }
    return val;
  });
  return { errors, out };
}
const simMissing = simulateInterpolation(rawCompose, {});
const simEmpty = simulateInterpolation(rawCompose, { POSTGRES_PASSWORD: '' });
add('C12', 'compose 静态插值：未设置 POSTGRES_PASSWORD → 失败', simMissing.errors.length >= 1 && simMissing.errors.some((e) => e.includes('POSTGRES_PASSWORD')), simMissing.errors);
add('C13', 'compose 静态插值：空字符串 POSTGRES_PASSWORD → 失败', simEmpty.errors.length >= 1 && simEmpty.errors.some((e) => e.includes('POSTGRES_PASSWORD')), simEmpty.errors);
const simValid = simulateInterpolation(rawCompose, legitimate);
add('C14', 'compose 静态插值：合法密钥 → 通过', simValid.errors.length === 0, simValid.errors);
try {
  const rendered = yaml.load(simValid.out);
  const eApi = rendered.services['hse-backend'].environment;
  const eWorker = rendered.services['hse-outbox-worker'].environment;
  const eDb = rendered.services['hse-db'].environment;
  const eBackup = rendered.services['backup'].environment;
  const pass = legitimate.POSTGRES_PASSWORD;
  add('C15', '合法插值后 YAML 可解析，且 API/Worker DB_PASSWORD、DB POSTGRES_PASSWORD、backup PGPASSWORD 四处值完全一致', eApi.DB_PASSWORD === pass && eWorker.DB_PASSWORD === pass && eDb.includes(`POSTGRES_PASSWORD=${pass}`) && eBackup.includes(`PGPASSWORD=${pass}`), 'all four sources equal POSTGRES_PASSWORD');
} catch (e) { add('C15', '合法插值后 YAML 可解析且四处数据库密码一致', false, e.message); }
const simPlaceholder = simulateInterpolation(rawCompose, { POSTGRES_PASSWORD: '__REQUIRED_STRONG_DB_PASSWORD__' });
const placeholderGuard = guard.validateProductionSecrets({ ...legitimate, POSTGRES_PASSWORD: '__REQUIRED_STRONG_DB_PASSWORD__', DB_PASSWORD: '__REQUIRED_STRONG_DB_PASSWORD__' });
add('C16', '示例占位符即使绕过 :? 插值也会被应用启动校验拒绝（PLACEHOLDER，不依赖插值失败）', simPlaceholder.errors.length === 0 && !placeholderGuard.ok && placeholderGuard.errors.some((e) => e.code === 'PLACEHOLDER'), placeholderGuard.errors);

// Git 跟踪与忽略检查
const git = (args) => spawnSync('git', ['-C', ROOT, ...args], { encoding: 'utf8' });
const gi = git(['check-ignore', '-q', '.env.production']);
const gTracked = git(['ls-files', '--error-unmatch', '.env.production']);
const giTpl = git(['check-ignore', '-q', 'deploy/.env.production.example']);
const gTplTracked = git(['ls-files', '--error-unmatch', 'deploy/.env.production.example']);
add('C17', '真实 .env.production 被 Git 忽略（check-ignore=0）且未被跟踪（ls-files 非 0）', gi.status === 0 && gTracked.status !== 0, { checkIgnoreStatus: gi.status, lsFilesStatus: gTracked.status });
add('C18', 'deploy/.env.production.example 未被忽略且已纳入版本控制', giTpl.status === 1 && gTplTracked.status === 0, { checkIgnoreStatus: giTpl.status, lsFilesStatus: gTplTracked.status });

// ---- C. Docker 运行环境探测 ----
let dockerProbe;
try {
  const v = execSync('docker version --format "{{.Server.Version}}"', { stdio: ['ignore', 'pipe', 'ignore'], timeout: 8000 }).toString().trim();
  dockerProbe = { available: true, version: v };
} catch (e) { dockerProbe = { available: false, error: String(e.message).split('\n')[0] }; }

const result = {
  generatedAt: new Date().toISOString(),
  root: ROOT,
  scope: 'static+pure-validation',
  note: '静态 YAML/规则校验与纯函数校验，不等于真实 docker build / docker compose config / 容器运行/重启通过；无 Docker 运行环境时真实运行标 EXTERNAL_BLOCKED',
  totals: { total: checks.length, passed: checks.filter((c) => c.pass).length, failed: checks.filter((c) => !c.pass).length },
  checks,
  dockerRuntime: dockerProbe,
  dockerRuntimeStatus: dockerProbe.available ? 'AVAILABLE_NOT_RUN_IN_THIS_SCRIPT' : 'EXTERNAL_BLOCKED',
};
fs.writeFileSync(path.join(OUT_DIR, 'docker-worker-healthcheck-check.json'), JSON.stringify(result, null, 2), 'utf8');
console.log(JSON.stringify(result.totals));
for (const c of checks) console.log((c.pass ? 'PASS ' : 'FAIL ') + c.id + ' ' + c.name + (c.pass ? '' : ' :: ' + JSON.stringify(c.detail)));
process.exit(result.totals.failed ? 1 : 0);