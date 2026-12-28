'use strict';
// Sprint-07 WP-B：Docker 生产编排静态校验（无 Docker 运行环境时的可重复自动化检查）
// 说明：本脚本只做静态解析与规则校验，不代表真实镜像构建/容器运行通过。
const fs = require('fs');
const path = require('path');
const { createRequire } = require('module');
const ROOT = process.argv[2] || 'F:/hse-sprint07/worktrees/wt-wpb';
const req = createRequire(ROOT + '/server/package.json');
const yaml = req('js-yaml');

const outDir = 'F:/hse-sprint07/evidence/wp-b';
fs.mkdirSync(outDir, { recursive: true });

const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const checks = [];
const add = (id, name, pass, detail) => checks.push({ id, name, pass: !!pass, detail });

// ---- 1. Dockerfile.backend HEALTHCHECK 不依赖 curl ----
const df = read('deploy/Dockerfile.backend');
const hcLine = df.split(/\r?\n/).filter((l) => /HEALTHCHECK|CMD/.test(l)).join('\n');
const dfActive = df.split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join('\n');
add('B01', 'Dockerfile.backend 可执行指令不再包含 curl 探活', !/curl/.test(dfActive), 'Dockerfile.backend 非注释指令不含 curl');
add('B02', 'Dockerfile.backend HEALTHCHECK 使用 node 内置 fetch', /HEALTHCHECK[\s\S]*?node[\s\S]*?fetch\('http:\/\/127\.0\.0\.1:3000\/api\/health'\)/.test(df), String(hcLine).slice(0, 300));

// ---- 2. 解析权威 compose ----
let compose = null;
let parseErr = null;
try { compose = yaml.load(read('deploy/docker-compose.production.yml')); } catch (e) { parseErr = e.message; }
add('B03', 'deploy/docker-compose.production.yml 可被 YAML 解析', !!compose && !parseErr, parseErr || 'ok');
const svcs = (compose && compose.services) || {};

// ---- 3. 独立 Outbox Worker 存在且配置正确 ----
const worker = svcs['hse-outbox-worker'];
add('B04', '存在独立 hse-outbox-worker 服务', !!worker, worker ? 'present' : 'missing');
add('B05', 'Worker 命令为 node scripts/run-outbox-worker.cjs', !!worker && JSON.stringify(worker.command) === JSON.stringify(['node', 'scripts/run-outbox-worker.cjs']), worker && worker.command);
add('B06', 'Worker 与 API 使用相同构建（deploy/Dockerfile.backend）与镜像', !!worker && !!svcs['hse-backend'] && JSON.stringify(worker.build) === JSON.stringify(svcs['hse-backend'].build) && worker.image === svcs['hse-backend'].image, { workerBuild: worker && worker.build, apiBuild: svcs['hse-backend'] && svcs['hse-backend'].build });
add('B07', 'Worker 与 API 使用相同数据库/运行时环境（environment 完全一致）', !!worker && JSON.stringify(worker.environment) === JSON.stringify(svcs['hse-backend'].environment), worker && worker.environment);
add('B08', 'Worker 与 API 使用相同 env_file', !!worker && JSON.stringify(worker.env_file) === JSON.stringify(svcs['hse-backend'].env_file), worker && worker.env_file);
add('B09', 'API 与 Worker 的 DB_HOST 为 hse-db 且 DB_PORT 为 5432', svcs['hse-backend'].environment.DB_HOST === 'hse-db' && worker.environment.DB_HOST === 'hse-db' && String(worker.environment.DB_PORT) === '5432', { api: svcs['hse-backend'].environment.DB_HOST, worker: worker.environment.DB_HOST });
add('B10', 'Worker 无对外端口暴露', !worker.ports || worker.ports.length === 0, worker.ports || null);
add('B11', 'Worker 重启策略 unless-stopped、限制资源、只读根文件系统、drop ALL capabilities', worker.restart === 'unless-stopped' && !!worker.deploy && !!worker.deploy.resources && worker.read_only === true && Array.isArray(worker.cap_drop) && worker.cap_drop.includes('ALL') && Array.isArray(worker.security_opt) && worker.security_opt.some((x) => x.includes('no-new-privileges')), { restart: worker.restart, read_only: worker.read_only, cap_drop: worker.cap_drop });
add('B12', 'Worker 依赖 hse-db healthy 启动', !!worker.depends_on && !!worker.depends_on['hse-db'] && worker.depends_on['hse-db'].condition === 'service_healthy', worker.depends_on);
add('B13', 'Worker 具备优雅停机宽限期 stop_grace_period', !!worker.stop_grace_period, worker.stop_grace_period);

