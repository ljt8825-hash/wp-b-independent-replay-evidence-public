#!/usr/bin/env bash
# HSE-PRODUCTION-READINESS-FIXUP03 / WP-C
# 生产环境只读盘点命令包（只读；不修改服务、配置、数据库；不输出任何密钥值）
# 用法：在腾讯云生产服务器上由运维人工执行，将输出脱敏后交回；不要直接公开原始输出。
# 严禁将本脚本理解为生产变更或生产验证已通过。
set -u
export LC_ALL=C
export PGCONNECT_TIMEOUT=3
echo "=== HSE WP-C READ-ONLY INVENTORY $(date -Is) ==="
echo "=== 0. identity (no secret) ==="
id; hostname; uname -a
echo "=== 1. OS / CPU / MEM / DISK ==="
(command -v lsb_release >/dev/null && lsb_release -a) || cat /etc/os-release
lscpu | grep -E '^(Architecture|CPU\(s\)|Model name):' || true
free -h
df -hT -x tmpfs -x devtmpfs
lsblk -f 2>/dev/null || true
echo "=== 2. TOOL VERSIONS ==="
for c in node npm pnpm git psql nginx pm2; do
  if command -v "$c" >/dev/null 2>&1; then
    printf '%s: ' "$c"
    case "$c" in
      psql) "$c" --version 2>&1 | head -n1 ;;
      pm2) "$c" --version 2>&1 | head -n1 ;;
      *) "$c" --version 2>&1 | head -n1 ;;
    esac
  else
    echo "$c: NOT_FOUND"
  fi
done
echo "=== 3. SERVICES / PROCESSES (no env values) ==="
systemctl list-units --type=service --state=running --no-pager 2>/dev/null | grep -Ei 'hse|node|pm2|nginx|postgres|redis' || true
if command -v pm2 >/dev/null 2>&1; then pm2 list 2>&1 || true; fi
ps -eo pid,user,comm --sort=pid | grep -Ei 'node|nginx|postgres|pm2' | grep -v grep || true
# Only selected systemd properties; redact values that look like credentials.
for u in $(systemctl list-units --type=service --state=running --no-pager --plain --no-legend 2>/dev/null | awk '{print $1}' | grep -Ei 'hse|node|pm2|nginx' || true); do
  echo "--- systemd: $u"
  systemctl show "$u" -p Id -p FragmentPath -p WorkingDirectory -p EnvironmentFiles -p ExecStart -p ExecMainPID -p ActiveState -p SubState --no-pager 2>/dev/null | sed -E 's/(password|passwd|token|secret|key|authorization)([=:])[^ ]+/\1\2<REDACTED>/Ig'
done
echo "--- process cwd/exe (no cmdline args) ---"
for pid in $(ps -eo pid,comm --no-headers | awk '$2=="node" || $2=="nginx" {print $1}'); do
  exe=$(readlink "/proc/$pid/exe" 2>/dev/null || echo "?")
  cwd=$(readlink "/proc/$pid/cwd" 2>/dev/null || echo "?")
  echo "pid=$pid exe=$exe cwd=$cwd"
done
echo "=== 4. LISTENING PORTS / NGINX ==="
(ss -lntp 2>/dev/null || netstat -lntp 2>/dev/null) | sed -E 's/(password|token|secret|key)=[^ ]+/\1=<REDACTED>/Ig' | head -n 80 || true
if command -v nginx >/dev/null 2>&1; then
  nginx -t 2>&1 || true
  echo "--- nginx effective config (directives only; no file bodies) ---"
  nginx -T 2>/dev/null | grep -E '^[[:space:]]*(server_name|listen|proxy_pass|ssl_certificate|ssl_certificate_key|root|alias|location|return|error_page)[[:space:]]' | head -n 250 || true
  echo "--- nginx certificate expiry (no keys) ---"
  for cert in $(nginx -T 2>/dev/null | awk '$1=="ssl_certificate"{gsub(/;/,"",$2); print $2}' | sort -u); do
    [ -r "$cert" ] && openssl x509 -in "$cert" -noout -subject -issuer -dates 2>&1 || echo "cert_unreadable_or_missing=$cert"
  done
