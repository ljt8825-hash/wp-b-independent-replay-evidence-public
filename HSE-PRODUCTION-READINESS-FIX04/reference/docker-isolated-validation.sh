#!/usr/bin/env bash
# HSE-PRODUCTION-FIX04 WP-D：隔离 Docker 环境真实运行验证包（必须由授权人员在隔离主机执行）
# 本脚本不会触碰生产腾讯云主机；只使用独立 COMPOSE_PROJECT_NAME / 独立 .env 文件 / 独立端口。
set -euo pipefail

REPO_ROOT="${1:-/opt/hse-production-readiness-fix04}"
COMPOSE_FILE="${COMPOSE_FILE:-$REPO_ROOT/deploy/docker-compose.production.yml}"
ENV_FILE="${ENV_FILE:-$REPO_ROOT/deploy/.env.production}"

echo "[1/8] runtime preflight"
for c in docker; do command -v "$c" >/dev/null 2>&1 || { echo "EXTERNAL_BLOCKED: docker not installed" >&2; exit 20; }; done
docker info >/dev/null
docker compose version

[ -f "$COMPOSE_FILE" ] || { echo "missing compose file: $COMPOSE_FILE" >&2; exit 21; }
[ -f "$ENV_FILE" ] || { echo "missing isolated env file (copy deploy/.env.production.example and fill strong random values): $ENV_FILE" >&2; exit 22; }

echo "[2/8] compose config"
docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" config >/dev/null

echo "[3/8] real build"
docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" build hse-backend

echo "[4/8] start db/backend/worker"
docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" up -d hse-db hse-backend hse-outbox-worker

echo "[5/8] wait for API health"
for i in $(seq 1 60); do
  st=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' hse-backend 2>/dev/null || true)
  echo "  backend[$i]=$st"
  [ "$st" = "healthy" ] && break
  sleep 2
  [ "$i" = "60" ] && { echo "API_NOT_HEALTHY" >&2; exit 23; }
done
docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" ps
docker logs --tail 80 hse-backend

echo "[6/8] restart API and worker; verify recovery + same DB config"
docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" restart hse-backend hse-outbox-worker
sleep 5
docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" ps
b_env=$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' hse-backend | grep -E '^(DB_HOST|DB_PORT|DB_NAME|DB_USER)=' | sort)
w_env=$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' hse-outbox-worker | grep -E '^(DB_HOST|DB_PORT|DB_NAME|DB_USER)=' | sort)
[ "$b_env" = "$w_env" ] || { echo "API_WORKER_DB_ENV_MISMATCH" >&2; exit 24; }
echo "$b_env" | sed -E 's/^(DB_[A-Z]+)=.*/\1=<set>/'

echo "[7/8] abnormal worker exit + restart policy"
docker kill hse-outbox-worker >/dev/null
sleep 8
state=$(docker inspect -f '{{.State.Status}} restart={{.RestartCount}}' hse-outbox-worker)
echo "worker_after_kill=$state"
docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" ps hse-outbox-worker

echo "[8/8] rollback/cleanup in isolated host"
docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" down
echo "ISOLATED_DOCKER_VALIDATION_COMPLETED (still attach raw logs + Outbox lease/retry SQL evidence before claiming PASS)"