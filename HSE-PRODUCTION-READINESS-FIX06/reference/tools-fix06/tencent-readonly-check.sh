set -u
echo "checkedAt=$(date -Is)"
echo "hostname=$(hostname)"
for c in docker podman nerdctl psql postgres pg_dump pg_restore; do if command -v $c >/dev/null 2>&1; then echo "$c=$(command -v $c)"; else echo "$c=NOT_FOUND"; fi; done
for s in docker containerd; do echo "service_$s=$(systemctl is-active $s 2>&1 | tr -d '\n')"; done
echo "node=$(node -v 2>&1)"
for s in h5-mobile hse-readonly-api; do echo "service_$s=$(systemctl is-active $s 2>&1 | tr -d '\n')"; done
f=/opt/h5-mobile/worker/storage/feishuAdapter.js
if [ -f "$f" ]; then
  echo "feishuAdapter_exists=true"
  echo "feishuAdapter_sha256=$(sha256sum "$f" | cut -d' ' -f1)"
  echo "feishuAdapter_bytes=$(stat -c %s "$f")"
  echo "feishuAdapter_mtime=$(stat -c %y "$f")"
  echo "hit_open_feishu=$(grep -c "open.feishu.cn" "$f" || true)"
  echo "hit_bitable_v1=$(grep -c "bitable/v1" "$f" || true)"
  echo "hit_createRecord=$(grep -c "createRecord" "$f" || true)"
  echo "hit_LEGACY_FEISHU_WRITE_ENABLED=$(grep -c "LEGACY_FEISHU_WRITE_ENABLED" "$f" || true)"
else echo "feishuAdapter_exists=false"; fi
if [ -d /opt/hse-readonly/.git ]; then echo "hse_readonly_git_head=$(git -C /opt/hse-readonly rev-parse HEAD 2>&1 | head -1)"; else echo "hse_readonly_git=NOT_GIT_OR_NO_ACCESS"; fi
echo "prod_readonly_env_present=$(env | grep -Ec '^(PROD_PG|PGPASSWORD|DB_HOST|DB_PASSWORD)=' || true)"
