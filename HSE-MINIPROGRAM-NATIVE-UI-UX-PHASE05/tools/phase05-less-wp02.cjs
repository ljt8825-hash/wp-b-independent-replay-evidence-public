const fs = require('fs'); const path = require('path'); const root = process.argv[2]
const files = {
'pages/check/check.less': `.quick {
  display: flex;
  gap: 16rpx;
  margin-bottom: 20rpx;
}
.quick-item {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10rpx;
  height: 80rpx;
  border-radius: @radius-ctl;
  background: @card-bg;
  font-size: 26rpx;
  color: @text-sub;
  box-shadow: @shadow-card;
}
.quick-badge {
  min-width: 34rpx;
  height: 34rpx;
  line-height: 34rpx;
  padding: 0 8rpx;
  border-radius: 100rpx;
  background: @danger-soft;
  color: @danger;
  font-size: 20rpx;
  text-align: center;
}
.stepper {
  display: flex;
  align-items: center;
  padding: 4rpx 8rpx 22rpx;
}
.step {
  display: flex;
  align-items: center;
  gap: 10rpx;
  font-size: 24rpx;
  color: @muted;
}
.step.on {
  color: @primary;
  font-weight: 600;
}
.step-no {
  width: 36rpx;
  height: 36rpx;
  line-height: 36rpx;
  border-radius: 50%;
  background: @disabled-bg;
  color: @muted;
  font-size: 22rpx;
  text-align: center;
}
.step.on .step-no {
  background: @primary;
  color: #FFFFFF;
}
.line {
  flex: 1;
  height: 2rpx;
  margin: 0 16rpx;
  background: @disabled-bg;
}
.line.on {
  background: #93C5FD;
}
.label {
  margin-bottom: 18rpx;
  font-size: @fs-card-title;
  font-weight: 600;
  color: @text;
}
.grid-line {
  margin-top: 16rpx;
  font-size: @fs-aux;
  color: @text-sub;
}
.warn {
  margin-top: 16rpx;
  padding: 16rpx 20rpx;
  border-radius: @radius-ctl;
  background: @warn-soft;
  color: @warn;
  font-size: @fs-aux;
  line-height: 1.6;
}
.choice {
  display: flex;
  align-items: center;
  padding: 24rpx;
  margin-bottom: 16rpx;
  border: 2rpx solid @border;
  border-radius: @radius-ctl;
}
.choice-danger {
  border-color: #FECACA;
  background: #FFF7F7;
}
.choice-title {
  font-size: @fs-card-title;
  font-weight: 600;
  color: @text;
}
.choice-sub {
  margin-left: auto;
  margin-right: 10rpx;
  font-size: @fs-cap;
  color: @muted;
}
.choice-arrow {
  font-size: 34rpx;
  color: #C3CAD6;
}
.picker {
  height: @ctl-h;
  line-height: @ctl-h;
  padding: 0 24rpx;
  border-radius: @radius-ctl;
  background: #F7F9FC;
  border: 2rpx solid @border;
  font-size: @fs-body;
  color: @text;
}
.ui-textarea {
  margin-top: 16rpx;
}
.ui-btn {
  margin-top: 24rpx;
}
.back-link {
  margin-top: 10rpx;
  text-align: center;
  font-size: @fs-aux;
  color: @text-sub;
}
`,
'pages/me/me.less': `.profile {
  display: flex;
  align-items: center;
  padding: 36rpx 28rpx;
  margin-bottom: @gap-card;
  border-radius: @radius-card;
  background: linear-gradient(135deg, @primary 0%, #3B82F6 100%);
  box-shadow: 0 10rpx 30rpx rgba(29, 78, 216, 0.22);
}
.avatar {
  width: 104rpx;
  height: 104rpx;
  flex-shrink: 0;
  border-radius: 50%;
  background: rgba(255, 255, 255, 0.22);
  border: 2rpx solid rgba(255, 255, 255, 0.5);
  text-align: center;
  line-height: 100rpx;
  font-size: 42rpx;
  font-weight: 700;
  color: #FFFFFF;
}
.profile-main {
  flex: 1;
  min-width: 0;
  margin-left: 24rpx;
}
.profile-name {
  font-size: 38rpx;
  font-weight: 700;
  color: #FFFFFF;
}
.profile-phone {
  margin-top: 8rpx;
  font-size: @fs-aux;
  color: rgba(255, 255, 255, 0.82);
}
.role-tag {
  flex-shrink: 0;
  padding: 6rpx 18rpx;
  border-radius: 100rpx;
  background: rgba(255, 255, 255, 0.2);
  color: #FFFFFF;
  font-size: @fs-cap;
}
.menu-card {
  padding: 0 28rpx;
}
.menu-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  height: 104rpx;
  border-bottom: 2rpx solid #F2F4F8;
  font-size: @fs-card-title;
  color: @text;
}
.menu-item:last-child {
  border-bottom: none;
}
.arrow {
  font-size: 34rpx;
  color: #C3CAD6;
}
.menu-right {
  display: flex;
  align-items: center;
}
.count {
  min-width: 36rpx;
  height: 36rpx;
  line-height: 36rpx;
  margin-right: 12rpx;
  padding: 0 10rpx;
  border-radius: 100rpx;
  background: @danger-soft;
  color: @danger;
  font-size: @fs-cap;
  text-align: center;
}
`,
'pages/login/login.less': `.login-page {
  min-height: 100vh;
  padding: 0 40rpx 60rpx;
  background: linear-gradient(180deg, @primary 0%, #3B82F6 38%, @bg 38%, @bg 100%);
}
.hero {
  padding: 80rpx 8rpx 56rpx;
  color: #FFFFFF;
}
.hero-mark {
  width: 96rpx;
  height: 96rpx;
  margin-bottom: 28rpx;
  border-radius: 28rpx;
  border: 2rpx solid rgba(255, 255, 255, 0.5);
  background: rgba(255, 255, 255, 0.18);
  text-align: center;
  line-height: 92rpx;
  font-size: 44rpx;
  font-weight: 700;
}
.hero-title {
  font-size: 48rpx;
  font-weight: 700;
  letter-spacing: 2rpx;
}
.hero-sub {
  margin-top: 12rpx;
  font-size: @fs-aux;
  color: rgba(255, 255, 255, 0.82);
}
.login-card {
  padding: 40rpx 32rpx;
  border-radius: @radius-card;
  background: @card-bg;
  box-shadow: 0 12rpx 40rpx rgba(17, 42, 102, 0.12);
}
.label {
  margin: 24rpx 0 12rpx;
  font-size: 26rpx;
  color: @text-sub;
}
.label:first-child {
  margin-top: 0;
}
.ph {
  color: #B6BDCA;
}
.pwd-wrap {
  position: relative;
}
.pwd-input {
  padding-right: 130rpx;
}
.pwd-eye {
  position: absolute;
  right: 24rpx;
  top: 0;
  height: @ctl-h;
  line-height: @ctl-h;
  font-size: 26rpx;
  color: @primary;
}
.err {
  margin-top: 20rpx;
  font-size: 26rpx;
  color: @danger;
}
.login-btn {
  margin-top: 40rpx;
}
.tip {
  margin-top: 28rpx;
  font-size: @fs-aux;
  line-height: 1.6;
  color: @muted;
}
.foot {
  margin-top: 48rpx;
  text-align: center;
  font-size: @fs-cap;
  color: #B6BDCA;
}
`,
'pages/password/password.less': `.notice {
  margin-bottom: @gap-card;
  padding: 20rpx 24rpx;
  border-radius: @radius-ctl;
  background: @warn-soft;
  color: #92400E;
  font-size: @fs-aux;
  line-height: 1.6;
}
.label {
  margin: 24rpx 0 12rpx;
  font-size: 26rpx;
  color: @text-sub;
}
.label:first-child {
  margin-top: 0;
}
.ph {
  color: #B6BDCA;
}
.err {
  margin-top: 20rpx;
  font-size: 26rpx;
  color: @danger;
}
.submit {
  margin-top: 40rpx;
}
`,
'pages/done/done.less': `.done {
  padding-top: 120rpx;
  text-align: center;
}
.badge {
  width: 140rpx;
  height: 140rpx;
  line-height: 140rpx;
  margin: 0 auto;
  border-radius: 50%;
  background: @success-soft;
  color: @success;
  font-size: 64rpx;
}
.title {
  margin-top: 32rpx;
  font-size: 38rpx;
  font-weight: 600;
  color: @text;
}
.sub {
  margin-top: 12rpx;
  font-size: @fs-aux;
  color: @muted;
}
.tip {
  margin: 28rpx 0;
  padding: 20rpx 24rpx;
  border-radius: @radius-ctl;
  background: @warn-soft;
  color: #92400E;
  font-size: @fs-aux;
  text-align: left;
  line-height: 1.6;
}
.ui-btn {
  margin-top: 24rpx;
}
.ui-btn + .ui-btn {
  margin-top: 16rpx;
}
`,
'pages/noperm/noperm.less': `.noperm {
  padding-top: 140rpx;
  text-align: center;
}
.icon {
  width: 128rpx;
  height: 128rpx;
  line-height: 128rpx;
  margin: 0 auto;
  border-radius: 50%;
  background: @warn-soft;
  color: @warn;
  font-size: 64rpx;
  font-weight: 600;
}
.title {
  margin-top: 32rpx;
  font-size: @fs-page-title;
  font-weight: 600;
  color: @text;
}
.message {
  margin: 20rpx 0 48rpx;
  font-size: 26rpx;
  color: @text-sub;
  line-height: 1.7;
  text-align: left;
}
.ui-btn {
  margin-top: 24rpx;
}
.ui-btn + .ui-btn {
  margin-top: 16rpx;
}
`
}
for (const k of Object.keys(files)) { fs.writeFileSync(path.join(root, k), files[k]); console.log('WROTE ' + k) }