// ---- 4. API / 前端健康检查不再依赖 curl ----
const api = svcs['hse-backend'];
add('B14', 'API compose healthcheck 使用 node fetch 且不含 curl', !!api.healthcheck && JSON.stringify(api.healthcheck.test).includes('fetch(') && !JSON.stringify(api.healthcheck.test).includes('curl'), api.healthcheck && api.healthcheck.test);
add('B15', '前端 healthcheck 使用 wget（nginx:alpine 内置 busybox）且不含 curl', !!svcs['hse-frontend'].healthcheck && JSON.stringify(svcs['hse-frontend'].healthcheck.test).includes('wget') && !JSON.stringify(svcs['hse-frontend'].healthcheck.test).includes('curl'), svcs['hse-frontend'].healthcheck.test);
add('B16', '前端依赖 API healthy 与 DB healthy', svcs['hse-frontend'].depends_on['hse-backend'].condition === 'service_healthy' && svcs['hse-frontend'].depends_on['hse-db'].condition === 'service_healthy', svcs['hse-frontend'].depends_on);
add('B17', 'API 依赖 DB healthy', api.depends_on['hse-db'].condition === 'service_healthy', api.depends_on);

// ---- 5. 弱默认密码清除 ----
const rawCompose = read('deploy/docker-compose.production.yml');
const rawRoot = read('docker-compose.production.yml');
add('B18', '权威 compose 不再包含弱默认口令 hse_prod_password_2024 或 POSTGRES_PASSWORD:- 默认值', !/hse_prod_password_2024/.test(rawCompose) && !/POSTGRES_PASSWORD:-/.test(rawCompose), 'no weak default');
const requiredVars = ['POSTGRES_PASSWORD', 'DB_PASSWORD'];
for (const v of requiredVars) {
  add('B19-' + v, `${v} 使用 \${VAR:?} 强制必填`, new RegExp('\\$\\{' + v + ':\\?').test(rawCompose), 'required marker present');
}
// 静态模拟 compose 变量插值：空环境应因 :? 报错，合规环境应成功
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
const emptySim = simulateInterpolation(rawCompose, {});
add('B20', '缺少数据库密码等强制变量时插值/配置解析失败（拒绝启动）', emptySim.errors.length >= 2, emptySim.errors);
const validEnv = { POSTGRES_PASSWORD: 'S7-strong-Passw0rd!', DB_PASSWORD: 'S7-strong-Passw0rd!', JWT_SECRET: 'x'.repeat(48), JWT_REFRESH_SECRET: 'y'.repeat(48) };
const validSim = simulateInterpolation(rawCompose, validEnv);
add('B21', '配置合法时插值/配置检查通过', validSim.errors.length === 0, { errors: validSim.errors });
try {
  const rendered = yaml.load(validSim.out);
  add('B22', '合规插值后 YAML 仍可解析且关键字段生效', rendered.services['hse-db'].environment.some((x) => x === 'POSTGRES_PASSWORD=S7-strong-Passw0rd!') && rendered.services['hse-outbox-worker'].environment.DB_PASSWORD === 'S7-strong-Passw0rd!', 'rendered ok');
} catch (e) { add('B22', '合规插值后 YAML 仍可解析且关键字段生效', false, e.message); }

