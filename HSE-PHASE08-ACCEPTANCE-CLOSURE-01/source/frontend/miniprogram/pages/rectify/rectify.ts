import { apiGet, apiPost } from '../../utils/api'
import { requireSession } from '../../utils/session'
import { clearCheckDraft } from '../../utils/checkDraft'
import { removePending } from '../../utils/pendingRectify'

interface PhotoItem {
  path: string
  token: string
}

interface SubRow {
  name: string
  meta: string
  id: string
  department: string
}

Page({
  data: {
    rid: '',
    src: 'self',
    violation: '',
    photos: [] as PhotoItem[],
    note: '',
    submitting: false,
    canTransfer: false,
    showTransfer: false,
    subs: [] as SubRow[],
    transferring: false,
  },

  onLoad(options: any) {
    const session = requireSession()
    if (!session) return
    const rid = String(options.rid || '')
    if (!rid) {
      wx.showToast({ title: '缺少记录编号', icon: 'none' })
      return
    }
    const role = String(session.employee.role || '')
    this.setData({
      rid,
      src: String(options.src || 'self'),
      violation: decodeURIComponent(String(options.from || '')),
      canTransfer: role === '经理' || role === '公司管理',
    })
  },

  onPhotos(e: any) {
    this.setData({ photos: (e.detail && e.detail.photos) || [] })
  },

  onNote(e: any) {
    this.setData({ note: e.detail.value })
  },

  async onSubmit() {
    if (this.data.submitting) return
    if (!this.data.photos.length) {
      wx.showToast({ title: '请先拍整改后照片', icon: 'none' })
      return
    }
    this.setData({ submitting: true })
    wx.showLoading({ title: '提交整改', mask: true })

    const tokens = this.data.photos.map((p) => p.token).filter(Boolean)
    const res =
      this.data.src === 'todo'
        ? await apiPost<any>('/api/mobile/assign/complete', {
            record_id: this.data.rid,
            note: this.data.note || '已现场整改完成',
            photo_tokens: tokens,
          })
        : await apiPost<any>('/api/mobile/patrol/attach', {
            record_id: this.data.rid,
            kind: 'rectify',
            photo_tokens: tokens,
          })

    wx.hideLoading()
    this.setData({ submitting: false })

    if (!res.ok) {
      wx.showToast({ title: res.message || '提交失败', icon: 'none', duration: 2600 })
      return
    }
    removePending(this.data.rid)
    clearCheckDraft()
    wx.redirectTo({
      url: '/pages/done/done?title=' + encodeURIComponent('整改已完成') + '&id=' + encodeURIComponent(this.data.rid),
    })
  },

  async openTransfer() {
    if (this.data.showTransfer) {
      this.setData({ showTransfer: false })
      return
    }
    wx.showLoading({ title: '加载人员', mask: true })
    const res = await apiGet<any>('/api/mobile/org/subordinates')
    wx.hideLoading()
    if (!res.ok) {
      wx.showToast({ title: res.message || '加载失败', icon: 'none' })
      return
    }
    const body = res.body || {}
    const flat: any[] = []
      .concat(body.admins || [], body.managers || [], body.others || []) as any[]
    this.setData({
      showTransfer: true,
      subs: flat.map((p) => ({
        name: String(p.name || ''),
        meta: [p.position, p.department].filter(Boolean).join('　·　'),
        id: String(p.phone || ''),
        department: String(p.department || ''),
      })),
    })
  },

  async onTransfer(e: any) {
    if (this.data.transferring) return
    const idx = Number(e.currentTarget.dataset.index)
    const sub = this.data.subs[idx]
    if (!sub || !sub.id) {
      wx.showToast({ title: '该人员缺少手机号，无法转派', icon: 'none' })
      return
    }
    this.setData({ transferring: true })
    const res = await apiPost<any>('/api/mobile/assign', {
      record_id: this.data.rid,
      assignee_id: sub.id,
      assignee_name: sub.name,
      town: sub.department,
      note: this.data.note || '转派整改',
    })
    this.setData({ transferring: false })
    if (!res.ok) {
      wx.showToast({ title: res.message || '转派失败', icon: 'none', duration: 2600 })
      return
    }
    removePending(this.data.rid)
    clearCheckDraft()
    wx.redirectTo({
      url: '/pages/done/done?title=' + encodeURIComponent('已转派') + '&id=' + encodeURIComponent(this.data.rid),
    })
  },
})
