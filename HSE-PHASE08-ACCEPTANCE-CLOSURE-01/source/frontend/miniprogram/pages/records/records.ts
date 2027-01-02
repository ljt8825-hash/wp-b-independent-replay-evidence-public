import { request } from '../../utils/request'
import { requireSession, getSession } from '../../utils/session'
import { currentMonth } from '../../utils/format'
import { listPending, PendingItem } from '../../utils/pendingRectify'

interface ListItem {
  id: string
  title: string
  sub: string
  time: string
  tag: string
  tagType: string
  kind: 'record' | 'assign' | 'local'
}

interface TabDef {
  key: string
  label: string
}

const PAGE_SIZE = 20

function shortTime(v: string): string {
  return String(v || '').replace('T', ' ').slice(0, 16)
}

Page({
  data: {
    tabs: [] as TabDef[],
    tab: 'my',
    items: [] as ListItem[],
    monthMode: 'current',
    month: currentMonth(),
    hasMore: false,
    loading: false,
    error: '',
    emptyText: '',
  },

  onShow() {
    const session = requireSession()
    if (!session) return
    const role = String(session.employee.role || '')
    const isManager = role === '公司管理' || role === '经理'
    const tabs: TabDef[] = [{ key: 'my', label: '我的检查' }]
    if (isManager) tabs.push({ key: 'dispatch', label: '派发' })
    tabs.push({ key: 'rectify', label: '我的整改' })
    tabs.push({ key: 'review', label: '我的复查' })
    if (isManager) tabs.push({ key: 'sub', label: '下属检查' })

    const saved = String(wx.getStorageSync('hse_mp_records_tab') || '')
    wx.removeStorageSync('hse_mp_records_tab')
    const tab = tabs.some((t) => t.key === saved) ? saved : this.data.tab
    const valid = tabs.some((t) => t.key === tab) ? tab : 'my'
    this.setData({ tabs, tab: valid })
    this.load(true)
  },

  onPullDownRefresh() {
    this.load(true).then(() => wx.stopPullDownRefresh())
  },

  onReachBottom() {
    if (this.data.hasMore && !this.data.loading) this.load(false)
  },

  onSwitchTab(e: any) {
    const key = String(e.currentTarget.dataset.key || '')
    if (!key || key === this.data.tab) return
    this.setData({ tab: key, items: [], hasMore: false })
    this.load(true)
  },

  onFilterCurrent() {
    if (this.data.monthMode === 'current') return
    this.setData({ monthMode: 'current', month: currentMonth() })
    this.load(true)
  },

  onFilterAll() {
    if (this.data.monthMode === 'all') return
    this.setData({ monthMode: 'all', month: '' })
    this.load(true)
  },

  onRetry() {
    if (this.data.loading) return
    this.load(true)
  },

  async load(reset: boolean) {
    if (this.data.loading) return
    this.setData({ loading: true, error: reset ? '' : this.data.error, emptyText: reset ? '' : this.data.emptyText })
    const tab = this.data.tab
    if (tab === 'my' || tab === 'sub') {
      await this.loadRecords(reset, tab === 'my')
    } else if (tab === 'dispatch') {
      await this.loadDispatched()
    } else {
      await this.loadInbox(tab)
    }
    this.setData({ loading: false })
  },

  async loadRecords(reset: boolean, mine: boolean) {
    const offset = reset ? 0 : this.data.items.length
    const params: string[] = ['offset=' + offset, 'limit=' + PAGE_SIZE]
    if (mine) params.push('mine=1')
    if (this.data.month) params.push('month=' + this.data.month)

    try {
      const res = await request<any>('/api/mobile/patrol/records?' + params.join('&'))
      const body = res.data || {}
      if (res.status !== 200 || !body.success) {
        this.setData({ error: body.message || '巡查记录加载失败' })
        return
      }
      const page: any[] = Array.isArray(body.records) ? body.records : []
      const rows: ListItem[] = page.map((r) => ({
        id: String(r.record_id || ''),
        title: r.is_violation === '是' ? String(r.violation_desc || '三违') : '普通巡查',
        sub: [r.checker_name, r.grid, r.problem_type].filter(Boolean).join(' · '),
        time: shortTime(r.inspection_time || r.created_at),
        tag: r.is_violation === '是' ? '三违' : '巡查',
        tagType: r.is_violation === '是' ? 'danger' : 'normal',
        kind: 'record',
      }))
      this.setData({
        items: reset ? rows : this.data.items.concat(rows),
        hasMore: !!body.has_more,
        error: '',
        emptyText: reset && !rows.length ? (this.data.month ? '本月暂无记录' : '暂无记录') : '',
      })
    } catch (e) {
      this.setData({ error: '网络异常，请检查网络后重试' })
    }
  },

  async loadDispatched() {
    try {
      const res = await request<any>('/api/mobile/dispatched')
      const body = res.data || {}
      if (res.status !== 200 || !body.success) {
        this.setData({ error: body.message || '派发记录加载失败' })
        return
      }
      const rows: ListItem[] = ((body.records || []) as any[]).map((t) => ({
        id: String(t.record_id || ''),
        title: t.is_violation === '是' ? String(t.violation_desc || '三违') : '普通巡查',
        sub: '派给 ' + String(t.assignee_name || '—') + (t.town ? ' · ' + t.town : ''),
        time: shortTime(t.assigned_at),
        tag: t.todo_status === '已完成' ? '已完成' : '待整改',
        tagType: t.todo_status === '已完成' ? 'done' : 'warn',
        kind: 'assign',
      }))
      this.setData({ items: rows, hasMore: false, error: '', emptyText: rows.length ? '' : '暂无派发记录' })
    } catch (e) {
      this.setData({ error: '网络异常，请检查网络后重试' })
    }
  },

  async loadInbox(tab: string) {
    try {
      const res = await request<any>('/api/mobile/inbox')
      const body = res.data || {}
      if (res.status !== 200 || !body.success) {
        this.setData({ error: body.message || '整改任务加载失败' })
        return
      }
      const todos: any[] = body.todos || []
      const rows: ListItem[] = todos
        .filter((t) => (tab === 'review' ? t.todo_status === '已完成' : t.todo_status !== '已完成'))
        .map((t) => ({
          id: String(t.record_id || ''),
          title: t.is_violation === '是' ? String(t.violation_desc || '三违') : '普通巡查',
          sub: [t.violation_people, t.grid, t.assigner_name ? '来自 ' + t.assigner_name : ''].filter(Boolean).join(' · '),
          time: shortTime(t.assigned_at),
          tag: t.todo_status === '已完成' ? '已完成' : '待整改',
          tagType: t.todo_status === '已完成' ? 'done' : 'warn',
          kind: 'assign',
        }))

      if (tab === 'rectify') {
        const local: ListItem[] = listPending().map((p: PendingItem) => ({
          id: p.recordId,
          title: p.violation || '三违',
          sub: [p.personName, p.grid, '本机待整改'].filter(Boolean).join(' · '),
          time: shortTime(p.time),
          tag: '待整改',
          tagType: 'warn',
          kind: 'local',
        }))
        this.setData({ items: local.concat(rows), hasMore: false, error: '', emptyText: local.length + rows.length ? '' : '暂无待整改任务' })
        return
      }
      this.setData({
        items: rows,
        hasMore: false,
        error: '',
        emptyText: rows.length ? '' : tab === 'review' ? '整改提交即闭环，暂无待复查记录' : '暂无记录',
      })
    } catch (e) {
      this.setData({ error: '网络异常，请检查网络后重试' })
    }
  },

  openItem(e: any) {
    const id = String(e.currentTarget.dataset.id || '')
    const kind = String(e.currentTarget.dataset.kind || '')
    if (!id) return
    const session = getSession()
    if (kind === 'local' || (kind === 'assign' && this.data.tab === 'rectify')) {
      const role = String((session && session.employee.role) || '')
      const src = kind === 'local' ? 'self' : 'todo'
      wx.navigateTo({
        url:
          '/pages/rectify/rectify?rid=' +
          encodeURIComponent(id) +
          '&src=' +
          src +
          '&from=' +
          encodeURIComponent(String(e.currentTarget.dataset.title || '')) +
          '&role=' +
          encodeURIComponent(role),
      })
      return
    }
    wx.navigateTo({ url: '/pages/detail/detail?id=' + encodeURIComponent(id) })
  },
})
