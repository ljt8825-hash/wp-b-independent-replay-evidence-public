# WP-B 最终独立验收报告

**任务编号**：`HSE-R04-WAVE2-LEVEL0-CLOSURE-AND-LEVEL1-PARALLEL-PREFLIGHT-01`（工作流 A）  
**验收对象**：`HSE-R04-WAVE2-WP-B-INDEPENDENT-REPLAY-CLOSURE-01` 原始公开 Release ZIP  
**最终结论**：**PASS**（证据链完整、SHA256 全量一致、独立重放结果一致）  
**证据来源标记**：`[实测]` 为本轮独立执行结果；`[回执]` 为原执行方证据包内的声明或日志；`[文档定义]` 为既有任务定义。

---

## 一、公开 Release 匿名下载与原件校验

- `[实测]` 从公开 Release 资产地址匿名 GET 下载，无 `Authorization`、Cookie、Referer：
  `https://github.com/ljt8825-hash/wp-b-independent-replay-evidence-public/releases/download/HSE-R04-WAVE2-WP-B-INDEPENDENT-REPLAY-CLOSURE-01/HSE-R04-WAVE2-WP-B-INDEPENDENT-REPLAY-CLOSURE-01.zip`
- `[实测]` HTTP 302 跳转后 `200 OK`，`Content-Length: 121988851`，`Content-Type: application/octet-stream`。
- `[实测]` 下载文件大小：`121,988,851` bytes，与预期一致。
- `[实测]` 下载文件 SHA256：`f3d3d9cad11cfd6ff79b895a724c176e6c24376d4d093b87401a2f000a8acf96`，与预期一致。
- `[实测]` ZIP 条目数：`39`；其中 `SHA256SUMS.txt` 1 个、被清单覆盖文件 38 个。

**判定：PASS**（公开 Release 匿名 GET 可用，原件哈希与大小均一致）。

---

## 二、ZIP 结构与 38 项内部 SHA256 清单

- `[实测]` 解压到独立目录 `workflow-a/extracted`，解压文件总数 `39`，额外文件 `0`。
- `[实测]` `SHA256SUMS.txt` 条目 `38`，无法解析 `0`，缺失 `0`，哈希不一致 `0`，通过 `38/38`。
- `[实测]` 清单格式为 `<sha256>  <相对路径>`，全部路径均位于解压根目录内。
- `[实测]` 关键原件哈希：
  - `git/wp-b-replay.bundle`：`7e187823057a00fc0654c80507c4ffa7b9a2dea508afea919ef57afff03d4a16`，大小 `119,506,038` bytes。
  - `dist/web-naive-dist.zip`：`984fb419aa45f3292412a68583c2620a9a7dd2d167a5be341b6ddc4798abba32`，大小 `2,445,453` bytes。
  - `dist-files-sha256.txt`：`00f66b6d75046786cef3183f7b796dd26864806d1d023863e78448588944295b`。
  - `scripts/check-prod-mw-exclusion.mjs`：`3ef50f84a9634848ce67d5f7ac09fa1d06c3896785a4335256b16b8f3cdb0f0d`。
  - `scripts/wp-b-dist-deep-audit.mjs`：`bf78836da86ed6d4d0017c27be6446352350d7ff3e6e9fac987d9e8eb893b524`。

**判定：PASS**。

---

## 三、Git Bundle 与隔离克隆验证

### 3.1 Bundle verify

- `[实测]` 在独立空裸库中执行 `git bundle verify workflow-a/extracted/git/wp-b-replay.bundle`，退出码 `0`。
- `[实测]` 输出包含：
  - `The bundle contains these 3 refs`
  - `The bundle is okay`
  - `The bundle records a complete history.`
  - `The bundle uses this hash algorithm: sha1`
- `[实测]` Bundle refs：
  - `HEAD` → `9db82362e261584b9dcbc2bfe792b6dc323c22ff`
  - `refs/heads/local/wp-b-level0-build-scan` → `9db82362e261584b9dcbc2bfe792b6dc323c22ff`
  - `refs/heads/local/w2-integration-20` → `20294a56b2b27d855f2d9ee31a81bcdba83b5561`

### 3.2 隔离克隆与提交对象

