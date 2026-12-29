# HSE-FIX07-FIX08 本机隔离测试交付包

- 任务日期：2026-12-29
- 执行阶段：第一阶段「本机原生进程隔离」，不安装 Docker、不新增服务器
- 范围：FIX07 独立测试 + FIX08 原生隔离预演 + Docker Compose 验收差距
- 结论总览：**PASS_WITH_GAPS**（原生隔离预演通过；Docker Compose 未验收；生产准入阻断保持，HSE 仍 NOT_READY）

## 安全边界声明

1. 未连接、读取、写入或修改腾讯云 HSE 正式 PostgreSQL。
2. 未执行任何生产发布、生产迁移、生产重启。
3. 未修改 G 盘原始 HSE 工作区（仅在 F 盘建立独立 clone/checkout）。
4. 未修改 D:\WeChatProjects 微信小程序项目。
5. 未读取任何真实 `.env` 内容；测试配置全部使用测试占位值，未写入任何生产密钥。
6. 未修改现有 PostgreSQL 17 Windows 服务及其数据目录。
7. 未清理 C 盘、未安装 Docker、未启用 WSL2、未安装任何软件。
8. 未修改主分支、PR #7，未合并代码。
9. 所有测试文件均位于 F 盘：`F:\hse-fix07-test`、`F:\hse-fix08-preview`。
10. 隔离测试库为独立 F 盘集群端口 55432；未以 `safety_dashboard` 作为测试库。

## 目录结构

```text
deliverables/
  README.md
  reports/
    01_FIX07_独立测试报告.md
    02_FIX08_原生隔离预演报告.md
    03_Docker_Compose_验收差距清单.md
    04_数据库隔离证据.md
  logs/        # Jest、构建、迁移、隔离套件、Express/Worker/PostgreSQL 运行日志
  evidence/    # 基线、环境、测试结果、数据库身份证据 JSON
  SHA256SUMS
  HSE-FIX07-FIX08-LOCAL-ISOLATION-01.zip
```

## 交付校验

`SHA256SUMS` 覆盖本目录下除自身与 ZIP 外的所有文件；ZIP 覆盖除自身与 SHA256SUMS 外的交付目录内容（上传后另行核验 ZIP 与 SHA256SUMS 本身）。