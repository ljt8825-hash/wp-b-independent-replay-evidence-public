import { apiGet } from '../../utils/api'
import { requireSession } from '../../utils/session'

interface StatItem {
  id: string
  title: string
  sub: string
  time: string
  tag: string
  tagType: string
}

const TITLES: Record<string, string> = {
  month_post: '本月上报',
  month_dispatch: '本月派发',
  pending: '待整改',
  rectified: '本月已整改',
  closed: '已闭环',
}

function monthStr(d: Date): string {
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0')
}

function shortTime(v: string): string {
  return String(v || '').replace('T', ' ').slice(0, 16)
}

function isDone(status: string): boolean {
  return status === '已完成'
}

Page({
  data: {
    drill: 'month_post',
    title: '明细',
    subtitle: '',
    items: [] as StatItem[],
    loading: true,
    error: '',
    hasMore: false,
    more: false,
  },

  drill: 'month_post',
  offset: 0,
  limit: 20,

  onLoad(options: any) {
    if (!requireSession()) return
    const drill = String(options.drill || 'month_post')
    this.drill = drill
    this.setData({ drill, title: TITLES[drill] || '明细', subtitle: this.subtitleOf(drill) })
    wx.setNavigationBarTitle({ title: TITLES[drill] || '明细' })
    this.load(true)
  },

  subtitleOf(drill: string): string {
    if (drill === 'month_post') return '本自然月提交的巡查记录'
    if (drill === 'month_dispatch') return '本自然月我派发的任务'
    if (drill === 'pending') return '指派给我、尚未完成的整改'
    if (drill === 'rectified') return '本月我提交完成的整改'
    return '已整改完成的记录'
  },

  onPullDownRefresh() {
    this.load(true).then(() => wx.stopPullDownRefresh())
  },

  onReachBottom() {
    if (this.data.hasMore && !this.data.loading) this.load(false)
  },

  async load(reset: boolean) {
    if (reset) {
      this.offset = 0
      this.setData({ loading: true, error: '' })
    } else {
      this.setData({ more: true })
    }

    const drill = this.drill
    let rows: StatItem[] = []
    let hasMore = false

    if (drill === 'month_post') {
      const res = await apiGet<any>(
        '/api/mobile/patrol/records?offset=' + this.offset + '&limit=' + this.limit + '&month=' + monthStr(new Date()),
      )
      if (!res.ok) return this.fail(res.message)
      const list: any[] = (res.body && res.body.records) || []
      rows = list.map((r) => ({
        id: String(r.record_id || ''),
        title: r.is_violation === '是' ? String(r.violation_desc || '三违') : '普通巡查',
        sub: [r.grid, r.problem_type].filter(Boolean).join(' · '),
        time: shortTime(r.inspection_time || r.created_at),
        tag: r.is_violation === '是' ? '三违' : '巡查',
        tagType: r.is_violation === '是' ? 'danger' : 'normal',
      }))
      hasMore = !!res.body.has_more
    } else if (drill === 'month_dispatch' || drill === 'closed') {
      const res = await apiGet<any>('/api/mobile/dispatched')
      if (!res.ok) return this.fail(res.message)
      const list: any[] = drill === 'closed' ? res.body.done_records || [] : res.body.records || []
      const month = monthStr(new Date())
      rows = list
        .filter((t) => drill === 'closed' || String(t.assigned_at || '').slice(0, 7) === month)
        .map((t) => ({
          id: String(t.record_id || ''),
          title: t.is_violation === '是' ? String(t.violation_desc || '三违') : '普通巡查',
          sub: '派给 ' + String(t.assignee_name || '未指定') + (t.town ? ' · ' + t.town : ''),
          time: shortTime(isDone(String(t.todo_status)) ? t.done_at : t.assigned_at),
          tag: isDone(String(t.todo_status)) ? '已完成' : '待整改',
          tagType: isDone(String(t.todo_status)) ? 'done' : 'warn',
        }))
    } else {
      const res = await apiGet<any>('/api/mobile/inbox')
      if (!res.ok) return this.fail(res.message)
      const list: any[] = (res.body && res.body.todos) || []
      const month = monthStr(new Date())
      rows = list
        .filter((t) => {
          const done = isDone(String(t.todo_status))
          if (drill === 'pending') return !done
          if (drill === 'rectified') return done && String(t.done_at || '').slice(0, 7) === month
          return done
        })
        .map((t) => ({
          id: String(t.record_id || ''),
          title: t.is_violation === '是' ? String(t.violation_desc || '三违') : '普通巡查',
          sub: [t.violation_people, t.grid].filter(Boolean).join(' · '),
          time: shortTime(isDone(String(t.todo_status)) ? t.done_at : t.assigned_at),
          tag: isDone(String(t.todo_status)) ? '已完成' : '待整改',
          tagType: isDone(String(t.todo_status)) ? 'done' : 'warn',
        }))
    }

    if (rows.length === this.limit) hasMore = hasMore || drill === 'month_post'
    const merged = reset ? rows : this.data.items.concat(rows)
    this.offset = merged.length
    this.setData({
      items: merged,
      loading: false,
      more: false,
      hasMore,
      error: merged.length ? '' : '暂无记录',
    })
  },

  fail(message: string) {
    this.setData({ loading: false, more: false, error: message || '加载失败' })
  },

  onTapItem(e: any) {
    const id = String(e.currentTarget.dataset.id || '')
    if (!id) return
    wx.navigateTo({ url: '/pages/detail/detail?id=' + encodeURIComponent(id) })
  },
})
