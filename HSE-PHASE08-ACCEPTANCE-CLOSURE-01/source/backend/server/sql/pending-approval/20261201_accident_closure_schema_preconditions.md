# 事故管理闭环迁移前置条件清单（待审批）

- 任务：`HSE-DESKTOP-PARALLEL-BUSINESS-CLOSURE-02-FIX-01` / A-FIX-01
- 迁移文件：`server/sql/pending-approval/20261201_accident_closure_schema.sql`
- 状态：**PENDING APPROVAL**（未执行任何生产迁移）

## 1. 依赖表（必须已存在）

| 表 | 说明 |
|---|---|
| `accidents` | 事故主记录（基线既有） |
| `accident_attachments` | 事故附件（基线既有） |
| `accident_versions` | 事故版本履历（基线既有） |
| `accident_rectifications` | 事故整改措施（基线既有表，本迁移只补列） |

## 2. 新增列

### `accidents`
- `investigator VARCHAR(64)`：调查负责人
- `investigation_process TEXT`：调查过程

### `accident_rectifications`
- `implement_note TEXT`：整改实施情况
- `submitted_at TIMESTAMPTZ`：提交验证时间
- `verified_by VARCHAR(64)`：验证人
- `verify_note TEXT`：验证意见
- `verified_at TIMESTAMPTZ`：验证时间

## 3. 新增索引（性能项，不改变接口契约）

- `idx_accident_rectifications_accident (accident_id) WHERE is_deleted = FALSE`
- `idx_accident_attachments_accident (accident_id)`
- `idx_accident_attachments_latest (accident_id, is_latest) WHERE is_deleted = FALSE`
- `idx_accident_versions_accident (accident_id)`

## 4. 兼容性要求

1. 全部为 `ADD COLUMN IF NOT EXISTS`：可重复执行，不影响既有行；旧行新列为 `NULL`。
2. 不修改任何历史列类型/语义（含 `accident_rectifications.status` 中文状态值）。
3. 新增列均为可空，无默认值回填，不需要停机窗口；建议低峰执行以缩短锁表时间。
4. 回滚仅删除新增列/索引，不影响基线数据。

## 5. 运行期行为（本 FIX 固化）

- 业务请求路径**不执行任何 DDL**；仅做 `information_schema` 只读校验。
- 缺少上述表/列时，相关接口返回 HTTP 503 + `code=SCHEMA_NOT_READY`，
  `data.missingTables` / `data.missingColumns` 列出缺口，不静默降级为成功。
- 结构校验结果在单进程内缓存为“已就绪”；迁移完成后无需重启即可恢复（未就绪不缓存）。

## 6. 验证记录（隔离库，非生产）

- 隔离库：`test_hse_accident_biz_fix_01`
- 迁移前：`accident_rectifications` 缺 5 列、`accidents` 缺 2 列 → 接口返回 `SCHEMA_NOT_READY`
- 迁移后：接口恢复；迁移 SQL 只在本隔离库执行，生产未执行。
