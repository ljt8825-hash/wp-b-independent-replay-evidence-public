import { apiGet } from '../../../utils/api'
import { requireSession } from '../../../utils/session'

interface HazardItem {
  recordId: string
  category: string
  level: string
  description: string
  location: string
  findTime: string
  status: string
  overdue: boolean
  rectifierName: string
  deadline: string
}

interface HazardRow {
  recordId: string
  category: string
  level: string
  isMajor: boolean
  desc: string
  meta: string
  time: string
  statusText: string
  statusType: string
}

function statusMeta(status: string, overdue: boolean): { text: string; type: string } {
  const st = status || '待整改'
  if (st === '已闭环') return { text: '已闭环', type: 'ok' }
  if (st === '待验收') return { text: '待验收', type: 'warn' }
  return { text: overdue ? '待整改 · 已逾期' : '待整改', type: 'danger' }
}

Page({
  data: {
    scope: 'mine',
    canAll: false,
    rows: [] as HazardRow[],
    loading: true,
    error: '',
    emptyText: '',
  },

  onLoad() {
    const session = requireSession()
    if (!session) return
    this.setData({ canAll: String(session.employee.department || '').trim() === '安环管理部' })
  },

  onShow() {
    if (!requireSession()) return
    this.load()
  },

  onPullDownRefresh() {
    this.load().then(() => wx.stopPullDownRefresh())
  },

  onSwitchScope(e: any) {
    const scope = String(e.currentTarget.dataset.scope || 'mine')
    if (scope === this.data.scope) return
    if (scope === 'all' && !this.data.canAll) return
    this.setData({ scope })
    this.load()
  },

  async load() {
    this.setData({ loading: true, error: '', emptyText: '' })
    const scope = this.data.scope
    const path = '/api/mobile/hazard/list' + (scope === 'all' ? '?scope=all' : '')
    const res = await apiGet<any>(path)
    if (!res.ok) {
      const msg = res.status === 403 ? res.message || '隐患排查功能仅对安环管理部人员开放' : res.message || '隐患列表加载失败'
      this.setData({ loading: false, rows: [], error: msg })
      return
    }
    const items: HazardItem[] = Array.isArray(res.body.items) ? res.body.items : []
    const rows: HazardRow[] = items.map((x) => {
      const meta = statusMeta(x.status, x.overdue)
      return {
        recordId: String(x.recordId || ''),
        category: String(x.category || '未分类'),
        level: String(x.level || '一般隐患'),
        isMajor: x.level === '重大隐患',
        desc: String(x.description || ''),
        meta: [x.location, x.rectifierName ? '整改人：' + x.rectifierName : '未指派', x.deadline ? '期限：' + x.deadline : '']
          .filter(Boolean)
          .join(' · '),
        time: String(x.findTime || ''),
        statusText: meta.text,
        statusType: meta.type,
      }
    })
    this.setData({
      loading: false,
      rows,
      emptyText: rows.length
        ? ''
        : scope === 'all'
          ? '台账里还没有隐患记录'
          : '还没有登记的隐患',
    })
  },

  openDetail(e: any) {
    const id = String(e.currentTarget.dataset.id || '')
    if (!id) return
    wx.navigateTo({ url: '/pages/hazard/detail/detail?id=' + encodeURIComponent(id) })
  },

  goForm() {
    wx.navigateTo({ url: '/pages/hazard/form/form' })
  },

  goReview() {
    wx.navigateTo({ url: '/pages/hazard/review/review' })
  },

  goTodos() {
    wx.navigateTo({ url: '/pages/hazard/todos/todos' })
  },
})