fi
echo "=== 5. DEPLOYMENT DIRECTORIES / ACTUAL CODE VERSION ==="
echo "NOTE: /opt/hse-readonly 仅是只读 Git 镜像，不能当作生产运行代码；/opt/h5-mobile 仅按实际 Nginx root/进程确认，不默认等同 Express/PG 新架构。"
ls -ld /opt/hse-readonly /opt/h5-mobile 2>/dev/null || true
for d in $(systemctl show 'hse*' -p WorkingDirectory --value --no-pager 2>/dev/null | sort -u; readlink /proc/*/cwd 2>/dev/null | sort -u); do
  [ -n "$d" ] && [ -d "$d" ] || continue
  case "$d" in *hse*|*app*|*server*|*web*|*html*) ;; *) continue ;; esac
  echo "--- dir: $d"
  if [ -d "$d/.git" ] || git -C "$d" rev-parse --git-dir >/dev/null 2>&1; then
    git -C "$d" rev-parse HEAD 2>&1 || true; git -C "$d" status --porcelain 2>/dev/null | head -n 20 || true; git -C "$d" remote -v 2>/dev/null | sed -E 's#(https?://)[^/@]+@#\1<REDACTED>@#g' || true
  else
    echo "not_a_git_worktree"
  fi
  [ -f "$d/server/package.json" ] && echo "server_package_version=$(node -p "try{require('$d/server/package.json').version||''}catch(e){''}" 2>/dev/null || true)"
  [ -f "$d/server/package.json" ] && echo "server_engines=$(node -p "JSON.stringify(require('$d/server/package.json').engines||{})" 2>/dev/null || true)"
done
echo "--- active Nginx root/alias H5 checks ---"
if command -v nginx >/dev/null 2>&1; then
  for d in $(nginx -T 2>/dev/null | awk '$1=="root"||$1=="alias"{gsub(/;/,"",$2); print $2}' | sort -u); do
    [ -d "$d" ] || continue
    echo "h5_dir=$d"
    if git -C "$d" rev-parse --git-dir >/dev/null 2>&1; then git -C "$d" rev-parse HEAD 2>&1 || true; else echo "not_a_git_worktree"; fi
    echo "feishu_bitable_ref_files=$(grep -RIl --include='*.js' --include='*.html' --include='*.json' -E 'open-apis/bitable|bitable\.v1' "$d" 2>/dev/null | wc -l)"
    echo "express_v1_ref_files=$(grep -RIl --include='*.js' --include='*.html' --include='*.json' '/api/mobile/v1' "$d" 2>/dev/null | wc -l)"
  done
fi
echo "=== 6. ENV NAMES ONLY (strictly no values) ==="
echo "--- systemd EnvironmentFiles paths only ---"
systemctl show 'hse*' -p EnvironmentFiles --value --no-pager 2>/dev/null || true
echo "--- process environment variable names only ---"
for pid in $(ps -eo pid,comm --no-headers | awk '$2=="node" {print $1}'); do
  echo "pid=$pid cwd=$(readlink /proc/$pid/cwd 2>/dev/null || echo '?')"
  (tr '\0' '\n' < "/proc/$pid/environ" 2>/dev/null || true) | cut -d= -f1 | grep -E '^(NODE_ENV|PORT|DB_|POSTGRES|PG|JWT|DATA_ENCRYPTION|FEISHU|COS_|WX_|WECHAT|ATTACHMENT|OUTBOX|CORS|TRUST_PROXY|ALLOW_INTEGRATION|LOG_|PYTHON_)' | sort -u
done
echo "=== 7. POSTGRESQL READ-ONLY CHECK (only if psql already has non-interactive credentials) ==="
if command -v psql >/dev/null 2>&1 && [ -n "${PGHOST:-}" -o -n "${PGSERVICE:-}" -o -n "${PGPASSWORD:-}" -o -f "$HOME/.pgpass" ]; then
  psql -X -v ON_ERROR_STOP=0 -At <<'SQL' 2>&1 | sed -E 's#(postgres(ql)?://)[^@/]+@#\1<REDACTED>@#g'
BEGIN READ ONLY;
SELECT 'server_version='||current_setting('server_version');
SELECT 'max_connections='||current_setting('max_connections');
SELECT 'current_database='||current_database();
SELECT 'db_size_bytes='||pg_database_size(current_database());
SELECT 'migrations_table='||coalesce(to_regclass('public.schema_migrations')::text,'NULL');
SELECT 'applied_migrations='||coalesce((SELECT count(*)::text FROM public.schema_migrations),'NOT_AVAILABLE');
SELECT 'latest_migrations='||coalesce((SELECT string_agg(version||':'||sha256, ',' ORDER BY version) FROM (SELECT version, sha256 FROM public.schema_migrations ORDER BY version DESC LIMIT 10) s),'NOT_AVAILABLE');
SELECT 'connections_total='||count(*)::text FROM pg_stat_activity;
SELECT 'connections_by_datname='||coalesce(string_agg(datname||':'||cnt,','),'') FROM (SELECT datname, count(*) cnt FROM pg_stat_activity GROUP BY datname) x;
COMMIT;
SQL
else
  echo "PG_READONLY_SKIPPED: no non-interactive psql credentials; run only approved read-only SQL manually, never paste password into command line."
fi
echo "=== 8. DONE (read-only) ==="