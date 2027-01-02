import { apiPost } from '../../../utils/api'
import { requireSession } from '../../../utils/session'
import {
  isAuditor,
  monthLabel,
  monthNow,
  monthOptions,
  recordTitle,
  shortTime,
  statusClass,
} from '../training-util'

interface AdminItem {
  recordId: string
  kind: string
  title: string
  status: string
  cls: string
  submitTime: string
  note: string
}

interface AdminGroup {
  key: string
  name: string
  dept: string
  pending: number
  lastSubmit: string
  items: AdminItem[]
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
    groups: [] as AdminGroup[],
    total: 0,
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
    const res = await apiPost<any>('/api/mobile/training/list', {
      kind: 'all',
      month: this.data.month,
      status: '待审核',
    })
    if (!res.ok) {
      this.setData({ loading: false, error: res.message || '待审核记录加载失败' })
      return
    }
    const body = res.body || {}
    const map: any = {}
    const groups: AdminGroup[] = []
    ;(Array.isArray(body.groups) ? body.groups : []).forEach((g: any) => {
      ;(Array.isArray(g.items) ? g.items : []).forEach((it: any) => {
        const kind = String(it.kind || 'daily')
        const name = String(g.submitterName || '—')
        const dept = String(g.submitterDept || '')
        const key = String(g.submitterName || '') + '|' + dept
        if (!map[key]) {
          map[key] = { key, name, dept, pending: 0, lastSubmit: '', items: [] }
          groups.push(map[key])
        }
        const grp = map[key]
        grp.pending += 1
        const time = shortTime(String(g.submitTime || ''))
        if (time > grp.lastSubmit) grp.lastSubmit = time
        grp.items.push({
          recordId: String(it.recordId || ''),
          kind,
          title: recordTitle({
            kind,
            category: String(it.category || ''),
            month: String(it.month || ''),
            note: String(it.note || ''),
            trainDate: String(it.trainDate || ''),
            empName: String(it.empName || ''),
          }),
          status: String(it.reviewStatus || '待审核'),
          cls: statusClass(String(it.reviewStatus || '待审核')),
          submitTime: shortTime(String(it.submitTime || '')),
          note: String(it.note || ''),
        })
      })
    })
    groups.sort((a, b) => b.pending - a.pending || a.name.localeCompare(b.name, 'zh'))
    this.setData({ loading: false, groups, total: Number(body.total || 0) })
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

  openItem(e: any) {
    const id = String(e.currentTarget.dataset.id || '')
    const kind = String(e.currentTarget.dataset.kind || 'daily')
    if (!id) return
    wx.navigateTo({
      url: '/pages/training/detail/detail?id=' + encodeURIComponent(id) + '&kind=' + encodeURIComponent(kind),
    })
  },
})
