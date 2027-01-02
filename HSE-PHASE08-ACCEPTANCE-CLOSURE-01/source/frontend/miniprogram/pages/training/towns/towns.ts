import { apiPost } from '../../../utils/api'
import { requireSession } from '../../../utils/session'
import { isAuditor, monthLabel, monthNow, monthOptions, shortTime } from '../training-util'

interface TownRow {
  town: string
  pending: number
  approved: number
  rejected: number
  total: number
  lastSubmit: string
}

Page({
  data: {
    loading: true,
    error: '',
    forbidden: false,
    month: monthNow(),
    monthText: monthLabel(monthNow()),
    monthValues: monthOptions(),
    monthRange: monthOptions().map((m) => monthLabel(m)),
    monthIndex: 0,
    towns: [] as TownRow[],
    totals: { pending: 0, approved: 0, rejected: 0 },
    totalPending: 0,
  },

  onLoad(options: any) {
    const session = requireSession()
    if (!session) return
    if (!isAuditor(session)) {
      this.setData({ loading: false, forbidden: true })
      return
    }
    const months = monthOptions()
    const fromQuery = String((options && options.month) || '')
    const month = /^\d{4}-\d{2}$/.test(fromQuery) ? fromQuery : months[0]
    if (months.indexOf(month) < 0) months.unshift(month)
    this.setData({
      month,
      monthText: monthLabel(month),
      monthValues: months,
      monthRange: months.map((m) => monthLabel(m)),
      monthIndex: months.indexOf(month),
    })
    this.load()
  },

  onShow() {
    if (!this.data.forbidden && !this.data.loading) this.load()
  },

  async load() {
    this.setData({ loading: true, error: '' })
    const res = await apiPost<any>('/api/mobile/training/summary', { month: this.data.month })
    if (!res.ok) {
      this.setData({ loading: false, error: res.message || '审核数据加载失败' })
      return
    }
    const body = res.body || {}
    const totals = body.totals || {}
    const towns: TownRow[] = (Array.isArray(body.towns) ? body.towns : []).map((t: TownRow) => ({
      town: String(t.town || ''),
      pending: Number(t.pending || 0),
      approved: Number(t.approved || 0),
      rejected: Number(t.rejected || 0),
      total: Number(t.total || 0),
      lastSubmit: shortTime(String(t.lastSubmit || '')),
    }))
    let totalPending = 0
    towns.forEach((t) => {
      totalPending += t.pending
    })
    this.setData({
      loading: false,
      towns,
      totals: {
        pending: Number(totals.pending || 0),
        approved: Number(totals.approved || 0),
        rejected: Number(totals.rejected || 0),
      },
      totalPending,
    })
  },

  retry() {
    this.load()
  },

  onMonthChange(e: any) {
    const index = Number((e.detail && e.detail.value) || 0)
    const month = this.data.monthValues[index]
    if (!month || month === this.data.month) return
    this.setData({ month, monthText: monthLabel(month), monthIndex: index })
    this.load()
  },

  openTown(e: any) {
    const town = String(e.currentTarget.dataset.town || '')
    wx.navigateTo({
      url:
        '/pages/training/list/list?month=' +
        encodeURIComponent(this.data.month) +
        '&unit=' +
        encodeURIComponent(town) +
        '&status=' +
        encodeURIComponent('待审核') +
        '&title=' +
        encodeURIComponent(town + ' · 待审核'),
    })
  },

  openAll() {
    wx.navigateTo({
      url:
        '/pages/training/list/list?month=' +
        encodeURIComponent(this.data.month) +
        '&status=' +
        encodeURIComponent('待审核') +
        '&title=' +
        encodeURIComponent('全部待审核'),
    })
  },
})
