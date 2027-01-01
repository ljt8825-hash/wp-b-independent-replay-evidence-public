# 详情页吸底操作专项核验（FIX01-P1，仅 pages/detail）

- 页面：`miniprogram/pages/detail/detail.wxml` / `detail.less`（`detail.ts` 本轮未改）
- 验证环境：微信开发者工具模拟器，`windowWidth=390`、`windowHeight=753`、`screenHeight=844`、safeAreaBottom=34px、pixelRatio=3
- 原始测量：`02-tests/SIMULATOR-VERIFY.json`（checks C-00–C-12 与 measurements）

## 1. 实现方式

```
.detail-page { display:flex; flex-direction:column; min-height:100vh; box-sizing:border-box; }
.ui-page.detail-page.ui-page-has-bar { padding-bottom: 0; }   /* 仅当 record && canContinue */
.detail-page .ui-action-bar { margin-top: auto; }             /* 短页推底；长页保持 sticky bottom:0 */
```

- 根节点：`<view class="ui-page ui-page-safe detail-page {{record && canContinue ? 'ui-page-has-bar' : ''}}">`
- `.ui-action-bar` 定义保持在 `app.less`（v2 规范层）未改：`position: sticky; bottom: 0; z-index: 10; padding: 16rpx 8rpx calc(16rpx + env(safe-area-inset-bottom)); background:@bg; border-top:2rpx solid @border;`
- 未修改原生导航栏与胶囊区；未使用 `position: fixed`；无动画。

## 2. 上轮实现与本轮差异

| 场景 | 上轮（8a58be0） | 本轮（23384e5） |
|---|---|---|
| 长页滚动中 | 操作栏吸在视口底部 ✔ | 同左（sticky）✔ |
| 长页滚到底 | 操作栏下方还有页面外层 48rpx+安全区空白，且操作栏内再计一次安全区 → 底部双重留白 | 页面底部 padding 归零，安全区只由操作栏承担一次，操作栏底边与视口底部齐平 |
| 短页（内容不足一屏） | sticky 不生效，操作栏停在内容末尾、悬在屏幕中间 | flex `margin-top:auto` 把操作栏推至视口底部，仍保留安全区 |

## 3. 逐项核验结果

| 核验项 | 结论 | 实测/依据 |
|---|---|---|
| sticky 吸底是否正常 | PASS | C-03 滚动中部 `bar.bottom=752.59`（视口 753）；C-04 滚到底 `bar.bottom=752.59` |
| 长页面滚动表现 | PASS | C-02 `scrollHeight=1175 > winH=753`；滚动中部/底部操作栏始终贴底；C-05 最后卡片 `bottom=642.59 ≤ bar.top=654.59` |
| 短页面滚动表现 | PASS | C-08/C-10 `scrollHeight=753=winH`，`bar.bottom=753` 贴底；C-09 `bar.top=655 ≥ lastCard.bottom=550.8` 不压内容 |
| 底部安全区是否留足 | PASS | C-06 按钮底边到视口底部 `42.41px ≥ safeAreaBottom 34px`（操作栏下内边距 16rpx=8px + 安全区 34px ≈ 42px） |
| 是否遮挡页面内容 | PASS | 操作栏为流内元素（sticky/auto margin），滚动至末尾时最后一张卡片底边在操作栏顶边之上（C-05/C-09）；滚动过程中被操作栏覆盖的区域可继续上滚查看 |
| 是否影响原 onContinue 事件 | PASS | C-07 点击吸底按钮实际跳转 `pages/rectify/rectify`，query `rid=R20261228-0012&src=todo&from=未佩戴安全帽(URL编码)`；`detail.ts` 的 `onContinue` 本轮零改动 |
| 是否改变按钮显示条件 | PASS | WXML 条件仍为 `record && canContinue`；C-11 经理（非待办接收人）不显示；C-12 `todo_status=已完成` 不显示 |
| 是否改变其他页面 | 未改 | 仅新增 `.detail-page` 局部样式与根节点 class 表达式；`hazard/*`、`training/*` 等其他详情页未触碰，未推广 |

## 4. 局限与提示
- 以上为开发者工具模拟器（iPhone 12/13 Pro 机型，含 34pt 底部安全区）测量，**真机未测（NOT_RUN）**；不同 Android 机型的安全区与键盘弹起场景仍需真机验证。
- 短页场景通过 mock 记录 `R-SHORT-001`（无照片、非三违、存在本人待整改待办）构造，仅用于验证布局，不代表真实业务记录。
