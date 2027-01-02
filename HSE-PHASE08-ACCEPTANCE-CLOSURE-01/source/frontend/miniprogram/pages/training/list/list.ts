import { apiPost } from '../../../utils/api'
import { requireSession } from '../../../utils/session'
import {
  monthLabel,
  monthNow,
  monthOptions,
  recordTitle,
  shortTime,
  statusClass,
} from '../training-util'

interface ListItem {
  recordId: string
  kind: string
  category: string
  title: string
  status: string
  cls: string
  note: string
  submitTime: string
}

interface ListGroup {
  batch: string
  name: string
  dept: string
  town: string
  submitTime: string
  items: ListItem[]
}

const STATUS_TABS = ['全部', '待审核', '已通过', '未通过']
const CAT_TABS = [
  { key: '', label: '全部' },
  { key: 'daily', label: '日常' },
  { key: 'weekly', label: '周例会' },
  { key: 'inspect', label: '三检表' },
  { key: 'onboard', label: '入职' },
]

Page({
  data: {
    loading: true,
    error: '',
    month: monthNow(),
    monthText: monthLabel(monthNow()),
    monthValues: monthOptions(),
    monthRange: monthOptions().map((m) => monthLabel(m)),
    monthIndex: 0,
    unit: '',
    unitInput: '',
    audit: false,
    status: '',
    statusTabs: STATUS_TABS,
    cat: '',
    catTabs: CAT_TABS,
    groups: [] as ListGroup[],
    allGroups: [] as ListGroup[],
    total: 0,
  },

  onLoad(options: any) {
    const session = requireSession()
    if (!session) return
    const months = monthOptions()
    const fromQuery = String((options && options.month) || '')
    const month = /^\d{4}-\d{2}$/.test(fromQuery) ? fromQuery : months[0]
    if (months.indexOf(month) < 0) months.unshift(month)
    const unit = String((options && options.unit) || '')
    const status = String((options && options.status) || '')
    const fromCat = String((options && options.cat) || '')
    const title = String((options && options.title) || '培训记录')
    wx.setNavigationBarTitle({ title })
    this.setData({
      month,
      monthText: monthLabel(month),
      monthValues: months,
      monthRange: months.map((m) => monthLabel(m)),
      monthIndex: months.indexOf(month),
      unit,
      unitInput: unit,
      status: STATUS_TABS.indexOf(status) > 0 ? status : '',
      cat: CAT_TABS.some((t) => t.key === fromCat) ? fromCat : '',
      audit: !!unit,
    })
    this.load()
  },

  async load() {
    this.setData({ loading: true, error: '' })
    const payload: any = { kind: 'all', month: this.data.month }
    if (this.data.audit && this.data.unit) payload.town = this.data.unit
    if (this.data.status) payload.status = this.data.status
    const res = await apiPost<any>('/api/mobile/training/list', payload)
    if (!res.ok) {
      this.setData({ loading: false, error: res.message || '培训记录加载失败' })
      return
    }
    const body = res.body || {}
    const audit = String(body.mode || '') === 'audit'
    const allGroups: ListGroup[] = (Array.isArray(body.groups) ? body.groups : []).map((g: any) => ({
      batch: String(g.batch || ''),
      name: String(g.submitterName || '—'),
      dept: String(g.submitterDept || ''),
      town: String(g.town || ''),
      submitTime: shortTime(String(g.submitTime || '')),
      items: (Array.isArray(g.items) ? g.items : []).map((it: any) => {
        const kind = String(it.kind || 'daily')
        const category = String(it.category || '')
        return {
          recordId: String(it.recordId || ''),
          kind,
          category,
          title: recordTitle({
            kind,
            category,
            month: String(it.month || ''),
            note: String(it.note || ''),
            trainDate: String(it.trainDate || ''),
            empName: String(it.empName || ''),
          }),
          status: String(it.reviewStatus || '待审核'),
          cls: statusClass(String(it.reviewStatus || '待审核')),
          note: String(it.note || ''),
          submitTime: shortTime(String(it.submitTime || '')),
        }
      }),
    }))
    this.setData({ loading: false, audit: audit || this.data.audit, allGroups })
    this.applyCat()
  },

  applyCat() {
    const cat = this.data.cat
    let total = 0
    const groups: ListGroup[] = []
    this.data.allGroups.forEach((g) => {
      const items = g.items.filter((it) => {
        if (!cat) return true
        if (cat === 'daily') return it.kind === 'daily' && it.category !== '周例会' && it.category !== '三检表'
        if (cat === 'weekly') return it.kind === 'daily' && it.category === '周例会'
        if (cat === 'inspect') return it.kind === 'daily' && it.category === '三检表'
        if (cat === 'onboard') return it.kind === 'onboard'
        return true
      })
      if (!items.length) return
      total += items.length
      groups.push({
        batch: g.batch,
        name: g.name,
        dept: g.dept,
        town: g.town,
        submitTime: g.submitTime,
        items,
      })
    })
    this.setData({ groups, total })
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

  onUnitInput(e: any) {
    this.setData({ unitInput: String(e.detail.value || '') })
  },

  applyUnit() {
    const unit = this.data.unitInput.trim()
    this.setData({ unit })
    this.load()
  },

  clearUnit() {
    this.setData({ unit: '', unitInput: '' })
    this.load()
  },

  onStatus(e: any) {
    const status = String(e.currentTarget.dataset.status || '')
    const next = status === '全部' ? '' : status
    if (next === this.data.status) return
    this.setData({ status: next })
    this.load()
  },

  onCat(e: any) {
    const cat = String(e.currentTarget.dataset.cat || '')
    if (cat === this.data.cat) return
    this.setData({ cat })
    this.applyCat()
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
