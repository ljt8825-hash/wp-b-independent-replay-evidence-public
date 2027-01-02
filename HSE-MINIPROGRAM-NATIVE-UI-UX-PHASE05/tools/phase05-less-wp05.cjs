const fs = require('fs'); const path = require('path'); const root = process.argv[2]
const files = {
'pages/training/home/home.less': `.month-bar {
  display: flex;
  align-items: center;
  padding: 16rpx 12rpx;
  margin-bottom: 16rpx;
}
.month-arrow {
  width: 72rpx;
  height: 72rpx;
  line-height: 68rpx;
  text-align: center;
  font-size: 44rpx;
  color: @muted;
}
.month-picker {
  flex: 1;
}
.month-main {
  text-align: center;
}
.month-text {
  font-size: 40rpx;
  font-weight: 600;
  color: @text;
}
.month-sub {
  margin-top: 4rpx;
  font-size: @fs-cap;
  color: @muted;
}
.role-line {
  display: flex;
  align-items: center;
  gap: 12rpx;
  padding: 0 4rpx 16rpx;
  font-size: @fs-aux;
  color: @muted;
}
.role-text {
  color: @text-sub;
}
.role-town {
  padding-left: 12rpx;
  border-left: 2rpx solid @border;
}
.ok-text {
  color: @success;
  font-size: 26rpx;
}
.progress-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 16rpx 0;
  border-bottom: 2rpx solid #F2F4F8;
}
.progress-row:last-child {
  border-bottom: none;
}
.progress-label {
  font-size: @fs-body;
  color: @text;
}
.reminder {
  background: @warn-soft;
}
.reminder-row {
  display: flex;
  align-items: flex-start;
  gap: 10rpx;
  margin-top: 8rpx;
  color: #92400E;
  font-size: 26rpx;
  line-height: 1.6;
}
.reminder-dot {
  font-weight: 700;
}
.reminder-text {
  flex: 1;
}
.notice {
  background: @warn-soft;
}
.notice-title {
  font-size: 28rpx;
  font-weight: 600;
  color: #92400E;
}
.notice-text {
  margin-top: 8rpx;
  font-size: @fs-aux;
  color: #92400E;
  line-height: 1.7;
}
.error-box {
  text-align: center;
}
.error-text {
  font-size: @fs-body;
  color: @danger;
  line-height: 1.6;
}
.ui-card .ui-btn.error-btn {
  margin-top: 20rpx;
  height: 76rpx;
  font-size: 28rpx;
}
`,
'pages/training/onboard/onboard.less': `.month-bar {
  padding: 12rpx 24rpx;
}
.month-picker {
  width: 100%;
}
.month-pick {
  font-size: 32rpx;
  font-weight: 600;
}
.month-text {
  color: @text;
}
.month-tag {
  font-size: @fs-cap;
  font-weight: 400;
  color: @muted;
  margin-left: 12rpx;
}
.list-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  padding: 4rpx 4rpx 8rpx;
}
.list-title {
  font-size: 32rpx;
  font-weight: 600;
  color: @text;
}
.list-count {
  font-size: @fs-aux;
  color: @muted;
}
.list-tip {
  margin: 0 0 16rpx;
  text-align: left;
}
.cand {
  gap: 16rpx;
}
.cand-name {
  display: flex;
  align-items: center;
  gap: 12rpx;
}
.back-line {
  display: flex;
  align-items: center;
  gap: 8rpx;
  padding: 4rpx 4rpx 20rpx;
  font-size: @fs-body;
  color: @primary;
}
.back-arrow {
  font-size: 36rpx;
}
.error-box {
  text-align: center;
}
.error-text {
  font-size: @fs-body;
  color: @danger;
  line-height: 1.7;
  margin-bottom: 20rpx;
}
.submit-btn {
  margin-top: 24rpx;
}
`,
'pages/training/towns/towns.less': `.month-bar {
  padding: 12rpx 24rpx;
}
.month-picker {
  width: 100%;
}
.month-pick {
  font-size: 32rpx;
  font-weight: 600;
}
.month-text {
  color: @text;
}
.all-line {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 24rpx 28rpx;
  margin-bottom: 20rpx;
  border-radius: @radius-card;
  background: @primary-soft;
  color: @primary;
  font-size: @fs-body;
  font-weight: 600;
}
.all-arrow {
  font-size: 36rpx;
}
.town {
  gap: 16rpx;
}
.town-right {
  display: flex;
  align-items: center;
  gap: 8rpx;
  flex-shrink: 0;
}
.error-box {
  text-align: center;
}
.error-text {
  font-size: @fs-body;
  color: @danger;
  line-height: 1.7;
  margin-bottom: 20rpx;
}
`,
'pages/training/admins/admins.less': `.month-bar {
  padding: 12rpx 24rpx;
}
.month-picker {
  width: 100%;
}
.month-pick {
  font-size: 32rpx;
  font-weight: 600;
}
.month-text {
  color: @text;
}
.head-line {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  padding: 4rpx 4rpx 8rpx;
}
.head-title {
  font-size: 32rpx;
  font-weight: 600;
  color: @text;
}
.head-count {
  font-size: @fs-aux;
  color: @muted;
}
.head-tip {
  margin: 0 0 20rpx;
  text-align: left;
}
.group-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12rpx;
}
.group-name {
  font-size: @fs-card-title;
  font-weight: 600;
  color: @text;
}
.group-sub {
  margin: 6rpx 0 8rpx;
  font-size: @fs-aux;
  color: @muted;
}
.rec {
  display: flex;
  align-items: center;
  gap: 12rpx;
  padding: 20rpx 0;
  border-top: 2rpx solid #F2F4F8;
}
.rec-main {
  flex: 1;
  min-width: 0;
}
.rec-title {
  font-size: @fs-body;
  font-weight: 500;
  color: @text;
}
.rec-sub {
  margin-top: 4rpx;
  font-size: @fs-cap;
  color: @muted;
  line-height: 1.5;
  word-break: break-all;
}
.rec-arrow {
  font-size: 34rpx;
  color: #C5CBD6;
}
.error-box {
  text-align: center;
}
.error-text {
  font-size: @fs-body;
  color: @danger;
  line-height: 1.7;
  margin-bottom: 20rpx;
}
`,
'pages/training/list/list.less': `.month-bar {
  padding: 12rpx 24rpx;
}
.month-picker {
  width: 100%;
}
.month-pick {
  font-size: 32rpx;
  font-weight: 600;
}
.month-text {
  color: @text;
}
.month-sub {
  font-size: @fs-cap;
  font-weight: 400;
  color: @muted;
}
.filter {
  padding: 20rpx 24rpx;
}
.filter-row {
  display: flex;
  align-items: center;
  gap: 12rpx;
}
.filter-input {
  flex: 1;
  min-width: 0;
  height: 72rpx;
  background: #F7F9FC;
  border: 2rpx solid @border;
  border-radius: 12rpx;
  padding: 0 20rpx;
  font-size: 26rpx;
}
.filter-btn {
  flex-shrink: 0;
  padding: 0 26rpx;
  height: 72rpx;
  line-height: 72rpx;
  background: @primary;
  color: #FFFFFF;
  border-radius: 12rpx;
  font-size: 26rpx;
}
.filter-clear {
  flex-shrink: 0;
  padding: 0 8rpx;
  font-size: 26rpx;
  color: @muted;
}
.filter-hint {
  margin-top: 12rpx;
  font-size: @fs-cap;
  color: @muted;
}
.chips {
  white-space: nowrap;
  margin-bottom: 16rpx;
}
.chip {
  display: inline-block;
  padding: 10rpx 26rpx;
  margin-right: 12rpx;
  background: @card-bg;
  border: 2rpx solid @border;
  border-radius: 100rpx;
  font-size: @fs-aux;
  color: @text-sub;
}
.chip-on {
  background: @primary;
  border-color: @primary;
  color: #FFFFFF;
  font-weight: 600;
}
.count-line {
  padding: 0 4rpx 12rpx;
  font-size: @fs-aux;
  color: @muted;
}
.group-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12rpx;
}
.group-left {
  flex: 1;
  min-width: 0;
}
.group-name {
  font-size: @fs-card-title;
  font-weight: 600;
  color: @text;
}
.group-sub {
  margin-top: 4rpx;
  font-size: @fs-cap;
  color: @muted;
}
.group-time {
  flex-shrink: 0;
  font-size: @fs-cap;
  color: @muted;
}
.rec {
  display: flex;
  align-items: center;
  gap: 12rpx;
  padding: 20rpx 0;
  border-top: 2rpx solid #F2F4F8;
}
.rec:first-of-type {
  margin-top: 12rpx;
}
.rec-main {
  flex: 1;
  min-width: 0;
}
.rec-title {
  font-size: @fs-body;
  font-weight: 500;
  color: @text;
}
.rec-sub {
  margin-top: 4rpx;
  font-size: @fs-cap;
  color: @muted;
  line-height: 1.5;
  word-break: break-all;
}
.rec-arrow {
  font-size: 34rpx;
  color: #C5CBD6;
}
.error-box {
  text-align: center;
}
.error-text {
  font-size: @fs-body;
  color: @danger;
  line-height: 1.7;
  margin-bottom: 20rpx;
}
`,
'pages/training/detail/detail.less': `.detail-title {
  font-size: 34rpx;
  font-weight: 700;
  color: @text;
  line-height: 1.4;
}
.detail-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 10rpx;
  margin: 12rpx 0 8rpx;
}
.sub {
  color: @muted;
  font-size: @fs-aux;
}
.reject-card {
  background: @danger-soft;
}
.reject-title {
  font-size: @fs-body;
  font-weight: 600;
  color: @danger;
}
.reject-text {
  margin-top: 8rpx;
  font-size: 27rpx;
  color: @danger;
  line-height: 1.7;
  word-break: break-all;
}
.photo-loading {
  padding: 32rpx 0;
  text-align: left;
}
.ui-photos {
  gap: 14rpx;
  margin-top: 12rpx;
}
.photo {
  width: 196rpx;
  height: 196rpx;
  border-radius: 14rpx;
  background: #F2F4F8;
}
.empty-photo {
  text-align: center;
}
.his {
  padding: 18rpx 0;
  border-bottom: 2rpx solid #F2F4F8;
}
.his:last-child {
  border-bottom: none;
}
.his-main {
  display: flex;
  align-items: center;
  gap: 12rpx;
}
.his-ver {
  font-size: @fs-body;
  font-weight: 600;
  color: @text;
}
.his-sub {
  margin-top: 6rpx;
  font-size: 23rpx;
  color: @muted;
}
.his-reason {
  margin-top: 6rpx;
  font-size: @fs-aux;
  color: @danger;
  line-height: 1.6;
}
.ui-action-row {
  gap: 16rpx;
  margin-top: 20rpx;
}
.half {
  flex: 1;
  width: auto;
}
.full {
  width: 100%;
}
.error-box {
  text-align: center;
}
.error-text {
  font-size: @fs-body;
  color: @danger;
  line-height: 1.7;
  margin-bottom: 20rpx;
}
`,
'pages/training/todos/todos.less': `.head-line {
  display: flex;
  align-items: center;
  gap: 12rpx;
  padding: 4rpx 4rpx 20rpx;
}
.head-title {
  font-size: 34rpx;
  font-weight: 700;
  color: @text;
}
.todo {
  padding: 24rpx 28rpx;
}
.todo-main {
  padding-bottom: 4rpx;
}
.todo-title {
  font-size: @fs-card-title;
  font-weight: 600;
  color: @text;
}
.todo-reason {
  margin-top: 8rpx;
  font-size: 26rpx;
  color: @danger;
  line-height: 1.6;
  word-break: break-all;
}
.todo-sub {
  margin-top: 8rpx;
  font-size: @fs-cap;
  color: @muted;
}
.ui-card .ui-btn.todo-btn {
  width: 220rpx;
  height: 72rpx;
  margin: 18rpx 0 0 auto;
  font-size: 26rpx;
  border-radius: 14rpx;
}
.error-box {
  text-align: center;
}
.error-text {
  font-size: @fs-body;
  color: @danger;
  line-height: 1.7;
  margin-bottom: 20rpx;
}
`,
'pages/training/inspect/inspect.less': `.month-bar {
  padding: 12rpx 24rpx;
}
.month-picker {
  width: 100%;
}
.month-pick {
  font-size: 32rpx;
  font-weight: 600;
}
.month-text {
  color: @text;
}
.overview {
  padding: 24rpx 8rpx;
}
.ov-tip {
  margin: -8rpx 0 16rpx;
  text-align: left;
}
.ui-seg {
  margin-bottom: 12rpx;
}
.seg-on {
  background: @success-soft;
  color: @success;
  font-weight: 600;
}
.seg-none {
  background: @warn-soft;
  color: @warn;
  font-weight: 600;
}
.row-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12rpx;
}
.row-left {
  flex: 1;
  min-width: 0;
}
.row-name {
  font-size: 32rpx;
  font-weight: 600;
  color: @text;
}
.row-sub {
  margin-top: 4rpx;
  font-size: 23rpx;
  color: @muted;
}
.row-reject {
  margin-top: 10rpx;
  padding: 12rpx 16rpx;
  background: @danger-soft;
  border-radius: 12rpx;
  font-size: @fs-aux;
  color: @danger;
  line-height: 1.6;
}
.row-locked {
  margin-top: 14rpx;
  padding: 14rpx 16rpx;
  background: @bg;
  border-radius: 12rpx;
  font-size: 25rpx;
  color: @text-sub;
}
.submit-btn {
  margin-top: 12rpx;
}
.error-box {
  text-align: center;
}
.error-text {
  font-size: @fs-body;
  color: @danger;
  line-height: 1.7;
  margin-bottom: 20rpx;
}
`
}
for (const k of Object.keys(files)) { fs.writeFileSync(path.join(root, k), files[k]); console.log('WROTE ' + k) }
