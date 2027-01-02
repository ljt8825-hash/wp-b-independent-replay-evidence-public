import { apiGet } from '../../../utils/api'
import { requireSession } from '../../../utils/session'

interface TodoItem {
  recordId: string
  category: string
  level: string
  description: string
  location: string
  assignedAt: string
  deadline: string
  status: string
  overdue: boolean
  rejectCount: number
}

interface TodoRow {
  recordId: string
  category: string
  level: string
  isMajor: boolean
  desc: string
  meta: string
  status: string
  statusText: string
  statusType: string
}

Page({
  data: {
    tab: 'pending',
    all: [] as TodoItem[],
    rows: [] as TodoRow[],
    loading: true,
    error: '',
    emptyText: '',
    pendingCount: 0,
    reviewCount: 0,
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
    const tab = String(e.currentTarget.dataset.tab || 'pending')
    if (tab === this.data.tab) return
    this.setData({ tab })
    this.render()
  },

  async load() {
    this.setData({ loading: true, error: '' })
    const res = await apiGet<any>('/api/mobile/hazard/todos')
    if (!res.ok) {
      const msg = res.status === 403 ? res.message || '隐患整改功能仅对安环管理部人员开放' : res.message || '待办加载失败'
      this.setData({ loading: false, error: msg, rows: [], pendingCount: 0, reviewCount: 0 })
      return
    }
    const items: TodoItem[] = Array.isArray(res.body.items) ? res.body.items : []
    this.setData({
      loading: false,
      all: items,
      pendingCount: items.filter((x) => (x.status || '待整改') === '待整改').length,
      reviewCount: items.filter((x) => x.status === '待验收').length,
    })
    this.render()
  },

  render() {
    const tab = this.data.tab
    const items = this.data.all || []
    const filtered = items.filter((x) =>
      tab === 'pending' ? (x.status || '待整改') === '待整改' : x.status === '待验收',
    )
    const rows: TodoRow[] = filtered.map((x) => {
      const isReview = x.status === '待验收'
      return {
        recordId: String(x.recordId || ''),
        category: String(x.category || '未分类'),
        level: String(x.level || '一般隐患'),
        isMajor: x.level === '重大隐患',
        desc: String(x.description || ''),
        meta: [x.location, x.deadline ? '期限：' + x.deadline : '', x.rejectCount ? '打回 ' + x.rejectCount + ' 次' : '']
          .filter(Boolean)
          .join(' · '),
        status: String(x.status || '待整改'),
        statusText: isReview ? '待验收' : x.overdue ? '待整改 · 已逾期' : '待整改',
        statusType: isReview ? 'warn' : 'danger',
      }
    })
    this.setData({
      rows,
      emptyText: rows.length
        ? ''
        : tab === 'pending'
          ? '暂无名下待整改隐患'
          : '暂无已提交待验收的隐患',
    })
  },

  openItem(e: any) {
    const id = String(e.currentTarget.dataset.id || '')
    const status = String(e.currentTarget.dataset.status || '')
    if (!id) return
    if (status === '待整改') {
      wx.navigateTo({ url: '/pages/hazard/rectify/rectify?id=' + encodeURIComponent(id) })
      return
    }
    wx.navigateTo({ url: '/pages/hazard/detail/detail?id=' + encodeURIComponent(id) })
  },
})
