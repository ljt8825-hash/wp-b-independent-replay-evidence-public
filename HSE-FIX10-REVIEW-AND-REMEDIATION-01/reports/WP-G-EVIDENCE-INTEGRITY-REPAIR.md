# WP-G：FIX09 证据包完整性修复

> 状态：**PASS（FIX09 R1 修复包已生成，待随 FIX10 新分支上传并逐文件回读）**。未修改证据仓库 `main`；未伪造任何校验记录。

## 1. 独立核对对象

- 仓库：`ljt8825-hash/wp-b-independent-replay-evidence-public`
- 分支：`evidence/hse-fix09-remediation-audit-01`
- 提交：`6b9151999a33dd8b0213a19f3c6a1cfcf308761e`
- 目录：`HSE-FIX09-REMEDIATION-AUDIT-01`
- 证据仓库 `main`（上传前）：`b1f75477223ddbcff25f1910a335db1f54d70792`（本轮未修改）

## 2. 核实结果（基于本轮从 GitHub 远端实际下载重算）

重新逐文件下载该提交下 64 个 blob（`git/trees/<commit>?recursive=1` + raw 文件流），重算大小与 SHA256，报告保存为 `evidence/FIX09-remote-file-verification.json`。

| 核对项 | 结果 |
|---|---|
| 远端目录文件总数 | **64**（61 个清单内文件 + `SHA256SUMS` + 原始 ZIP + ZIP `.sha256`） |
| README 声称的 `evidence/remote-file-verification.json` 是否在远端 | **否**；远端 `evidence/` 实际只有 `pg-isolation-identity.txt`、`r04-execution-results.json`、`regression-summary.json`、`worker-e2e-result.json` |
| 该文件是否在 FIX09 原始 ZIP/解压目录/`SHA256SUMS` | **否**；FIX09 包内 62 个文件（61 个清单内文件 + SHA256SUMS），无该 JSON。本地 `F:\hse-fix09\evidence\remote-file-verification.json` 是打包后生成，未纳入原包/未上传/未纳入原 SHA256SUMS |
| `SHA256SUMS` 列出文件数 | 61 |
| 清单内文件在远端是否存在 | **全部存在，缺失 0** |
| 清单内文件大小/SHA256 是否一致 | **61/61 一致，mismatch 0** |
| 是否存在未列入 `SHA256SUMS` 的交付文件 | **是，2 个**：`HSE-FIX09-REMEDIATION-AUDIT-01.zip` 与 `HSE-FIX09-REMEDIATION-AUDIT-01.zip.sha256`（与 FIX09 README 说明“SHA256SUMS 不含自身及 ZIP”一致，非错误但需显式披露） |
| FIX09 原始 ZIP SHA256 | `1514fc8f7e2d0da1fc2cf25d04b69f7aabbd11e8b2c5d18a8b1da594798d7954`（与本地上传前一致） |
| FIX09 补丁/差异文件 | 原 FIX09 包未包含候选完整 diff/patch；FIX10 已补充导出 `FIX09-candidate.diff` 与 `FIX09-candidate.patch`（同一内容，SHA256 `fe9a8235d414665dbcf8773823bf28f4d087768fe358d55f5c90162cdd1b4fdf`），并建立与原提交 `59d3a676…` 的对应关系 |

## 3. 修复措施（R1 独立目录，不覆盖原 FIX09 包）

1. 复制 FIX09 原包目录为 `fix09-r1/HSE-FIX09-REMEDIATION-AUDIT-01-R1`，保留全部 62 个原文件内容不变。
2. 新增 `evidence/remote-file-verification.json`：内容为本轮真实远端 64 文件逐文件回读报告（含 repository/branch/commitSha/directory/verifiedFileCount/checksumListedCount/missingFromRemote/unlistedFiles/files 每条 Path/Size/Sha256 以及 `sha256MismatchCount=0`）。
3. 在 R1 README 顶部追加 FIX09-R1 修复说明：原 README 的 `evidence/remote-file-verification.json` 指向在 R1 中才首次实际纳入；注明原 FIX09 包/原分支不含该文件，R1 修正该声明。
4. 重新生成 R1 的 `SHA256SUMS`：覆盖 R1 目录除 `SHA256SUMS` 外所有文件（含新增 JSON），共 62 条；逐文件校验通过。
5. 在 FIX10 证据目录 `evidence/` 生成 `FIX09-checksum-relationships.json`：记录原 ZIP、原 ZIP `.sha256`、FIX09 解压包逐文件、原提交、补丁/diff、R1 目录及新增 verification 的校验关系与来源。
6. FIX10 新证据包随 FIX10 独立分支上传，原 FIX09 分支/目录不修改。

## 4. 原 ZIP / 解压文件 / 补丁校验关系

| 对象 | 校验值/关系 |
|---|---|
| 原 FIX09 ZIP | SHA256 `1514fc8f7e2d0da1fc2cf25d04b69f7aabbd11e8b2c5d18a8b1da594798d7954`；大小 166944；ZIP 内 62 entries（61 清单内+`SHA256SUMS`），不含 ZIP 自身 |
| 原 FIX09 ZIP `.sha256` | 内容指向原 ZIP 哈希；大小 102 |
| 原 FIX09 解压目录 | 62 文件（含 `SHA256SUMS`）；61 条清单哈希逐条匹配；原目录 README 对 verification 的声称不实（见 §2） |
| FIX09 候选 diff / binary patch | 同字节内容 18649 bytes，SHA256 `fe9a8235d414665dbcf8773823bf28f4d087768fe358d55f5c90162cdd1b4fdf`；可在 `59d3a676…` 上反向 `git apply --check --reverse` exit 0，可应用基线→候选 |
| FIX10 增量补丁 | `FIX10-fix.patch`（SHA256 `dfb9f1841ebdbad486aaaa5bbfdb3b27ab4f82e3af4845ae735a59eacfccdc66`），对应 `59d3a676… → dd74bf38…`，仅连接池重复释放修复+单测 |
| FIX09-R1 目录 | 63 文件（原 62 + verification JSON），R1 `SHA256SUMS` 列出除自身外 62 文件，逐条匹配 |

## 5. 结论

- 原 FIX09 证据包存在 **README 声称与实际文件不一致** 的真实缺陷：声称的远端校验文件未入包、未上传、未入哈希清单；其余 61 个清单内文件完整且哈希 61/61 一致，64 个远端文件总数核对通过。
- 已按“不改原包、不改证据仓库 main、新独立目录/新分支交付”的要求生成 R1 修复包；修复包上传与远端逐文件回读结果记录在 `WP-H`/最终上传回执中。