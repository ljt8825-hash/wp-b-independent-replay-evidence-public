import { apiGet } from '../../../utils/api'
import { requireSession } from '../../../utils/session'

interface HazardItem {
  recordId: string
  category: string
  level: string
  description: string
  location: string
  findTime: string
  rectifySubmittedAt: string
  reviewResult: string
  status: string
  overdue: boolean
  rejectCount: number
}

interface ReviewRow {
  recordId: string
  category: string
  level: string
  isMajor: boolean
  desc: string
  meta: string
  time: string
  statusText: string
  statusType: string
  reviewResult: string
}

Page({
  data: {
    tab: 'review',
    all: [] as HazardItem[],
    rows: [] as ReviewRow[],
    loading: true,
    error: '',
    emptyText: '',
    reviewCount: 0,
    closedCount: 0,
  },

  onLoad() {
    requireSession()
  },

  onShow() {
    if (!requireSession()) return
    this.load()
  },

  onPullDownRefresh() {
    this.load().then(() => wx.stopPullDownRefresh())
  },

  onSwitchTab(e: any) {
    const tab = String(e.currentTarget.dataset.tab || 'review')
    if (tab === this.data.tab) return
    this.setData({ tab })
    this.render()
  },

  async load() {
    this.setData({ loading: true, error: '' })
    const res = await apiGet<any>('/api/mobile/hazard/list?scope=all')
    if (!res.ok) {
      const msg = res.status === 403 ? res.message || '隐患验收仅对安环管理部人员开放' : res.message || '隐患列表加载失败'
      this.setData({ loading: false, error: msg, rows: [], reviewCount: 0, closedCount: 0 })
      return
    }
    const items: HazardItem[] = Array.isArray(res.body.items) ? res.body.items : []
    this.setData({
      loading: false,
      all: items,
      reviewCount: items.filter((x) => x.status === '待验收').length,
      closedCount: items.filter((x) => x.status === '已闭环').length,
    })
    this.render()
  },

  render() {
    const tab = this.data.tab
    const want = tab === 'review' ? '待验收' : '已闭环'
    const filtered = (this.data.all || [])
      .filter((x) => (x.status || '') === want)
      .sort((a, b) => String(b.rectifySubmittedAt || b.findTime || '').localeCompare(String(a.rectifySubmittedAt || a.findTime || '')))
    const rows: ReviewRow[] = filtered.map((x) => ({
      recordId: String(x.recordId || ''),
      category: String(x.category || '未分类'),
      level: String(x.level || '一般隐患'),
      isMajor: x.level === '重大隐患',
      desc: String(x.description || ''),
      meta: [x.location, x.rejectCount ? '打回 ' + x.rejectCount + ' 次' : ''].filter(Boolean).join(' · '),
      time: String(x.rectifySubmittedAt || x.findTime || ''),
      statusText: want,
      statusType: want === '待验收' ? 'warn' : 'ok',
      reviewResult: String(x.reviewResult || ''),
    }))
    this.setData({
      rows,
      emptyText: rows.length ? '' : want === '待验收' ? '暂无待验收隐患' : '暂无已闭环隐患',
    })
  },

  openDetail(e: any) {
    const id = String(e.currentTarget.dataset.id || '')
    if (!id) return
    wx.navigateTo({ url: '/pages/hazard/detail/detail?id=' + encodeURIComponent(id) })
  },
})
