// app.ts
// 登录态与业务数据统一由 utils/session.ts / utils/request.ts 管理，这里只做启动占位。
App<IAppOption>({
  globalData: {},
  onLaunch() {
    // 隐私授权：基础库 2.32.3+ 支持。用户同意后全局生效，
    // 拍照（chooseMedia）与定位（getLocation）不再被隐私拦截。
    // 低版本无此 API 时，微信会在首次调用隐私接口时自行弹窗。
    const requestPrivacy = (wx as any).requirePrivacyAuthorize
    if (typeof requestPrivacy === 'function') {
      requestPrivacy({ success: () => {}, fail: () => {} })
    }
    // 不做 wx.login 自动换 token：当前版本使用手机号 + 密码登录，
    // 后续接入微信一键登录时在此处补充 openid 绑定流程。
  },
})
