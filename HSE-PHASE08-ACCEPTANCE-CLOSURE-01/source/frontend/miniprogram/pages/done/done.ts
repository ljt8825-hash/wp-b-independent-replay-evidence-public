Page({
  data: {
    title: '提交完成',
    id: '',
    later: false,
  },

  onLoad(options: any) {
    this.setData({
      title: decodeURIComponent(String(options.title || '提交完成')),
      id: String(options.id || ''),
      later: String(options.later || '') === '1',
    })
  },

  goHome() {
    wx.switchTab({ url: '/pages/home/home' })
  },

  goRecords() {
    wx.setStorageSync('hse_mp_records_tab', this.data.later ? 'rectify' : 'my')
    wx.switchTab({ url: '/pages/records/records' })
  },
})
