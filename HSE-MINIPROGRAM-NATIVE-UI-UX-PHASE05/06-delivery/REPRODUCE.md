# PHASE05 复现说明（REPRODUCE）

以下命令均在 Windows PowerShell 7、Node.js 22、TypeScript 5.4.5（npx 临时调用，不写入项目依赖）、微信开发者工具（模拟器自动化端口 9420）环境执行。脚本位于证据包 `tools/`（由 `G:\hse-dashboard\.worktrees\mp-uiux-tools\` 原样复制，运行前设 `NODE_PATH` 指向含 `typescript@5.4.5` 与 `miniprogram-automator` 的工具 `node_modules`）。

约定：
- `$WT = G:\hse-dashboard\.worktrees\miniprogram-1-native-uiux`（候选 worktree，HEAD=`93c17cf3b4ba1840acc652300923ebd4462d6ae0`）
- `$BASE = G:\hse-dashboard\.worktrees\miniprogram-1-baseline`（main `c1f0b36` 对照 worktree）
- `$EV = G:\hse-dashboard\HSE-MINIPROGRAM-NATIVE-UI-UX-PHASE05`
- `$RECHECK = G:\hse-dashboard\HSE-MINIPROGRAM-NATIVE-UI-UX-FIX01-RECHECK`
- `$env:NODE_PATH = 'G:\hse-dashboard\.worktrees\mp-uiux-tools\node_modules'`

## 1. 基线与提交核对

```powershell
git -C $WT status --short
git -C $WT branch --show-current
git -C $WT log --reverse --format='%H | %P | %T | %s' d9fa33683c79cb12107918f2866720ee27499a28..HEAD
git -C $WT diff --stat d9fa336..HEAD
```

## 2. 静态审计、不变量、S15

```powershell
node G:\hse-dashboard\.worktrees\mp-uiux-tools\phase05-audit.cjs $WT "$EV\03-audit\STATIC-AUDIT-FINAL.log"
node "$EV\tools\verify-invariants.cjs" $BASE $WT "$EV\05-tests\INVARIANTS-PHASE05.md" *> "$EV\05-tests\INVARIANTS-PHASE05.log"
node "$RECHECK\tools\photo-grid.test.cjs" "$WT\miniprogram\components\photo-grid\photo-grid.ts" "$EV\05-tests\S15-test-result.json" *> "$EV\05-tests\S15-PHOTO-GRID-TEST.log"
```

## 3. TypeScript

```powershell
Push-Location $WT
npx -y -p typescript@5.4.5 tsc --noEmit --skipLibCheck -p tsconfig.json
npx -y -p typescript@5.4.5 tsc --noEmit -p tsconfig.json
Pop-Location
```

预期：`--skipLibCheck` 退出码 0、无输出；全量退出码 2，仅有 `typings/types/wx/lib.wx.app.d.ts(265,57): error TS2344` 一条基线既有错误。

## 4. 原始目录保护

`01-inventory/ORIGINAL-BASELINE-SHA256-BEFORE.txt` 记录 157 个文件的 `sha256  relpath`；完成所有工作后再次遍历 `D:\WeChatProjects\miniprogram-1` 逐文件计算 SHA256 并比对缺失/多余文件，结果写入 `01-inventory/ORIGINAL-PROTECTION-PHASE05.log`（预期 `sha256_diff: 0 / missing: 0 / extra: 0 / RESULT: PASS`）。本轮未在 D 盘原始目录执行写入命令。

## 5. 模拟器截图与自动化回归（需微信开发者工具，不是真机）

1. 用微信开发者工具打开对应 worktree 的 `miniprogram` 项目（before 为 detached worktree `miniprogram-1-phase05-before` @ d9fa336；after 为 `$WT` @ 93c17cf）。
2. 执行 `cli open --project <worktree>` 与 `cli auto --auto-port 9420`；在 IDE 工具栏点击“普通编译”，确认登录页出现、模拟器可响应。
3. 确认 IDE 窗口在前台（其他应用抢焦点会导致 automator 超时），执行：

```powershell
node G:\hse-dashboard\.worktrees\mp-uiux-tools\phase05-shots.cjs "$EV\04-screenshots\WP01-after"        # 26 页；也可追加 from to 区间，例如 6 6 或 24 24
node "$RECHECK\tools\shot.cjs" feature "$EV\04-screenshots\SAMPLES-REGRESSION"
node "$RECHECK\tools\fix01-verify.cjs" "$EV\04-screenshots\FIX01-REGRESSION" "$EV\05-tests\SIMULATOR-FIX01-VERIFY.json"
```

- `phase05-shots.cjs` 与 `fix01-verify.cjs`/`shot.cjs` 只在运行时注入 mock 会话/请求并生成合成占位图，不修改源码。
- 预期：after 26 张 PNG；`FIX01` 输出 `SUMMARY total=27 passed=27 failed=0`；样板 11 张 PNG。

## 6. 打包与校验

- `git -C $WT archive --format=zip -o "$EV\06-delivery\PHASE05-SOURCE-CODE.zip" HEAD`（提交后完整源码）。
- `PHASE05-COMPLETE-DELIVERY.zip` 包含证据目录除自身与 `SHA256SUMS.txt`/`FILE_SIZES.txt`/`REMOTE_VERIFY.json` 外的全部文件（含源码 ZIP）。
- `SHA256SUMS.txt` 格式 `sha256  relpath`（UTF-8 无 BOM，正斜杠）；`FILE_SIZES.txt` 格式 `size  relpath`；两者覆盖除这三份元数据外的全部文件。
- 公开证据仓库上传后通过匿名 `raw.githubusercontent.com` 逐文件回读并比对大小与 SHA256，结果见根目录 `REMOTE_VERIFY.json`。
