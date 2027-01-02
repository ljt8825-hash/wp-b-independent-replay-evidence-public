const fs = require('fs'); const path = require('path'); const root = process.argv[2]
const files = {
'pages/hazard/list/list.less': `.entry-card {
  padding: 24rpx;
}
.entry-row {
  display: flex;
  gap: 20rpx;
  margin-top: 20rpx;
}
.entry-half {
  flex: 1;
  height: 80rpx;
  font-size: 28rpx;
}
.seg-single {
  margin-bottom: 20rpx;
  padding: 0 4rpx;
  font-size: 26rpx;
  color: @muted;
}
.hz-item {
  margin-bottom: 0;
}
.hz-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 12rpx;
  margin-bottom: 14rpx;
}
.hz-desc {
  font-size: 29rpx;
  line-height: 1.6;
  color: @text;
  word-break: break-all;
}
.hz-meta {
  margin-top: 10rpx;
  font-size: @fs-aux;
  line-height: 1.6;
  color: @text-sub;
}
.hz-time {
  margin-top: 6rpx;
  font-size: @fs-cap;
  color: @muted;
}
`,
'pages/hazard/todos/todos.less': `.hz-item {
  margin-bottom: 0;
}
.hz-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 12rpx;
  margin-bottom: 14rpx;
}
.hz-desc {
  font-size: 29rpx;
  line-height: 1.6;
  color: @text;
  word-break: break-all;
}
.hz-meta {
  margin-top: 10rpx;
  font-size: @fs-aux;
  line-height: 1.6;
  color: @text-sub;
}
.hz-action {
  margin-top: 14rpx;
  font-size: 25rpx;
  color: @primary;
  text-align: right;
}
`,
'pages/hazard/review/review.less': `.hz-item {
  margin-bottom: 0;
}
.hz-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 12rpx;
  margin-bottom: 14rpx;
}
.hz-desc {
  font-size: 29rpx;
  line-height: 1.6;
  color: @text;
  word-break: break-all;
}
.hz-meta {
  margin-top: 10rpx;
  font-size: @fs-aux;
  line-height: 1.6;
  color: @text-sub;
}
.hz-time {
  margin-top: 6rpx;
  font-size: @fs-cap;
  color: @muted;
}
.hz-action {
  margin-top: 14rpx;
  font-size: 25rpx;
  color: @primary;
  text-align: right;
}
`,
'pages/hazard/form/form.less': `.step-hint {
  margin: 10rpx 0 18rpx;
  font-size: @fs-aux;
  line-height: 1.6;
  color: @muted;
}
.ui-card .ui-btn.next-btn {
  margin-top: 20rpx;
  height: 84rpx;
  font-size: 28rpx;
}
.preview-list {
  gap: 16rpx;
}
.preview-item {
  width: 208rpx;
  height: 208rpx;
  border-radius: @radius-ctl;
  overflow: hidden;
  background: #F1F5F9;
}
.preview-item image {
  display: block;
  width: 100%;
  height: 100%;
}
.loc-row {
  display: flex;
  align-items: center;
  gap: 16rpx;
  margin-top: 16rpx;
}
.loc-input {
  flex: 1;
  min-width: 0;
}
.geo-btn {
  flex: 0 0 auto;
  width: 140rpx;
  height: 88rpx;
  font-size: 28rpx;
}
`,
'pages/hazard/detail/detail.less': `.chain {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 24rpx 30rpx;
  margin-bottom: @gap-card;
  background: @card-bg;
  border-radius: @radius-card;
  box-shadow: @shadow-card;
}
.chain-item {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  position: relative;
  color: @muted;
}
.chain-dot {
  width: 44rpx;
  height: 44rpx;
  line-height: 44rpx;
  text-align: center;
  border-radius: 50%;
  background: @neutral-bg;
  color: @muted;
  font-size: 24rpx;
}
.chain-item.on .chain-dot {
  background: @primary;
  color: #FFFFFF;
}
.chain-item.on .chain-label {
  color: @primary;
  font-weight: 600;
}
.chain-label {
  margin-top: 10rpx;
  font-size: @fs-aux;
}
.hz-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 12rpx;
  margin-bottom: 10rpx;
}
.desc {
  font-size: 29rpx;
  line-height: 1.7;
  color: @text;
  word-break: break-all;
}
.ui-photos {
  gap: 16rpx;
  margin-top: 14rpx;
}
.photo {
  width: 200rpx;
  height: 200rpx;
  border-radius: @radius-ctl;
}
.photo-tip {
  font-size: @fs-aux;
  color: @muted;
  line-height: 60rpx;
}
.review-bar {
  gap: 20rpx;
  margin-bottom: @gap-card;
}
.review-half {
  flex: 1;
  width: auto;
}
.reject-card {
  margin-top: 8rpx;
}
.reject-btn {
  margin-top: 20rpx;
  height: 84rpx;
  font-size: 28rpx;
}
`,
'pages/hazard/assign/assign.less': `.step-hint {
  margin: 6rpx 0 16rpx;
  font-size: @fs-aux;
  line-height: 1.6;
  color: @muted;
}
.brief-title {
  font-size: @fs-card-title;
  font-weight: 600;
  color: @text;
}
.brief-desc {
  margin-top: 10rpx;
  font-size: 27rpx;
  line-height: 1.6;
  color: @text-sub;
  word-break: break-all;
}
.brief-loc {
  margin-top: 8rpx;
  font-size: @fs-aux;
  color: @muted;
}
.cand-tip {
  padding: 40rpx 0;
  text-align: center;
  font-size: @fs-aux;
  color: @muted;
}
.cand-list {
  margin-top: 16rpx;
  gap: 14rpx;
}
.cand {
  display: block;
  width: 100%;
  padding: 20rpx 24rpx;
  border-radius: @radius-ctl;
  text-align: left;
}
.cand-name {
  font-size: 29rpx;
  font-weight: 600;
  color: @text;
}
.cand.on .cand-name {
  color: @primary;
}
.cand-meta {
  margin-top: 6rpx;
  font-size: @fs-aux;
  color: @muted;
}
`,
'pages/hazard/rectify/rectify.less': `.step-hint {
  margin: 6rpx 0 18rpx;
  font-size: @fs-aux;
  line-height: 1.6;
  color: @muted;
}
.brief-title {
  font-size: @fs-card-title;
  font-weight: 600;
  color: @text;
}
.brief-desc {
  margin-top: 10rpx;
  font-size: 27rpx;
  line-height: 1.6;
  color: @text-sub;
  word-break: break-all;
}
.brief-meta {
  margin-top: 8rpx;
  font-size: @fs-aux;
  color: @muted;
}
`
}
for (const k of Object.keys(files)) { fs.writeFileSync(path.join(root, k), files[k]); console.log('WROTE ' + k) }