- `[实测]` 使用 `core.autocrlf=false` 从 Bundle 隔离克隆到 `workflow-a/git-clone`，退出码 `0`。
- `[实测]` 对象值：
  - HEAD：`9db82362e261584b9dcbc2bfe792b6dc323c22ff`
  - Tree：`4e6abdc69e8f0f0d312aa4aa881afb78e03562f7`
  - Parent：`20294a56b2b27d855f2d9ee31a81bcdba83b5561`
  - 基线对象 `20294a56...` 类型：`commit`，且为 HEAD 祖先（`merge-base --is-ancestor` 退出码 `0`）。
- `[实测]` `git status --porcelain=v1` 输出 `0` 行（工作树干净）。
- `[实测]` `git diff-tree --no-commit-id --name-status -r HEAD` 仅 2 个文件：
  - `A server/__tests__/wp-b-prod-mw-dist-scan.unit.test.js`
  - `M 安全看板vben/apps/web-naive/scripts/check-prod-mw-exclusion.mjs`

> 说明：首次克隆未显式设置 `core.autocrlf=false` 时，Windows 检出阶段进行 EOL 转换，导致 `git status` 出现 205 个仅行尾差异的 `M` 文件；改用 `core.autocrlf=false` 重新克隆后 `git status` 为 0 行。该现象是克隆端行尾配置差异，不是提交内容差异。

### 3.3 Diff / Patch 一致性

- `[实测]` 隔离克隆重新生成 `git diff --binary 20294a56..HEAD`：
  - 本轮 SHA256：`e2f5574adc661c147ca8eaa18b7d7065e8f2a5f32039bb7ecd928a4e344c9578`
  - 与原证据 `git/isolated-diff-20294-to-9db.patch` 一致：`true`
- `[实测]` 隔离克隆重新生成 `git show --format=fuller --stat --patch HEAD`（LF）：
  - 本轮 SHA256：`6f318ec0e96c1f97fb22bf082d3331382945b5aa2f7d39d1555eced687e3789d`
  - 与原证据 `git/isolated-commit-show-9db.patch` 一致：`true`
- `[实测]` 将 LF 输出转换为 CRLF 后：
  - 本轮 SHA256：`7c2ca7ae1a8521361b42a6949132012996d524d934c1e6d2e86b169f7cada374`
  - 与原证据 `git/original-fix-commit-9db8236.patch` 一致：`true`

**判定：PASS**（提交链、Tree、Parent、工作树、2 文件变更及 patch 均与证据回执一致）。

---

## 四、生产 dist 原件与独立复跑

### 4.1 dist ZIP 文件级校验

- `[实测]` `dist/web-naive-dist.zip`：大小 `2,445,453` bytes，SHA256 与预期一致。
- `[实测]` 解压文件数 `429`，解压总字节数 `7,825,231`，与 `dist-files-sha256.txt` 汇总一致。
- `[实测]` 逐文件校验：清单 `429` 行，通过 `429/429`，缺失 `0`，大小或 SHA 不一致 `0`，额外文件 `0`，无法解析 `0`。
- `[实测]` 独立扫描完成后再次复核：文件数 `429`，缺失 `0`，不一致 `0`，dist 未被扫描过程修改。

### 4.2 官方扫描器独立复跑

- `[实测]` 命令：`node scripts/check-prod-mw-exclusion.mjs --dist <workflow-a/dist-extracted> --json`
- `[实测]` 扫描器 SHA256 与 Bundle 隔离克隆中的修复版本一致：`3ef50f84...`
- `[实测]` 退出码 `0`，stderr `0` bytes。
- `[实测]` 结果：`passed=true`，`filesScanned=429`，`totalFindings=0`，`reviewedOccurrences=3`，`errors=0`。
- `[实测]` 与原证据 `scan/dist-scan-replay.json` 比较核心字段一致：`true`（`dist` 字段因本轮解压路径不同而不同）。
- 本轮输出 SHA256：`1385ea2755f1017a90d9d01bdadb02393394578b4201bb86bd9e35fa89ffbc83`。

### 4.3 深扫脚本独立复跑

