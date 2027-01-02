import { apiGet, apiPost } from '../../utils/api'
import { requireSession } from '../../utils/session'
import { loadCheckDraft, saveCheckDraft, clearCheckDraft, newClientRequestId, nowLocalInspectTime, CheckPhoto } from '../../utils/checkDraft'

interface PatrolMeta {
  success?: boolean
  message?: string
  grid_resolved?: string
  grid_mode?: string
  grids?: string[]
  problem_types?: string[]
  violation_types?: string[]
}

Page({
  data: {
    step: 1,
    photos: [] as CheckPhoto[],
    problemTypes: [] as string[],
    problemIndex: 0,
    description: '',
    showPatrolForm: false,
    metaReady: false,
    metaMessage: '',
    grid: '',
    submitting: false,
    myPending: 0,
    dispatchPending: 0,
    isDispatchRole: false,
    role: '',
  },

  onShow() {
    const session = requireSession()
    if (!session) return
    const role = String(session.employee.role || '')
    const draft = loadCheckDraft()
    this.setData({
      role,
      isDispatchRole: role === '公司管理' || role === '经理',
      photos: draft.photos,
      description: draft.description,
      problemIndex: 0,
    })
    this.loadMeta()
    this.loadBadges()
  },

  async loadMeta() {
    const res = await apiGet<PatrolMeta>('/api/mobile/patrol/meta')
    if (!res.ok) {
      this.setData({ metaReady: false, metaMessage: res.message || '巡查信息加载失败' })
      return
    }
    const body = res.body || {}
    const grids: string[] = Array.isArray(body.grids) ? body.grids : []
    const grid = String(grids[0] || '')
    const problemTypes: string[] = Array.isArray(body.problem_types) ? body.problem_types : []
    this.setData({
      metaReady: true,
      metaMessage: String(body.message || ''),
      grid,
      problemTypes,
      problemIndex: 0,
    })
    saveCheckDraft({ grid })
  },

  async loadBadges() {
    const res = await apiGet<any>('/api/mobile/summary')
    if (!res.ok) return
    this.setData({
      myPending: Number(res.body.pending) || 0,
      dispatchPending: Number(res.body.dispatch_pending) || 0,
    })
  },

  onPhotos(e: any) {
    const photos = (e.detail && e.detail.photos) || []
    this.setData({ photos })
    saveCheckDraft({ photos })
  },

  toClassify() {
    if (!this.data.metaReady) {
      wx.showToast({ title: this.data.metaMessage || '暂不可巡查', icon: 'none' })
      return
    }
    this.setData({ step: 2 })
  },

  backToPhoto() {
    this.setData({ step: 1, showPatrolForm: false })
  },

  showPatrol() {
    this.setData({ showPatrolForm: true })
  },

  startVio() {
    saveCheckDraft({
      photos: this.data.photos,
      grid: this.data.grid,
      inspectionTime: nowLocalInspectTime(),
      violation: '',
      person: null,
      problemType: '',
      description: '',
    })
    wx.navigateTo({ url: '/pages/vio/vio' })
  },

  onProblem(e: any) {
    this.setData({ problemIndex: Number(e.detail.value) || 0 })
  },

  onDesc(e: any) {
    this.setData({ description: e.detail.value })
  },

  async submitPatrol() {
    if (this.data.submitting) return
    this.setData({ submitting: true })
    wx.showLoading({ title: '正在提交', mask: true })

    const problemTypes = this.data.problemTypes
    const problemType = String(problemTypes[this.data.problemIndex] || '其他')
    const photos = this.data.photos
    const body = {
      inspection_time: nowLocalInspectTime(),
      grid: this.data.grid,
      problem_type: problemType,
      description: '巡查结果：' + (problemType || '无异常') + (this.data.description ? '；' + this.data.description : ''),
      is_violation: '否',
      client_request_id: newClientRequestId(),
      source: this.data.isDispatchRole ? '派发' : '上报',
      photo_taken: photos.length > 0,
      photo_tokens: photos.map((p) => p.token).filter(Boolean),
    }

    const res = await apiPost<any>('/api/mobile/patrol/submit', body)
    wx.hideLoading()
    this.setData({ submitting: false })

    if (!res.ok) {
      wx.showToast({ title: res.message || '提交失败', icon: 'none', duration: 2600 })
      return
    }
    const recordId = String((res.body.recordIds && res.body.recordIds[0]) || '')
    clearCheckDraft()
    this.setData({ step: 1, photos: [], showPatrolForm: false, description: '' })
    wx.navigateTo({
      url: '/pages/done/done?title=' + encodeURIComponent('巡查已提交') + '&id=' + encodeURIComponent(recordId),
    })
  },

  goRectifyList() {
    wx.setStorageSync('hse_mp_records_tab', 'rectify')
    wx.switchTab({ url: '/pages/records/records' })
  },

  goDispatchList() {
    wx.setStorageSync('hse_mp_records_tab', 'dispatch')
    wx.switchTab({ url: '/pages/records/records' })
  },
})
