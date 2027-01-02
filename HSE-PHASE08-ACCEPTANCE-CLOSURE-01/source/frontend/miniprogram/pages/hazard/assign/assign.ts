import { apiGet, apiPost } from '../../../utils/api'
import { requireSession } from '../../../utils/session'

interface Candidate {
  code: string
  name: string
  meta: string
}

interface Brief {
  category: string
  level: string
  description: string
  location: string
}

let searchTimer: any = 0

function defaultDeadline(): string {
  const d = new Date(Date.now() + 7 * 86400000)
  const p = (n: number): string => (n < 10 ? '0' + n : String(n))
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
}

Page({
  data: {
    id: '',
    brief: null as Brief | null,
    briefFailed: false,
    q: '',
    cands: [] as Candidate[],
    selectedCode: '',
    selectedName: '',
    deadline: defaultDeadline(),
    note: '',
    loadingCands: true,
    candErr: '',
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
    this.loadCands('')
  },

  async loadBrief() {
    const res = await apiGet<any>('/api/mobile/hazard/detail?id=' + encodeURIComponent(this.data.id))
    if (!res.ok || !res.body || !res.body.item) {
      this.setData({ briefFailed: true })
      return
    }
    const x = res.body.item
    this.setData({
      briefFailed: false,
      brief: {
        category: String(x.category || ''),
        level: String(x.level || ''),
        description: String(x.description || ''),
        location: String(x.location || ''),
      },
    })
  },

  onSearchInput(e: any) {
    const q = String(e.detail.value || '')
    this.setData({ q })
    clearTimeout(searchTimer)
    searchTimer = setTimeout(() => this.loadCands(q), 300)
  },

  async loadCands(q: string) {
    this.setData({ loadingCands: true, candErr: '' })
    const path = '/api/mobile/hazard/assignable' + (q ? '?q=' + encodeURIComponent(q) : '')
    const res = await apiGet<any>(path)
    if (!res.ok) {
      this.setData({
        loadingCands: false,
        cands: [],
        candErr: res.status === 403 ? res.message || '仅安环管理部人员可指派整改' : res.message || '候选人加载失败',
      })
      return
    }
    const items: any[] = Array.isArray(res.body.items) ? res.body.items : []
    this.setData({
      loadingCands: false,
      cands: items.map((p) => ({
        code: String(p.code || ''),
        name: String(p.name || ''),
        meta: [p.dept, p.position].filter(Boolean).join(' · '),
      })),
      candErr: items.length ? '' : '没有匹配的账号，换个关键词试试',
    })
  },

  onSelect(e: any) {
    const code = String(e.currentTarget.dataset.code || '')
    const name = String(e.currentTarget.dataset.name || '')
    if (!code) return
    this.setData({ selectedCode: code, selectedName: name })
  },

  onDeadline(e: any) {
    this.setData({ deadline: String(e.detail.value || '') })
  },

  onNote(e: any) {
    this.setData({ note: e.detail.value })
  },

  async submit() {
    if (this.data.submitting) return
    if (!this.data.selectedCode) {
      wx.showToast({ title: '请先选择整改人', icon: 'none' })
      return
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(this.data.deadline)) {
      wx.showToast({ title: '请选择整改期限', icon: 'none' })
      return
    }
    this.setData({ submitting: true })
    wx.showLoading({ title: '指派中', mask: true })
    const res = await apiPost<any>('/api/mobile/hazard/assign', {
      record_id: this.data.id,
      assignee_id: this.data.selectedCode,
      deadline: this.data.deadline,
      note: String(this.data.note || '').trim(),
    })
    wx.hideLoading()
    this.setData({ submitting: false })
    if (!res.ok) {
      wx.showToast({ title: res.message || '指派失败，请稍后重试', icon: 'none', duration: 2600 })
      return
    }
    wx.showToast({ title: '已指派给 ' + this.data.selectedName, icon: 'none', duration: 1600 })
    setTimeout(() => {
      const pages = getCurrentPages()
      if (pages.length > 1) wx.navigateBack()
      else wx.redirectTo({ url: '/pages/hazard/detail/detail?id=' + encodeURIComponent(this.data.id) })
    }, 700)
  },
})
