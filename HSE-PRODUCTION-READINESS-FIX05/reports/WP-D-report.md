# WP-D 报告：Docker、飞书、COS、微信外部上线门禁（FIX05）

状态：**材料/脚本已准备；真实外部验证 = `EXTERNAL_BLOCKED` / `EXTERNAL_APPROVAL_REQUIRED`**。本轮未修改生产权限、未停用/切换 Cloudflare Worker、未修改生产 COS/微信配置、未覆盖 D 盘原始小程序。

## 1. 只读环境核验证据
| 环境 | 检查结果 | 证据文件 |
| --- | --- | --- |
| 本地 Windows（FIX05 工作机） | `docker/podman/nerdctl NOT_FOUND`；`wsl_distros` 空；无 `DB_HOST/DB_PASSWORD/PGPASSWORD/PROD_PG_URL`；无 `COS_SECRET_ID/COS_SECRET_KEY/TENCENT_SECRET_ID`；无 `WECHAT_APPID/WECHAT_SECRET` | `evidence/wp-d/local-runtime-check.log` |
| 腾讯云 `82.156.23.157`（root@，只读检查，ssh key `C:\Users\honey\.ssh\h5_mobile_deploy2`） | hostname `VM-0-17-ubuntu`；`docker/podman/nerdctl/psql/postgres` 全部 `NOT_FOUND`；`docker/containerd` inactive；node v20.20.2；`h5-mobile`、`hse-readonly-api` active；`/opt/h5-mobile/worker/storage/feishuAdapter.js` 仍含 `open.feishu.cn=1`、`bitable/v1=9`、`createRecord=3`（旧 Worker 飞书直写路径仍存在）；`/opt/hse-readonly` git rev-parse 因 dubious ownership 失败，未改远端 git 配置 | `evidence/wp-d/tencent-readonly-check.log` |
| D 盘原始微信小程序 `D:\WeChatProjects\miniprogram-1` | 只读统计：157 文件、1,329,792 字节；未修改/未覆盖 | `evidence/wp-d/wechat-original-files.txt` |

## 2. 已交付材料
| 工作项 | 文件 | 说明 |
| --- | --- | --- |
| D1 Docker | `reference/WP-D-DOCKER-VALIDATION.sh`、`reference/WP-D-DOCKER-VALIDATION.README.md` | 基于权威 `deploy/docker-compose.production.yml`、`deploy/Dockerfile.backend`；环境/服务检查、缺密钥 fail-closed、API/Worker 共享镜像构建与运行时导入、启动/健康检查、DB 配置哈希一致性、重启恢复；含 Worker 租约恢复/重试/失败任务人工步骤与报告模板 |
| D2 飞书 | `reference/WP-D-FEISHU-CUTOVER-AND-ROLLBACK.md` | 全量飞书写入入口（正式/历史兼容/废弃/待关闭）、权限收口清单、切流顺序、切换前追平、切换后对账、失败补偿、回滚方案、测试租户矩阵 |
| D3 COS | `reference/WP-D-COS-VALIDATION-CHECKLIST.md` | 私有桶/最小权限/环境条件、上传、下载、短时 URL、权限隔离、元数据关联、删除、GC、失败补偿、凭据脱敏 8 项验证矩阵与证据要求 |
| D4 微信 | `reference/WP-D-WECHAT-MINIPROGRAM-VALIDATION.md` | 复用 D 盘 157 文件只读基线；测试账号/AppID/Secret/真机条件；登录、员工身份绑定、后端认证、角色权限、核心 API、附件上传下载、真机兼容 8 项矩阵 |

## 3. 外部阻断清单
见 `evidence/wp-d/external-blocked.json`。核心结论：
- Docker 真实构建/启动/健康检查/重启/Worker 租约恢复与重试：`EXTERNAL_BLOCKED`（本地与腾讯云均无 Docker Engine）；静态脚本与历史自动测试不冒充真实容器运行 PASS。
- 生产 PG 只读预检/备份恢复：`EXTERNAL_BLOCKED`/`EXTERNAL_APPROVAL_REQUIRED`（无生产只读账号，未连接生产库）。
- 飞书测试租户同步/追平/对账/旧写入口收口：`EXTERNAL_BLOCKED`/`EXTERNAL_APPROVAL_REQUIRED`（无测试租户凭据；旧 Worker 直写仍存在，未获授权停用/改权限）。
- COS 真实联调：`EXTERNAL_BLOCKED`（无真实测试桶与 CAM 凭据）。
- 微信真机/真实登录/员工绑定：`EXTERNAL_BLOCKED`（无测试账号、AppID/Secret、真机环境）。

## 4. 需要在隔离/测试/变更窗口执行的事项
- 隔离 Docker 主机（非生产）执行 `WP-D-DOCKER-VALIDATION.sh` + 第 5 节 Worker 租约/重试验证，提供真实测试飞书租户。
- 生产 PG 只读账号：运行 `WP-C-PRODUCTION-PG-PRECHECK.sql`；独立恢复库做备份恢复演练。
- 测试租户/测试桶/测试微信 AppID：分别按 COS/微信/飞书矩阵执行并归档原始日志。
