# WP-D：飞书单向副本报告

## 一、代码/静态审计结果（干净检出）

命令：`node server/scripts/audit-feishu-write-paths.cjs --root <clean-final> --out ...`，exit 0；原始结果：`evidence/final/audit-feishu-write-paths.json`、`.log`。

| 指标 | 结果 |
|---|---|
| 总发现数 | 34 |
| `allowed_production_outbox_writer` | 1（仅 `server/services/feishuBitableClient.js`） |
| `legacy_runtime_direct_writer` | 1（`grid-mobile-cloudflare/worker/storage/feishuAdapter.js`） |
| `legacy_write_guard_present` | `true`（`LEGACY_FEISHU_WRITE_ENABLED` 写守卫） |
| `legacy_write_default_state` | `DISABLED_FAIL_CLOSED_UNLESS_ENV_EXPLICIT_TRUE` |
| `legacy_worker_other` | 3 |
| `development_tool_only` | 14 |
| `test_only` | 15 |
| `unclassified_runtime_count` | 0 |
| `production_ready` | `false` |

切换阻断（脚本输出）：
1. 旧 Cloudflare Worker 未授权下线/隔离前，其 `grid-mobile-cloudflare/worker/storage/feishuAdapter.js` 仍具备直接写飞书能力；
2. 真实飞书测试应用未授权，限流/超时/权限失效联调未执行。

## 二、单向写入设计与反向写入防护

- 唯一正式写入路径：`PG 事务内 pg_sync_outbox → Outbox Worker → feishuSyncClient → feishuBitableClient → 飞书 Bitable`。
- 旧 Cloudflare Worker 适配器带 `LEGACY_FEISHU_WRITE_ENABLED` 写守卫，默认 fail-closed；旧非 v1 `/api/mobile/*` 在切换时由 Nginx 收口（仅方案，未执行生产修改）。
- 反向写入防护：全量 Jest 包含 `wps-reverse-write-hard-ban.unit.test.js` 等反向写入硬禁止测试并通过；旧服务零出站测试随套件通过。
- 历史回填/增量/字段映射/对账/切换回滚方案：见 `reference/HSE-SPRINT07-WP-D-FEISHU-CUTOVER.md`。

## 三、真实飞书测试租户验证（fail-closed）

- 运行 `node scripts/verify-feishu-test-tenant.cjs --out ...`：未设置 `ALLOW_REAL_FEISHU_TEST=1` 与测试凭据，**0 次网络调用**，输出 `status: EXTERNAL_BLOCKED`，见 `evidence/wp-d/feishu-test-tenant-live.json`。
- 矩阵中正常同步、重复幂等、429、超时、权限拒绝、token 过期、Worker 中断恢复、重试/dead、对账等真实租户项均为 `EXTERNAL_BLOCKED`/`NOT_VERIFIED`；Mock 与隔离 PG 测试通过不能替代真实租户通过证据。

## 四、生产只读盘点发现

- 腾讯云 `/opt/h5-mobile/worker/deploy.js` 与 `worker/src/feishuAdapter.js` 仍包含 `open.feishu.cn/open-apis/bitable/v1` 直接写入代码；`/opt/h5-mobile/node/server.mjs` 仍将 `/api/*` 转发到该 Worker；线上前端仍调用同源旧接口。
- 因此生产环境当前**尚未完成单向副本切换**，旧写入路径仍在服务线上流量；本轮**未修改**生产飞书权限、未停用/切换 Cloudflare Worker、未改线上 Nginx。

## 五、切换前置条件（需单独授权）

1. 提供独立飞书测试租户/测试表并运行验证脚本，保存真实矩阵证据；
2. 完成 WP-H 真实历史数据盘点、映射与对账；
3. 经单独明确授权后按切换窗口顺序：对账→收口旧 H5/旧 Worker 直写→切流到 Express/PG（Outbox 单向同步）→观察期内对账→保留回退条件；
4. 禁止未经授权修改生产飞书权限或停用线上 Worker。

## 六、结论

- 代码/静态审计：`CODE_COMPLETE`。
- 真实飞书：`EXTERNAL_BLOCKED`。
- 生产切换与旧入口收口：`EXTERNAL_APPROVAL_REQUIRED`。
- 生产门禁：`PRODUCTION_NOT_READY`。