// ---- 6. 唯一权威入口：根 compose 已废弃为指引桩 ----
let rootCompose = null;
try { rootCompose = yaml.loadSafe ? yaml.loadSafe(rawRoot) : yaml.load(rawRoot); } catch (e) { rootCompose = null; }
const rootSvcs = (rootCompose && rootCompose.services) || {};
const rootNames = Object.keys(rootSvcs);
add('B23', '根 docker-compose.production.yml 明确标记 DEPRECATED 并指引 deploy/docker-compose.production.yml', /DEPRECATED/.test(rawRoot) && /deploy\/docker-compose\.production\.yml/.test(rawRoot), 'deprecated stub');
add('B24', '根 compose 不再定义任何可运行生产服务（无 nginx/frontend/app/postgres 冲突入口）', rootNames.every((n) => n === 'deprecated-root-compose'), rootNames);
add('B25', '权威 compose 头部声明唯一权威生产编排入口', /唯一权威生产编排入口/.test(rawCompose) && !/DEPRECATED/.test(rawCompose.split('\n').slice(0, 40).join('\n')), 'authoritative header');

// ---- 7. 敏感配置暴露与容器权限 ----
add('B26', 'API 容器 drop ALL capabilities 且 no-new-privileges', Array.isArray(api.cap_drop) && api.cap_drop.includes('ALL') && api.security_opt.some((x) => x.includes('no-new-privileges')), { cap_drop: api.cap_drop, security_opt: api.security_opt });
add('B27', 'API 端口仅绑定 127.0.0.1（不暴露公网）', Array.isArray(api.ports) && api.ports.every((p) => String(p).startsWith('127.0.0.1:')), api.ports);
add('B28', 'DB 端口仅绑定 127.0.0.1（不暴露公网）', svcs['hse-db'].ports.every((p) => String(p).startsWith('127.0.0.1:')), svcs['hse-db'].ports);
add('B29', '所有常驻服务具备日志轮转与内存限制', ['hse-frontend', 'hse-backend', 'hse-outbox-worker', 'hse-db'].every((n) => svcs[n].logging && svcs[n].logging.driver === 'json-file' && !!svcs[n].deploy.resources.limits.memory), 'logging+limits');
add('B30', '所有常驻服务重启策略为 unless-stopped', ['hse-frontend', 'hse-backend', 'hse-outbox-worker', 'hse-db'].every((n) => svcs[n].restart === 'unless-stopped'), 'restart policy');
add('B31', 'env_file 指向仓库外/未入库的 ../.env.production（敏感配置不硬编码）', JSON.stringify(api.env_file) === JSON.stringify(['../.env.production']) && !/PASSWORD\s*[:=]\s*['\"]?[A-Za-z0-9_]{6,}/.test(rawCompose), api.env_file);

// ---- 8. Docker 运行环境探测 ----
const { execSync } = require('child_process');
let dockerProbe = { available: false, version: null };
try {
  const v = execSync('docker version --format "{{.Server.Version}}"', { stdio: ['ignore', 'pipe', 'ignore'], timeout: 8000 }).toString().trim();
  dockerProbe = { available: true, version: v };
} catch (e) { dockerProbe = { available: false, error: String(e.message).split('\n')[0] }; }

const result = {
  generatedAt: new Date().toISOString(),
  scope: 'static',
  note: '本结果为静态 YAML/规则校验与插值模拟，不等于真实 docker build / docker compose config / 容器运行通过',
  totals: { total: checks.length, passed: checks.filter((c) => c.pass).length, failed: checks.filter((c) => !c.pass).length },
  checks,
  dockerRuntime: dockerProbe,
  dockerRuntimeStatus: dockerProbe.available ? 'AVAILABLE_NOT_RUN_IN_THIS_SCRIPT' : 'EXTERNAL_BLOCKED',
};
fs.writeFileSync(path.join(outDir, 'docker-config-check.json'), JSON.stringify(result, null, 2), 'utf8');
console.log(JSON.stringify(result.totals));
for (const c of checks) console.log((c.pass ? 'PASS ' : 'FAIL ') + c.id + ' ' + c.name);
process.exit(result.totals.failed ? 1 : 0);


