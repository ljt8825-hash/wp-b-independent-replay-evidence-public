# WP-F Compose 静态验收脚本（不安装 Docker、不启动容器、不执行 Compose 发布）
# 输出：PASS / FAIL / NOT_TESTED 逐项结果。动态验收项因无 Docker 且未获批准，一律 NOT_TESTED。
$ErrorActionPreference = 'Stop'
$repo = 'F:\hse-fix10\worktrees\fix10'
$rows = New-Object System.Collections.Generic.List[object]
function Add-Row([string]$id, [string]$item, [string]$status, [string]$detail) {
  $rows.Add([pscustomobject]@{ Id = $id; Item = $item; Status = $status; Detail = $detail })
}
function Read-Text([string]$rel) { $p = Join-Path $repo $rel; if (Test-Path $p) { return (Get-Content -Raw -LiteralPath $p) } else { return $null } }

$compose = Read-Text 'docker-compose.yml'
$dfBackend = Read-Text 'Dockerfile.backend'
$dfRoot = Read-Text 'Dockerfile'
$serverLock = Test-Path (Join-Path $repo 'server\package-lock.json')
$rootPkg = Read-Text 'package.json'
$serverPkg = Read-Text 'server\package.json'

Add-Row 'F-01' 'Compose/Dockerfile 资产存在' $(if ($compose -and $dfBackend -and $dfRoot) { 'PASS' } else { 'FAIL' }) 'docker-compose.yml / Dockerfile.backend / Dockerfile'
Add-Row 'F-02' 'postgres 服务定义' $(if ($compose -match '(?m)^\s+postgres:') { 'PASS' } else { 'FAIL' }) '当前存在 postgres:15-alpine'
Add-Row 'F-03' 'backend 服务定义' $(if ($compose -match '(?m)^\s+backend:') { 'PASS' } else { 'FAIL' }) '当前存在 backend（Dockerfile.backend）'
Add-Row 'F-04' 'frontend 服务定义' $(if ($compose -match '(?m)^\s+frontend:') { 'PASS' } else { 'FAIL' }) '当前存在 frontend（Dockerfile.frontend.vben）'
Add-Row 'F-05' '独立 Worker 服务定义' $(if ($compose -match '(?m)^\s+worker:') { 'PASS' } else { 'FAIL' }) '当前 docker-compose.yml 无 worker 服务'
Add-Row 'F-06' 'backend healthcheck' $(if ($compose -match 'healthcheck' -and $compose -match 'backend:[\s\S]*?healthcheck') { 'PASS' } else { 'FAIL' }) '当前仅 postgres 有 healthcheck'
Add-Row 'F-07' 'frontend healthcheck' $(if ($compose -match 'frontend:[\s\S]*?healthcheck') { 'PASS' } else { 'FAIL' }) '当前 frontend 无 healthcheck'
Add-Row 'F-08' '启动依赖条件' $(if ($compose -match 'depends_on' -and $compose -match 'condition: service_healthy') { 'PASS_WITH_GAPS' } else { 'FAIL' }) 'backend 依赖 postgres healthy；frontend 仅普通 depends_on backend，无 healthy 条件'
Add-Row 'F-09' '网络隔离定义' $(if ($compose -match '(?m)^networks:') { 'PASS' } else { 'FAIL' }) '当前无自定义 networks；postgres 端口映射到宿主所有接口'
Add-Row 'F-10' '资源限制' $(if ($compose -match 'mem_limit|deploy:|resources:') { 'PASS' } else { 'FAIL' }) '当前无 CPU/内存限制'
Add-Row 'F-11' '日志轮转' $(if ($compose -match 'logging:' -and $compose -match 'max-size') { 'PASS' } else { 'FAIL' }) '当前无 logging driver/轮转配置'
Add-Row 'F-12' '持久化卷' $(if ($compose -match 'postgres_data') { 'PASS_WITH_GAPS' } else { 'FAIL' }) '有 postgres_data；backend uploads 为宿主绑定挂载 ./server/uploads，无附件对象存储/COS 配置'
Add-Row 'F-13' '密码/JWT 默认值治理' $(if ($compose -match 'hse_app_password|hse-safety-dashboard-secret-key-2024') { 'FAIL' } else { 'PASS' }) '当前含弱默认 POSTGRES_PASSWORD 与 JWT_SECRET 默认值'
Add-Row 'F-14' '镜像版本锁定' $(if ($compose -match '@sha256:') { 'PASS' } else { 'FAIL' }) '当前 postgres:15-alpine、node:20-alpine 等为可变 tag，无 digest 锁定；PostgreSQL 17 本机验证版本与 15 不一致'
Add-Row 'F-15' 'Dockerfile.backend 后端锁文件' $(if ($dfBackend -match 'COPY\s+server/package(-lock)?\.json' -and $dfBackend -match 'server/package-lock\.json' -and $dfBackend -match 'npm ci') { 'PASS' } else { 'FAIL' }) '当前 COPY package*.json（根 package.json 无 dependencies），未复制 server/package-lock.json；server 有 20 个依赖，镜像将缺依赖'
Add-Row 'F-16' 'Dockerfile 主构建锁文件使用' $(if ($dfRoot -match 'COPY server/package-lock\.json' -and $dfRoot -match 'npm ci') { 'PASS' } else { 'FAIL' }) '根 Dockerfile 复制了 server 锁文件但执行 npm install，不是 npm ci --no-audit --no-fund；且额外 npm install 动态追加 OTel 包导致锁文件漂移'
Add-Row 'F-17' '后端 HEALTHCHECK 指令' $(if ($dfBackend -match '(?im)^\s*HEALTHCHECK\s') { 'PASS' } else { 'FAIL' }) 'Dockerfile.backend 无 HEALTHCHECK'
Add-Row 'F-18' 'server 锁文件存在' $(if ($serverLock) { 'PASS' } else { 'FAIL' }) 'server/package-lock.json 存在；根 package.json 无 dependencies，不能代替 server 锁文件'
Add-Row 'F-19' 'compose config 解析' 'NOT_TESTED' '未执行 docker compose config（无 Docker/未获批准，不安装 Docker）'
Add-Row 'F-20' '容器构建' 'NOT_TESTED' '未执行 docker build；需外部批准 Docker 环境'
Add-Row 'F-21' '容器启动与健康检查' 'NOT_TESTED' '未执行 docker compose up/healthcheck；需外部批准'
Add-Row 'F-22' 'Worker 容器独立运行与真实飞书联调' 'NOT_TESTED' '未执行真实飞书联调；Mock E2E 8/8 不代表真实外部联调'
Add-Row 'F-23' 'PostgreSQL 容器数据卷/初始化' 'NOT_TESTED' '未启动容器；另注意 ./sql:/docker-entrypoint-initdb.d 会把历史 unified_schema.sql 等全部挂载，存在初始化顺序/失败风险，禁止当生产正式迁移'

$rows | Format-Table -AutoSize | Out-String -Width 240 | Write-Output
$fail = @($rows | Where-Object { $_.Status -eq 'FAIL' }).Count
$pass = @($rows | Where-Object { $_.Status -eq 'PASS' }).Count
$gaps = @($rows | Where-Object { $_.Status -eq 'PASS_WITH_GAPS' }).Count
$notTested = @($rows | Where-Object { $_.Status -eq 'NOT_TESTED' }).Count
Write-Output "SUMMARY total=$($rows.Count) pass=$pass pass_with_gaps=$gaps fail=$fail not_tested=$notTested"
