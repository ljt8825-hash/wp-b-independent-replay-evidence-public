# WP-D FIX07 业务回归及业务裁决报告

结论：**PASS_WITH_GAPS / BUSINESS_DECISION_REQUIRED**。全量 Jest 2009/2010 通过，唯一失败为既有业务评分争议，未修改测试期望，未修改评分实现。

## 1. 全量回归结果
- 命令：`npx jest --config jest.config.js --runInBand`（清除 `ALLOW_INTEGRATION_TESTS` 与 `DB_*` 等集成环境变量）
- 结果：`Test Suites: 1 failed, 109 passed, 110 total；Tests: 1 failed, 2009 passed, 2010 total`
- 日志：`logs/jest-full.log`
- 新增 WP-A 门控单测 11 项包含在通过数内。
- 构建：`npm run build` exit 0（日志 `logs/build.log`）
- Worker 语法：`node --check workers/feishuOutboxWorker.js` exit 0；`node --check scripts/worker-e2e-isolated.cjs` exit 0。

## 2. 已知唯一失败
`server/services/ruleEngine/__tests__/violationAdapter.unit.test.js:143`
- 用例：公司查处 `check_source='company'` 期望 `company.rawScore === 5`，实际 `1`。
- 状态：`BUSINESS_DECISION_REQUIRED`，保留失败，标记已知问题。

## 3. 评分规则来源追溯
`server/services/ruleEngine/adapters/violationAdapter.js` 文件头及实现明确：
- P2-B1-E-08-08 起，公司来源分值唯一权威为规则库 `scope_config`：
  - `company_score` 为普通三违基础扣分（当前定义 `COMPANY_SCORE = 1`）；
  - `company_item_scores` 为特殊项目分值（如“不戴安全头盔”等按关键词匹配）；
  - 未配置时回退历史常量 1；
  - 非 company 来源按规则库基准分 1 分/次；`NULL_SCORE = 1`。
- 注释说明 E-08-08 前公司查处普通三违为 5 分，之后由规则库配置接管。因此当前实现返回 1 与现行代码设计一致，而测试断言仍停留在旧口径 5 分。

## 4. 待业务裁决材料
需要业务负责人确认以下之一（本轮不自行选择）：
1. 若现行规则确为“普通三违公司查处基础 1 分、特殊项目按 `company_item_scores` 配置”：更新测试期望为 1，并补一条使用规则库 `company_score=5` 的配置驱动用例；
2. 若业务要求普通三违公司查处仍为 5 分：调整规则库/实现默认分值或配置，同时更新 `COMPANY_SCORE` 注释与规则配置证据；
3. 确认是否存在测试夹具 `RULE` 未提供 `scopeConfig.company_score` 导致回落 1 的情况，应由规则库种子数据提供权威配置，而不是在适配器硬编码。

## 5. LF/CRLF 与锁文件
- 本轮独立检出使用 LF，基线未出现行尾相关的额外 Jest 失败；唯一失败与行尾无关。
- 候选提交 diff 较大包含部分既有文件行尾/格式归一化，需合并前由维护者复核。
- 未执行生产依赖变更；依赖锁文件一致性以既有 `npm ci`/构建结果为准，本轮未安装新软件、未新增依赖。