const fs = require('fs'); const path = require('path'); const root = process.argv[2]
const files = {
'pages/stat/stat.less': `.ui-list {
  margin-bottom: 8rpx;
}
.stat-item {
  margin-bottom: 0;
}
.stat-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12rpx;
}
.stat-time {
  font-size: 22rpx;
  color: @muted;
}
.stat-title {
  margin-top: 14rpx;
  font-size: @fs-card-title;
  font-weight: 600;
  color: @text;
  line-height: 1.45;
}
.stat-sub {
  margin-top: 8rpx;
  font-size: @fs-aux;
  color: @text-sub;
  line-height: 1.5;
}
`,
'pages/vio/vio.less': `.vio-grid {
  gap: 16rpx;
}
.vio-item {
  width: calc(50% - 8rpx);
  min-height: 108rpx;
  padding: 20rpx;
  border-radius: 18rpx;
  background: @card-bg;
  font-size: 26rpx;
  line-height: 1.45;
}
`,
'pages/person/person.less': `.search-card {
  padding: 20rpx;
}
.search {
  display: flex;
  gap: 12rpx;
}
.search-input {
  flex: 1;
  min-width: 0;
  height: 80rpx;
  font-size: 26rpx;
}
.search-btn {
  flex: 0 0 140rpx;
  width: 140rpx;
  height: 80rpx;
  font-size: 26rpx;
}
.avatar-town {
  background: #E0F2FE;
  color: #0284C7;
}
.drill {
  margin-left: 16rpx;
  font-size: 22rpx;
  color: @primary;
}
`,
'pages/confirm/confirm.less': `.violation {
  font-size: 32rpx;
  font-weight: 600;
  color: @danger;
  line-height: 1.5;
}
.person-card {
  display: flex;
  align-items: center;
}
.p-avatar {
  width: 88rpx;
  height: 88rpx;
  font-size: 32rpx;
}
.p-main {
  flex: 1;
  min-width: 0;
}
.p-name {
  font-size: 32rpx;
  font-weight: 600;
  color: @text;
}
.p-meta {
  margin-top: 6rpx;
  font-size: @fs-aux;
  color: @text-sub;
}
.call {
  flex-shrink: 0;
  padding: 12rpx 24rpx;
  border-radius: 100rpx;
  background: @primary-soft;
  color: @primary;
  font-size: @fs-aux;
}
.shot {
  display: block;
  width: 100%;
  height: 320rpx;
  border-radius: @radius-ctl;
  background: @neutral-bg;
}
.ui-card .ui-btn {
  margin-top: 20rpx;
}
.ui-card .ui-btn + .ui-btn {
  margin-top: 16rpx;
}
.hint {
  margin-top: 18rpx;
  font-size: @fs-cap;
  color: @muted;
  text-align: center;
  line-height: 1.6;
}
`,
'pages/rectify/rectify.less': `.violation {
  font-size: @fs-card-title;
  font-weight: 600;
  color: @danger;
  line-height: 1.5;
}
.rid {
  margin-top: 10rpx;
  font-size: @fs-cap;
  color: @muted;
}
.transfer-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.transfer-title {
  margin-bottom: 0;
}
.toggle {
  margin-left: 16rpx;
  font-size: @fs-aux;
  color: @primary;
  flex-shrink: 0;
}
.sub-row {
  display: flex;
  align-items: center;
  padding: 18rpx 0;
  border-top: 2rpx solid #F2F4F8;
}
.sub-row:first-child {
  margin-top: 8rpx;
}
.sub-main {
  flex: 1;
  min-width: 0;
}
.sub-name {
  font-size: @fs-body;
  color: @text;
}
.sub-meta {
  margin-top: 4rpx;
  font-size: @fs-cap;
  color: @muted;
}
.sub-arrow {
  margin-left: 12rpx;
  font-size: @fs-aux;
  color: @primary;
}
.ui-page > .ui-btn {
  margin-top: 8rpx;
}
`
}
for (const k of Object.keys(files)) { fs.writeFileSync(path.join(root, k), files[k]); console.log('WROTE ' + k) }
