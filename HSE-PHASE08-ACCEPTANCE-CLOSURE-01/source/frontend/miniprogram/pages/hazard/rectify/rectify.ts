import { apiGet, apiPost } from '../../../utils/api'
import { requireSession } from '../../../utils/session'

interface PhotoItem {
  path: string
  token: string
}

interface Brief {
  category: string
  level: string
  description: string
  location: string
  deadline: string
  overdue: boolean
}

Page({
  data: {
    id: '',
    brief: null as Brief | null,
    photos: [] as PhotoItem[],
    note: '',
    submitting: false,
    err: '',
  },

  onLoad(options: any) {
    if (!requireSession()) return
    const id = String((options && options.id) || '')
    if (!id) {
      this.setData({ err: '缺少隐患记录参数' })
      return
    }
    this.setData({ id })
    this.loadBrief()
  },

  async loadBrief() {
    const res = await apiGet<any>('/api/mobile/hazard/detail?id=' + encodeURIComponent(this.data.id))
    if (!res.ok || !res.body || !res.body.item) {
      this.setData({ err: res.status === 403 ? res.message || '隐患整改功能仅对安环管理部人员开放' : res.message || '隐患信息加载失败' })
      return
    }
    const x = res.body.item
    this.setData({
      brief: {
        category: String(x.category || ''),
        level: String(x.level || ''),
        description: String(x.description || ''),
        location: String(x.location || ''),
        deadline: String(x.deadline || ''),
        overdue: !!x.overdue,
      },
    })
  },

  onPhotos(e: any) {
    this.setData({ photos: (e.detail && e.detail.photos) || [] })
  },

  onNote(e: any) {
    this.setData({ note: e.detail.value })
  },

  async submit() {
    if (this.data.submitting) return
    const tokens = this.data.photos.map((p) => p.token).filter(Boolean)
    if (!tokens.length) {
      wx.showToast({ title: '请先拍摄整改后照片', icon: 'none' })
      return
    }
    this.setData({ submitting: true })
    wx.showLoading({ title: '提交整改', mask: true })
    const res = await apiPost<any>('/api/mobile/hazard/rectify', {
      record_id: this.data.id,
      note: String(this.data.note || '').trim(),
      photo_tokens: tokens,
    })
    wx.hideLoading()
    this.setData({ submitting: false })
    if (!res.ok) {
      wx.showToast({ title: res.message || '提交失败，请稍后重试', icon: 'none', duration: 2600 })
      return
    }
    wx.redirectTo({
      url: '/pages/done/done?title=' + encodeURIComponent('整改已提交') + '&id=' + encodeURIComponent(this.data.id),
    })
  },
})
