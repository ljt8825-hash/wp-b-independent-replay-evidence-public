# WP-E 评分争议与业务规则治理报告

结论：**BUSINESS_DECISION_REQUIRED（未解决，保留唯一已知失败）**。未修改评分实现、未修改测试期望。

## 1. 失败事实
- 用例：`server/services/ruleEngine/__tests__/violationAdapter.unit.test.js:143`
- 公司查处 `checkSource='company'`：测试期望 `rawScore=5`，当前实际 `1`。
- 全量 Jest：2010 PASS / 1 FAIL（该用例），无新增失败。

## 2. E-08-08 规则追溯
- `server/services/ruleEngine/adapters/violationAdapter.js` 文件头（约第 11-15、38-42 行）：
  - `P2-B1-E-08-08 重定义（2026-09-14；此前“公司检查全部扣5分”作废）`；
  - 普通三违基础扣分 `1` 分/次，权威为规则库 `scope_config.company_score`；
  - 特殊项目按 `scope_config.company_item_scores` 配置匹配（如“不戴安全头盔 5 分”）；
  - 常量 `COMPANY_SCORE = 1` 仅作 `scopeConfig` 缺失时回退，明确注释“E-08-08 前为 5”。
- 实现约第 230-236 行：`cfgCompanyScore = rule.scopeConfig.company_score ?? COMPANY_SCORE`。

## 3. 规则库真实配置来源
- `server/scripts/p2b1e0804_dev_migration.cjs`：
  - 第 64 行将 `VIOLATION003.scope_config` 合并写入 `{"company_score":5}`；
  - 第 115 行断言 `VIOLATION003 scope_config.company_score === 5`。
- 说明：正式生产规则库配置的权威来源应为 `hse_assessment_rule.scope_config`；现有 dev 迁移脚本表明配置目标值为 5，但本轮未连接生产库，不能确认生产当前实际配置值。
- 测试夹具 `violationAdapter.unit.test.js` 的 `RULE` 仅含 `deductScore:1`，**缺少 `scopeConfig.company_score`**，因此走回退 1，与期望 5 冲突。

## 4. 三种方案影响分析
| 方案 | 内容 | 影响 | 风险 |
|---|---|---|---|
| A：1 分 | 确认普通三违公司查处为 1 分，更新测试期望为 1 | 测试全绿，但可能违背已写入规则库的 `company_score=5` 业务口径 | 中：若生产配置 5，将出现测试与生产不一致 |
| B：5 分 | 实现默认改回 5 或测试期望保留 5 并强制无配置时 5 | 满足旧测试 | 高：与 E-08-08“规则库配置为唯一权威”冲突，重新引入代码双源 |
| C：配置驱动（推荐候选） | 确认权威值来自 `hse_assessment_rule.scope_config.company_score`；若业务确认普通三违为 5，则在测试夹具 `RULE.scopeConfig` 提供 5（保持现有实现），并补充配置缺失回退与特殊项目分值用例；若业务确认新口径为 1，则更新测试期望 | 消除双源，测试结果由配置驱动，可追溯 | 需业务负责人确认正式制度依据及生产配置值；未确认前不实施 |

## 5. 正式裁决单（待签）
- 裁决事项：公司查处普通三违基础分值的权威口径及配置值。
- 候选项：A 1 分 / B 5 分 / C 配置驱动（配置值：____，默认回退：1 或 5）。
- 业务制度依据（需业务负责人提供文件/条款）：____________________
- 生产 `hse_assessment_rule.scope_config` 目标值（需经授权只读核对）：____________________
- 确认人/日期：____________________
- 当前默认处理：**保留 FAIL，标记 `BUSINESS_DECISION_REQUIRED`；不修改实现、不修改期望、不视为已解决。**

## 6. 业务制度依据核查
仓库未检索到可直接替代业务负责人确认的正式制度原文链接；现有证据为 E-08-08 代码注释/dev 迁移脚本断言及历史报告文件名（如 `E-08-11-公司检查三违责任扣分分层规则修正报告.md`）。正式裁决仍需业务负责人确认，不能由技术侧自行推定。