- `[实测]` 命令：`node scripts/wp-b-dist-deep-audit.mjs --dist <workflow-a/dist-extracted>`
- `[实测]` 深扫脚本 SHA256 与原证据一致：`bf78836d...`
- `[实测]` 退出码 `0`，stderr `0` bytes。
- `[实测]` `summary`：`passed=true`，`filesScanned=429`，`textFilesScanned=427`，`totalBytes=7,825,231`，`jsCount=363`，`cssCount=63`，`htmlCount=1`，`asyncChunksFromMapDeps=381`，`asyncChunkFilesScanned=381`，`mwModuleBinding=Y`，`mwModuleCompiledEmpty=true`。
- `[实测]` 9 项检查全部 `pass=true`：
  1. `mw-named-files-absent`
  2. `unsafe-mw-route-literals-absent`
  3. `mw-route-names-absent`
  4. `local-test-transport-markers-absent`
  5. `mw-source-path-markers-absent`
  6. `glob-mw-module-key-runtime-filtered-and-empty`
  7. `async-chunks-have-no-mw-module`
  8. `html-entry-assets-exist`
  9. `relative-import-refs-complete`
- `[实测]` 与原证据 `scan/dist-deep-audit-replay.json` 比较：`summary`、`checks`、`occurrences`、`asyncChunkDetails` 全部一致（`generatedAt` 与 `distDir` 除外）。
- 本轮输出 SHA256：`16f595f84726833329df4e11db0d27220f2d2a13a9b995970ffda202b7c500aa`。

**判定：PASS**（429 文件、0 finding、9 项检查通过，结果与原回执一致）。

---

## 五、原始证据 / 重放重建证据 / 说明性材料区分

| 类别 | 证据包内文件 | 本轮处理与结论 |
|---|---|---|
| 原始证据 | `git/wp-b-replay.bundle`、`git/original-fix-commit-9db8236.patch`、`git/cat-file-*.txt`、`dist/web-naive-dist.zip`、`dist/web-naive-dist.zip.sha256`、`dist-files-sha256.txt`、`scan/original-dist-scan-final.json`、`scan/original-deep-audit.json`、`scripts/*.mjs`、`logs/dist-archive-verification.log` 等 | `[实测]` 通过 SHA256SUMS 封装，并对 Bundle 与 dist ZIP 独立重新验证；`[回执]` 其原始生成过程由原执行方日志声明。 |
| 重放重建证据 | `git/isolated-diff-20294-to-9db.patch`、`git/isolated-commit-show-9db*.patch`、`scan/*-replay.*`、`logs/*replay*`、`logs/git-isolated-*`、`logs/git-patch-*`、`logs/replay-vs-original-comparison.log` | `[实测]` 本轮重新生成 diff、patch、scan、deep-audit 并与上述重放证据逐项比对，均一致。 |
| 说明性材料 | `README-INDEPENDENT-REPLAY.md`、`SHA256SUMS.txt`、`logs/command-index.txt` | `[回执/文档]` 不把说明文字本身作为执行结果；仅作为索引，所有关键数字均以本轮实测为准。 |

---

## 六、工作流 A 结论

- `[实测]` 匿名下载、原件哈希、39 项 ZIP 结构、38 项内部 SHA256、Git Bundle verify、隔离克隆、2 文件差异与 patch、429 文件 dist、逐文件 SHA256、官方扫描、深扫 9 项、扫描后 dist 未修改：全部通过。
- `[实测]` 未发现与预期不一致项，未发现需要降级为 `PASS_WITH_GAPS` 或 `BLOCKED` 的证据缺口。
- **工作流 A 最终状态：PASS。**
- **阶段门禁**：工作流 A 已通过，第 0 层达到可接受状态；第 1 层代码实施仍需等待 ChatGPT 对本轮报告的独立验收后再另行启动。本轮未启动第 1 层代码修改。

### 本轮留档路径

- 工程目录：`D:\hse-temp-cache\wave2-level0-closure-level1-preflight-01\`
- 下载原件：`workflow-a\download\HSE-R04-WAVE2-WP-B-INDEPENDENT-REPLAY-CLOSURE-01.zip`
- 解压证据：`workflow-a\extracted\`
- 隔离克隆：`workflow-a\git-clone\`
- 扫描 JSON：`workflow-a\scan-independent.json`、`workflow-a\deep-audit-independent.json`
- 完整日志：`workflow-a\logs\`
- 复核 JSON：`workflow-a\logs\sha256sums-verification.json`、`workflow-a\logs\dist-archive-independent-verification.json`、`workflow-a\logs\replay-vs-evidence-comparison.json`