import { apiPost } from '../../../utils/api'
import { downloadPhoto } from '../../../utils/request'
import { requireSession } from '../../../utils/session'
import {
  ONBOARD_SLOTS,
  monthLabel,
  recordTitle,
  shortTime,
  statusClass,
} from '../training-util'

interface PhotoSection {
  label: string
  tokens: string[]
  paths: string[]
  loading: boolean
}

interface HistoryRow {
  version: number
  status: string
  cls: string
  time: string
  reviewer: string
  reason: string
  current: boolean
}

function toast(title: string) {
  wx.showToast({ title, icon: 'none', duration: 2600 })
}

Page({
  data: {
    loading: true,
    loaded: false,
    error: '',
    kind: 'daily',
    recordId: '',
    record: {} as any,
    title: '',
    status: '',
    statusCls: 'tag',
    monthText: '',
    submitTime: '',
    reviewTime: '',
    sections: [] as PhotoSection[],
    history: [] as HistoryRow[],
    canReview: false,
    canReapprove: false,
    canResubmit: false,
    showReject: false,
    rejectReason: '',
    submitting: false,
  },

  onLoad(options: any) {
    const session = requireSession()
    if (!session) return
    const id = String((options && options.id) || '')
    const kind = String((options && options.kind) || 'daily') === 'onboard' ? 'onboard' : 'daily'
    if (!id) {
      this.setData({ loading: false, error: '缺少培训记录 ID，无法查看详情' })
      return
    }
    this.setData({ recordId: id, kind })
    this.load()
  },

  onShow() {
    if (this.data.loaded) this.load()
  },

  async load() {
    this.setData({ loading: !this.data.loaded, error: '' })
    const res = await apiPost<any>('/api/mobile/training/detail', {
      kind: this.data.kind,
      recordId: this.data.recordId,
    })
    if (!res.ok) {
      this.setData({ loading: false, error: res.message || '记录加载失败' })
      return
    }
    const body = res.body || {}
    const rec = body.record || {}
    const kind = String(rec.kind || this.data.kind)
    const sections = this.buildSections(kind, rec)
    const history: HistoryRow[] = (Array.isArray(body.history) ? body.history : []).map((h: any) => ({
      version: Number(h.version || 1),
      status: String(h.reviewStatus || '待审核'),
      cls: statusClass(String(h.reviewStatus || '待审核')),
      time: shortTime(String(h.reviewTime || h.submitTime || '')),
      reviewer: String(h.reviewer || ''),
      reason: String(h.rejectReason || ''),
      current: String(h.recordId || '') === this.data.recordId,
    }))
    this.setData({
      loading: false,
      loaded: true,
      record: rec,
      title: recordTitle({
        kind,
        category: String(rec.category || ''),
        month: String(rec.month || ''),
        note: String(rec.note || ''),
        trainDate: String(rec.trainDate || ''),
        empName: String(rec.empName || ''),
      }),
      status: String(rec.reviewStatus || ''),
      statusCls: statusClass(String(rec.reviewStatus || '')),
      monthText: monthLabel(String(rec.month || '')),
      submitTime: shortTime(String(rec.submitTime || '')),
      reviewTime: shortTime(String(rec.reviewTime || '')),
      sections,
      history,
      canReview: !!body.canReview,
      canReapprove: !!body.canReapprove,
      canResubmit: !!body.canResubmit,
      showReject: false,
      rejectReason: '',
    })
    this.loadPhotos(sections)
  },

  buildSections(kind: string, rec: any): PhotoSection[] {
    const out: PhotoSection[] = []
    if (kind === 'onboard') {
      ONBOARD_SLOTS.forEach((s) => {
        const tokens: string[] = Array.isArray(rec[s.key + 'Tokens']) ? rec[s.key + 'Tokens'] : []
        if (tokens.length) out.push({ label: s.label, tokens, paths: [], loading: true })
      })
      return out
    }
    const category = String(rec.category || '')
    let signLabel = '签到表照片'
    let sceneLabel = '现场培训照片'
    if (category === '周例会') {
      signLabel = '周例会签到表'
      sceneLabel = '现场会议照片'
    } else if (category === '三检表') {
      signLabel = '三检表照片'
      sceneLabel = '现场检查照片'
    }
    const sign: string[] = Array.isArray(rec.signTokens) ? rec.signTokens : []
    const scene: string[] = Array.isArray(rec.sceneTokens) ? rec.sceneTokens : []
    if (sign.length) out.push({ label: signLabel, tokens: sign, paths: [], loading: true })
    if (scene.length) out.push({ label: sceneLabel, tokens: scene, paths: [], loading: true })
    return out
  },

  async loadPhotos(sections: PhotoSection[]) {
    for (let i = 0; i < sections.length; i++) {
      const tokens = sections[i].tokens
      if (!tokens.length) continue
      const paths: string[] = []
      for (const token of tokens) {
        try {
          const path = await downloadPhoto(token)
          if (path) paths.push(path)
        } catch {
          // 单张失败不阻塞其余照片
        }
      }
      this.setData({
        ['sections[' + i + '].paths']: paths,
        ['sections[' + i + '].loading']: false,
      })
    }
  },

  preview(e: any) {
    const si = Number(e.currentTarget.dataset.si)
    const pi = Number(e.currentTarget.dataset.pi)
    const section = this.data.sections[si]
    if (!section || !section.paths.length) return
    wx.previewImage({ urls: section.paths, current: section.paths[pi] || section.paths[0] })
  },

  retry() {
    this.load()
  },

  async approve() {
    if (this.data.submitting) return
    const isReapprove = this.data.canReapprove && !this.data.canReview
    wx.showModal({
      title: isReapprove ? '改为通过' : '审核通过',
      content: isReapprove ? '确认将这条「未通过」记录改判为「已通过」？' : '确认通过这条培训记录？',
      success: async (r) => {
        if (!r.confirm) return
        await this.review('approve', '')
      },
    })
  },

  toggleReject() {
    this.setData({ showReject: !this.data.showReject })
  },

  onRejectReason(e: any) {
    this.setData({ rejectReason: String(e.detail.value || '').slice(0, 200) })
  },

  async submitReject() {
    const reason = this.data.rejectReason.trim()
    if (!reason) {
      toast('请填写不通过原因')
      return
    }
    await this.review('reject', reason)
  },

  async review(action: string, reason: string) {
    if (this.data.submitting) return
    this.setData({ submitting: true })
    wx.showLoading({ title: '正在提交', mask: true })
    const res = await apiPost<any>('/api/mobile/training/review', {
      kind: this.data.kind,
      recordId: this.data.recordId,
      action,
      reason,
    })
    wx.hideLoading()
    this.setData({ submitting: false })
    if (!res.ok) {
      toast(res.message || '审核失败，请稍后重试')
      return
    }
    wx.showToast({ title: action === 'approve' ? '已通过' : '已退回', icon: 'success' })
    this.setData({ showReject: false, rejectReason: '' })
    this.load()
  },

  resubmit() {
    const rec = this.data.record
    const id = encodeURIComponent(this.data.recordId)
    const month = encodeURIComponent(String(rec.month || ''))
    if (this.data.kind === 'onboard') {
      wx.navigateTo({ url: '/pages/training/onboard/onboard?id=' + id + '&month=' + month })
    } else if (String(rec.category || '') === '三检表') {
      wx.navigateTo({ url: '/pages/training/inspect/inspect?month=' + month })
    } else {
      wx.navigateTo({
        url:
          '/pages/training/form/form?id=' +
          id +
          '&month=' +
          month +
          '&category=' +
          encodeURIComponent(String(rec.category || '')),
      })
    }
  },
})
