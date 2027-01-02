import { clearSession } from '../../utils/session'

Page({
  data: {
    title: '暂无巡查权限',
    message: '当前账号未关联网格或岗位，无法进行巡查上报。请联系管理员核对台账信息。',
  },

  onLoad(options: any) {
    const message = decodeURIComponent(String(options.message || ''))
    if (message) this.setData({ message })
  },

  retry() {
    wx.switchTab({ url: '/pages/home/home' })
  },

  logout() {
    clearSession()
    wx.reLaunch({ url: '/pages/login/login' })
  },
})
