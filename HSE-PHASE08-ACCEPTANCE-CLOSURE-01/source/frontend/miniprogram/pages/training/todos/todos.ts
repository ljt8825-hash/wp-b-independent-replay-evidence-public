import { apiPost } from '../../../utils/api'
import { requireSession } from '../../../utils/session'
import { isAuditor, recordTitle, shortTime } from '../training-util'

interface TodoRow {
  recordId: string
  kind: string
  category: string
  month: string
  title: string
  rejectReason: string
  reviewTime: string
  reviewer: string
}

function toast(title: string) {
  wx.showToast({ title, icon: 'none', duration: 2400 })
}

Page({
  data: {
    loading: true,
    error: '',
    auditor: false,
    daily: [] as TodoRow[],
    onboard: [] as TodoRow[],
    total: 0,
  },

  onLoad() {
    const session = requireSession()
    if (!session) return
    this.setData({ auditor: isAuditor(session) })
    this.load()
  },

  onShow() {
    if (!this.data.loading) this.load()
  },

  async load() {
    this.setData({ loading: true, error: '' })
    const res = await apiPost<any>('/api/mobile/training/todos', {})
    if (!res.ok) {
      this.setData({ loading: false, error: res.message || '退回待办加载失败' })
      return
    }
    const body = res.body || {}
    const mapRow = (it: any, kind: string): TodoRow => ({
      recordId: String(it.recordId || ''),
      kind,
      category: String(it.category || ''),
      month: String(it.month || ''),
      title:
        kind === 'onboard'
          ? '新员工入职培训-' + String(it.empName || '—')
          : recordTitle({
              kind,
              category: String(it.category || ''),
              month: String(it.month || ''),
              note: String(it.note || ''),
              trainDate: String(it.trainDate || ''),
              empName: String(it.empName || ''),
            }),
      rejectReason: String(it.rejectReason || ''),
      reviewTime: shortTime(String(it.reviewTime || it.submitTime || '')),
      reviewer: String(it.reviewer || ''),
    })
    const daily: TodoRow[] = (Array.isArray(body.daily) ? body.daily : []).map((it: any) => mapRow(it, 'daily'))
    const onboard: TodoRow[] = (Array.isArray(body.onboard) ? body.onboard : []).map((it: any) => mapRow(it, 'onboard'))
    this.setData({ loading: false, daily, onboard, total: Number(body.total || daily.length + onboard.length) })
  },

  retry() {
    this.load()
  },

  openDetail(e: any) {
    const id = String(e.currentTarget.dataset.id || '')
    const kind = String(e.currentTarget.dataset.kind || 'daily')
    if (!id) return
    wx.navigateTo({
      url: '/pages/training/detail/detail?id=' + encodeURIComponent(id) + '&kind=' + encodeURIComponent(kind),
    })
  },

  resubmitItem(e: any) {
    const id = String(e.currentTarget.dataset.id || '')
    const kind = String(e.currentTarget.dataset.kind || 'daily')
    const category = String(e.currentTarget.dataset.category || '')
    const month = encodeURIComponent(String(e.currentTarget.dataset.month || ''))
    if (!id) {
      toast('缺少原记录 ID，请从记录详情进入')
      return
    }
    if (kind === 'onboard') {
      wx.navigateTo({ url: '/pages/training/onboard/onboard?id=' + encodeURIComponent(id) + '&month=' + month })
    } else if (category === '三检表') {
      wx.navigateTo({ url: '/pages/training/inspect/inspect?month=' + month })
    } else {
      wx.navigateTo({
        url:
          '/pages/training/form/form?id=' +
          encodeURIComponent(id) +
          '&month=' +
          month +
          '&category=' +
          encodeURIComponent(category),
      })
    }
  },
})
