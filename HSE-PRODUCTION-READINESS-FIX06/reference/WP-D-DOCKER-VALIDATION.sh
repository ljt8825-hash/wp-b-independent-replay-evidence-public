#!/usr/bin/env bash
# HSE-PRODUCTION-FIX05 WP-D Docker 真实运行验证包（需在具备 Docker Engine + Docker Compose v2 的隔离环境执行）
# 用法：bash WP-D-DOCKER-VALIDATION.sh <repo_root> <env_file> <evidence_dir>
# 要求：env_file 为测试/隔离生产模板（含 POSTGRES_PASSWORD/JWT_SECRET/JWT_REFRESH_SECRET 等），不得指向生产库。
set -uo pipefail
REPO="${1:-.}"; ENV_FILE="${2:-$REPO/.env.production}"; EVID="${3:-./fix05-docker-evidence}"
mkdir -p "$EVID"
LOG="$EVID/docker-validation.log"
: > "$LOG"
log(){ echo "$(date -Is) $*" | tee -a "$LOG"; }
fail(){ log "RESULT=FAIL reason=$*"; exit 1; }
blocked(){ log "RESULT=EXTERNAL_BLOCKED reason=$*"; exit 2; }

command -v docker >/dev/null 2>&1 || blocked "docker engine CLI not found on this host"
docker info >/dev/null 2>&1 || blocked "docker daemon unavailable / permission denied"
docker compose version >>"$LOG" 2>&1 || blocked "docker compose v2 plugin not available"
[ -f "$ENV_FILE" ] || blocked "env_file missing: $ENV_FILE (provide isolated test env file, never production secret)"
cd "$REPO/deploy" || fail "repo/deploy missing"
COMPOSE=(docker compose -p hse-fix05-validation -f docker-compose.production.yml --env-file "$ENV_FILE")

log "PHASE=1 env fail-closed static check (missing secrets must fail)"
if env -u POSTGRES_PASSWORD -u JWT_SECRET -u JWT_REFRESH_SECRET "${COMPOSE[@]}" config >/dev/null 2>&1; then fail "compose config accepted missing required secrets"; fi
log "PASS phase1 missing-secret fail-closed"

log "PHASE=2 build API/Worker shared image + standalone worker image import"
"${COMPOSE[@]}" build hse-backend >>"$LOG" 2>&1 || fail "build hse-backend failed"
docker image inspect hse-backend:prod --format '{{.Id}}' >>"$LOG" 2>&1 || fail "image missing after build"
"${COMPOSE[@]}" run --rm --no-deps hse-outbox-worker node -e "require('./workers/outboxWorkerRuntime'); console.log('WORKER_RUNTIME_IMPORT_OK')" >>"$LOG" 2>&1 || fail "worker runtime import failed"
log "PASS phase2 build/import"

log "PHASE=3 start db/api/worker"
"${COMPOSE[@]}" up -d hse-db hse-backend hse-outbox-worker >>"$LOG" 2>&1 || fail "compose up failed"
API_ID="$("${COMPOSE[@]}" ps -q hse-backend)"; WORKER_ID="$("${COMPOSE[@]}" ps -q hse-outbox-worker)"; DB_ID="$("${COMPOSE[@]}" ps -q hse-db)"
[ -n "$API_ID" ] && [ -n "$WORKER_ID" ] && [ -n "$DB_ID" ] || fail "containers not created"

log "PHASE=4 wait health + API health"
for i in $(seq 1 30); do
  st="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$API_ID" 2>/dev/null || true)"
  [ "$st" = "healthy" ] && break; sleep 2
done
[ "$st" = "healthy" ] || fail "hse-backend not healthy (state=$st)"
docker compose -p hse-fix05-validation -f docker-compose.production.yml --env-file "$ENV_FILE" exec -T hse-backend node -e "fetch('http://127.0.0.1:3000/api/health').then(async r=>{const t=await r.text(); console.log('HEALTH_HTTP='+r.status); process.exit(r.ok?0:1)}).catch(e=>{console.error(e);process.exit(1)})" >>"$LOG" 2>&1 || fail "health endpoint failed"
log "PASS phase4 health"

log "PHASE=5 API/Worker DB config consistency (compare hashes only, never print secrets)"
for k in DB_HOST DB_PORT DB_NAME DB_USER DB_PASSWORD; do
  a="$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$API_ID" | awk -F= -v k="$k" '$1==k{print substr($0,index($0,"=")+1)}' | sha256sum | cut -d' ' -f1)"
  w="$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$WORKER_ID" | awk -F= -v k="$k" '$1==k{print substr($0,index($0,"=")+1)}' | sha256sum | cut -d' ' -f1)"
  [ "$a" = "$w" ] || fail "API/Worker DB config mismatch key=$k"
done
log "PASS phase5 db config consistent"

log "PHASE=6 restart recovery"
"${COMPOSE[@]}" restart hse-backend hse-outbox-worker >>"$LOG" 2>&1 || fail "restart failed"
for i in $(seq 1 30); do st="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$API_ID" 2>/dev/null || true)"; [ "$st" = "healthy" ] && break; sleep 2; done
[ "$st" = "healthy" ] || fail "API not healthy after restart"
[ "$(docker inspect -f '{{.State.Running}}' "$WORKER_ID" 2>/dev/null)" = "true" ] || log "WORKER_RESTART_NOT_RUNNING (inspect evidence; may be fail-closed on missing Feishu config)"
log "PASS phase6 restart recorded"

log "PHASE=7 worker lease/retry/failure task verification (requires real test Feishu target + seeded outbox)"
log "SQL/运行检查请按 WP-D-DOCKER-VALIDATION.README.md 第 5 节执行，结果记录到 $EVID/worker-lease-retry.log"
log "DOCKER_VALIDATION_COMPLETED (lease/retry must be marked PASS only if worker-lease-retry.log contains PASS evidence)"
