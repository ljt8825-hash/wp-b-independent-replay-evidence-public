#!/bin/bash
# F线 E2E 单命令编排：启动隔离 dev 前后端 → 就绪 → 浏览器 E2E → 清理
# 全程在一个前台命令内完成，结束时显式 kill，避免依赖跨命令存活的常驻进程。
set -u
WT=/d/hse-risk-map-01
SRV=$WT/server
WEB=$WT/安全看板vben/apps/web-naive

cleanup() {
  for pid in $(cat $SRV/f-orch-b.pid $SRV/f-orch-f.pid 2>/dev/null); do
    kill $pid 2>/dev/null
  done
  # 双保险：按端口清理
  for port in 5886 8086; do
    pids=$(netstat -ano 2>/dev/null | grep ":$port" | grep LISTENING | awk '{print $5}' | sort -u)
    for p in $pids; do taskkill //PID $p //F 2>/dev/null; done
  done
}
trap cleanup EXIT

echo "== 启动隔离 dev 后端 5886 =="
cd $SRV
DB_NAME=safety_dashboard_dev SCHEDULER_ENABLED=false WPS_GRID_SYNC=false CORS_ALLOW_ALL=true PORT=5886 node app.js > $SRV/f-orch-b.log 2>&1 &
echo $! > $SRV/f-orch-b.pid

ok=""
for i in $(seq 1 30); do
  code=$(curl -s -o /dev/null -w "%{http_code}" http://localhost:5886/api/health 2>/dev/null)
  [ "$code" = "200" ] && { ok=1; break; }
  sleep 3
done
[ -z "$ok" ] && { echo "BACKEND FAILED"; tail -30 $SRV/f-orch-b.log; exit 2; }
echo "backend ready"

echo "== 启动前端 8086（fline 配置，独立缓存，禁自动登录）=="
cd $WEB
VITE_DEV_USERNAME=admin VITE_DEV_PASSWORD=admin123 npx vite --mode development --config vite.config.fline.ts > $SRV/f-orch-f.log 2>&1 &
echo $! > $SRV/f-orch-f.pid

ok=""
for i in $(seq 1 40); do
  code=$(curl -s -o /dev/null -w "%{http_code}" http://localhost:8086/ 2>/dev/null)
  [ "$code" = "200" ] && { ok=1; break; }
  sleep 5
done
[ -z "$ok" ] && { echo "FRONTEND FAILED"; tail -40 $SRV/f-orch-f.log; exit 3; }
echo "frontend ready"

echo "== 运行浏览器 E2E =="
cd $SRV
node scripts/f-line-browser-e2e.cjs
E2E_CODE=$?
echo "e2e exit=$E2E_CODE"
exit $E2E_CODE
