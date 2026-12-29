$ErrorActionPreference='Stop'
$repo='F:\hse-production-readiness-fix07\worktrees\integration'
$compose=Get-Content "$repo\deploy\docker-compose.production.yml" -Raw
$df=Get-Content "$repo\deploy\Dockerfile.backend" -Raw
$guard=Get-Content "$repo\server\utils\productionEnvGuard.js" -Raw
$apiBlock=(($compose -split '(?m)^  hse-backend:\s*$')[1] -split '(?m)^  hse-outbox-worker:\s*$')[0]
$workerBlock=($compose -split '(?m)^  hse-outbox-worker:\s*$')[1]
$checks=[ordered]@{
  checkedAt=(Get-Date).ToString('o')
  composeFile='deploy/docker-compose.production.yml'
  rootComposeIsDeprecatedStub=((Get-Content "$repo\docker-compose.production.yml" -Raw) -match 'DEPRECATED')
  hasApiService=($compose -match '(?m)^\s*hse-backend:')
  hasWorkerService=($compose -match '(?m)^\s*hse-outbox-worker:')
  workerUsesSameImage=($workerBlock -match 'image:\s*hse-backend:prod')
  workerCommandRunsOutbox=($workerBlock -match 'run-outbox-worker\.cjs')
  workerHealthcheckDisabled=($workerBlock -match 'healthcheck:\s*\r?\n\s*disable:\s*true')
  apiHealthcheckNodeFetch=($apiBlock -match "fetch\('http://127\.0\.0\.1:3000/api/health'\)")
  apiBindsLoopback=($apiBlock -match '127\.0\.0\.1:3000:3000')
  apiDependsOnDbHealthy=($apiBlock -match 'depends_on:\s*hse-db:\s*condition:\s*service_healthy')
  workerDependsOnDbHealthy=($workerBlock -match 'depends_on:\s*hse-db:\s*condition:\s*service_healthy')
  composePostgresFailClosed=($compose -match 'POSTGRES_PASSWORD:\?')
  envFileReferenced=($apiBlock -match 'env_file:\s*-\s*\.\./\.env\.production' -and $workerBlock -match 'env_file:\s*-\s*\.\./\.env\.production')
  envGuardRejectsMissingPlaceholderMismatch=($guard -match 'JWT_SECRET' -and $guard -match 'JWT_REFRESH_SECRET' -and $guard -match 'DB_PASSWORD' -and $guard -match '__REQUIRED_' -and $guard -match 'PASSWORD_MISMATCH')
  workerSingleReplica=($workerBlock -match 'replicas:\s*1')
  workerReadOnlyRootfs=($workerBlock -match 'read_only:\s*true')
  dbPasswordSingleSource=($compose -match 'DB_PASSWORD:\s*\$\{POSTGRES_PASSWORD:\?')
  dockerfileBase=([regex]::Match($df,'FROM\s+(\S+)').Groups[1].Value)
  dockerfileNonRootUser=($df -match '(?m)^USER\s+nodejs')
  dockerfileHealthcheckFetch=($df -match "fetch\('http://127\.0\.0\.1:3000/api/health'\)")
  dockerfileRunsApi=($df -match 'CMD\s+\["node",\s*"app\.js"\]')
  hasDockerEngine=[bool](Get-Command docker -ErrorAction SilentlyContinue)
}
$checks | ConvertTo-Json -Depth 4 | Set-Content -Encoding utf8 'F:\hse-production-readiness-fix07\evidence\wp-d\docker-static-check.json'
$checks.GetEnumerator() | ForEach-Object { "$($_.Key)=$($_.Value)" }


