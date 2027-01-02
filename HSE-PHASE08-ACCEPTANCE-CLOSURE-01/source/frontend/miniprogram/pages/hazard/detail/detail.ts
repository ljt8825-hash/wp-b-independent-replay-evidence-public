import { apiGet, apiPost } from '../../../utils/api'
import { requireSession, getSession } from '../../../utils/session'
import { downloadPhoto } from '../../../utils/request'

interface HazardDetail {
  recordId: string
  hazardNo: string
  finderName: string
  finderDept: string
  finderPosition: string
  findTime: string
  category: string
  level: string
  location: string
  latitude: string
  longitude: string
  description: string
  status: string
  note: string
  photoTokens: string[]
  rectifierId: string
  rectifierName: string
  rectifierDept: string
  assignerName: string
  assignedAt: string
  deadline: string
  rectifyNote: string
  rectifySubmittedAt: string
  rectifyPhotoTokens: string[]
  reviewer: string
  reviewAt: string
  reviewResult: string
  closedAt: string
  rejectCount: number
  overdue: boolean
  basis: string
  suggestion: string
  threeViolation: string
  majorHazard: string
  riskLevel: string
}

Page({
  data: {
    id: '',
    item: null as HazardDetail | null,
    chain: ['待整改', '待验收', '已闭环'],
    step: 0,
    loading: true,
    err: '',
    scenePaths: [] as string[],
    rectPaths: [] as string[],
    photoLoading: false,
    canAssign: false,
    canRectify: false,
    canReview: false,
    showReject: false,
    rejectComment: '',
    reviewing: false,
  },

  onLoad(options: any) {
    if (!requireSession()) return
    const id = String((options && options.id) || '')
    if (!id) {
      this.setData({ loading: false, err: '缺少隐患记录参数' })
      return
    }
    this.setData({ id })
  },

  onShow() {
    if (!this.data.id) return
    this.load()
  },

  async load() {
    this.setData({ loading: true, err: '', showReject: false })
    const res = await apiGet<any>('/api/mobile/hazard/detail?id=' + encodeURIComponent(this.data.id))
    if (!res.ok || !res.body || !res.body.item) {
      const msg = res.status === 403 ? res.message || '隐患排查功能仅对安环管理部人员开放' : res.message || '隐患详情加载失败'
      this.setData({ loading: false, item: null, err: msg })
      return
    }
    const item: HazardDetail = res.body.item
    const status = String(item.status || '待整改')
    const session = getSession()
    const myCode = String((session && session.employee.employee_code) || '')
    this.setData({
      item,
      loading: false,
      step: status === '已闭环' ? 2 : status === '待验收' ? 1 : 0,
      canAssign: status === '待整改' && String(item.rectifierId || '') !== myCode,
      canRectify: status === '待整改' && !!myCode && String(item.rectifierId || '') === myCode,
      canReview: status === '待验收',
      scenePaths: [],
      rectPaths: [],
    })
    this.loadPhotos(item.photoTokens || [], 'scene')
    this.loadPhotos(item.rectifyPhotoTokens || [], 'rect')
  },

  async loadPhotos(tokens: string[], scope: string) {
    if (!tokens.length) return
    this.setData({ photoLoading: true })
    const paths: string[] = []
    for (const token of tokens) {
      try {
        paths.push(await downloadPhoto(token))
      } catch {
        // 单张失败不影响其他照片
      }
    }
    if (scope === 'rect') this.setData({ rectPaths: paths, photoLoading: false })
    else this.setData({ scenePaths: paths, photoLoading: false })
  },

  preview(e: any) {
    const index = Number(e.currentTarget.dataset.index) || 0
    const scope = String(e.currentTarget.dataset.scope || 'scene')
    const urls = scope === 'rect' ? this.data.rectPaths : this.data.scenePaths
    if (!urls.length) return
    wx.previewImage({ urls, current: urls[index] })
  },

  goAssign() {
    wx.navigateTo({ url: '/pages/hazard/assign/assign?id=' + encodeURIComponent(this.data.id) })
  },

  goRectify() {
    wx.navigateTo({ url: '/pages/hazard/rectify/rectify?id=' + encodeURIComponent(this.data.id) })
  },

  onRejectTap() {
    this.setData({ showReject: true })
  },

  onRejectInput(e: any) {
    this.setData({ rejectComment: e.detail.value })
  },

  passReview() {
    this.doReview('pass')
  },

  confirmReject() {
    this.doReview('reject')
  },

  async doReview(action: string) {
    if (this.data.reviewing) return
    this.setData({ reviewing: true })
    wx.showLoading({ title: action === 'pass' ? '验收通过' : '提交打回', mask: true })
    const res = await apiPost<any>('/api/mobile/hazard/review', {
      record_id: this.data.id,
      action,
      comment: String(this.data.rejectComment || '').trim(),
    })
    wx.hideLoading()
    this.setData({ reviewing: false })
    if (!res.ok) {
      wx.showToast({ title: res.message || '操作失败，请稍后重试', icon: 'none', duration: 2600 })
      return
    }
    wx.showToast({ title: action === 'pass' ? '已通过，隐患闭环' : '已打回，待重新整改', icon: 'none', duration: 2200 })
    this.load()
  },
})
