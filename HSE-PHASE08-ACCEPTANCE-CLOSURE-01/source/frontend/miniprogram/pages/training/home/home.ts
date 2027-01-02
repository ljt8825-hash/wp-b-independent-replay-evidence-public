import { apiPost } from '../../../utils/api'
import { requireSession } from '../../../utils/session'
import {
  ADMIN_CAT,
  DAILY_L1,
  TOWNS_NO_TRANSFER,
  isAuditor,
  isManager,
  isSubmitter,
  monthLabel,
  monthNow,
  monthOptions,
  roleText,
  townOf,
} from '../training-util'

interface Totals {
  pending: number
  approved: number
  rejected: number
}

interface Stats {
  total: number
  pending: number
  approved: number
  rejected: number
}

interface CatStat {
  category: string
  count: number
  pending: number
  approved: number
  rejected: number
}

interface ProgressRow {
  label: string
  text: string
  cls: string
}

function num(v: any): number {
  const n = Number(v)
  return isFinite(n) ? n : 0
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
    mode: '',
    auditor: false,
    manager: false,
    roleText: '',
    town: '',
    isTest: false,
    totals: { pending: 0, approved: 0, rejected: 0 } as Totals,
    stats: { total: 0, pending: 0, approved: 0, rejected: 0 } as Stats,
    progress: [] as ProgressRow[],
    reminderMissing: [] as string[],
    onboardUntrained: null as number | null,
    todoCount: 0,
  },

  onLoad() {
    const session = requireSession()
    if (!session) return
    const months = monthOptions()
    const month = months[0] || monthNow()
    const auditor = isAuditor(session)
    const submitter = isSubmitter(session)
    this.setData({
      month,
      monthText: monthLabel(month),
      monthValues: months,
      monthRange: months.map((m) => monthLabel(m)),
      monthIndex: 0,
      auditor,
      manager: isManager(session),
      roleText: roleText(session),
      town: townOf(session.employee.department),
      isTest: String(session.employee.env || '') === 'test',
      forbidden: !auditor && !submitter,
      loading: auditor || submitter,
    })
    if (auditor || submitter) this.load()
  },

  onShow() {
    if (this.data.forbidden) return
    if (!this.data.mode) return
    this.load()
  },

  async load() {
    this.setData({ loading: true, error: '' })
    const [summary, todos] = await Promise.all([
      apiPost<any>('/api/mobile/training/summary', { month: this.data.month }),
      apiPost<any>('/api/mobile/training/todos', {}),
    ])
    const todoCount = todos.ok ? num(todos.body && todos.body.total) : 0
    if (!summary.ok) {
      this.setData({ loading: false, error: summary.message || '培训数据暂不可用', todoCount })
      return
    }
    const body = summary.body || {}
    const mode = String(body.mode || '')
    const auditor = mode === 'audit'
    const next: any = { loading: false, mode, auditor, todoCount }
    if (auditor) {
      const t = body.totals || {}
      next.totals = { pending: num(t.pending), approved: num(t.approved), rejected: num(t.rejected) }
    } else {
      const st = body.stats || {}
      next.stats = {
        total: num(st.total),
        pending: num(st.pending),
        approved: num(st.approved),
        rejected: num(st.rejected),
      }
      next.progress = this.buildProgress(body)
      next.reminderMissing = Array.isArray(body.reminderMissing)
        ? body.reminderMissing.map((x: any) => String(x))
        : []
      next.onboardUntrained = body.onboardUntrained == null ? null : num(body.onboardUntrained)
    }
    this.setData(next)
  },

  buildProgress(body: any): ProgressRow[] {
    const done: any = {}
    ;(Array.isArray(body.categories) ? body.categories : []).forEach((c: CatStat) => {
      done[String(c.category)] = c
    })
    const rows: ProgressRow[] = []
    const push = (cat: string) => {
      const x = done[cat] || (cat === ADMIN_CAT ? done['保洁员培训'] : null)
      if (!x) rows.push({ label: cat, text: '未提交', cls: 'tag' })
      else if (num(x.pending) > 0) rows.push({ label: cat, text: '待审核', cls: 'tag-warn' })
      else if (num(x.rejected) > 0) rows.push({ label: cat, text: '未通过', cls: 'tag-danger' })
      else rows.push({ label: cat, text: '已通过', cls: 'tag-ok' })
    }
    if (this.data.manager) {
      DAILY_L1.filter((c) => c !== '转运站培训' || TOWNS_NO_TRANSFER.indexOf(this.data.town) < 0).forEach(push)
    } else {
      push(ADMIN_CAT)
    }
    return rows
  },

  retry() {
    this.load()
  },

  shiftMonth(delta: number) {
    const index = this.data.monthIndex + delta
    if (index < 0) {
      wx.showToast({ title: '不能查看未来月份', icon: 'none' })
      return
    }
    if (index >= this.data.monthValues.length) return
    const month = this.data.monthValues[index]
    this.setData({ month, monthText: monthLabel(month), monthIndex: index })
    this.load()
  },

  prevMonth() {
    this.shiftMonth(1)
  },

  nextMonth() {
    this.shiftMonth(-1)
  },

  onMonthChange(e: any) {
    const index = num(e.detail && e.detail.value)
    const month = this.data.monthValues[index]
    if (!month || month === this.data.month) return
    this.setData({ month, monthText: monthLabel(month), monthIndex: index })
    this.load()
  },

  go(e: any) {
    const act = String(e.currentTarget.dataset.act || '')
    const month = encodeURIComponent(this.data.month)
    if (act === 'form') {
      wx.navigateTo({ url: '/pages/training/form/form?month=' + month })
    } else if (act === 'onboard') {
      wx.navigateTo({ url: '/pages/training/onboard/onboard?month=' + month })
    } else if (act === 'todos') {
      wx.navigateTo({ url: '/pages/training/todos/todos' })
    } else if (act === 'towns') {
      wx.navigateTo({ url: '/pages/training/towns/towns?month=' + month })
    } else if (act === 'admins') {
      wx.navigateTo({ url: '/pages/training/admins/admins?month=' + month })
    } else if (act === 'inspect') {
      if (this.data.auditor) {
        wx.navigateTo({
          url:
            '/pages/training/list/list?month=' +
            month +
            '&cat=' +
            encodeURIComponent('inspect') +
            '&title=' +
            encodeURIComponent('三检表记录'),
        })
      } else {
        wx.navigateTo({ url: '/pages/training/inspect/inspect?month=' + month })
      }
    } else if (act === 'list') {
      const title = this.data.auditor ? '培训记录' : '我的记录'
      wx.navigateTo({
        url: '/pages/training/list/list?month=' + month + '&title=' + encodeURIComponent(title),
      })
    }
  },

  goStat(e: any) {
    const status = String(e.currentTarget.dataset.status || '')
    const title = this.data.auditor ? '培训记录' : '我的记录'
    wx.navigateTo({
      url:
        '/pages/training/list/list?month=' +
        encodeURIComponent(this.data.month) +
        '&status=' +
        encodeURIComponent(status) +
        '&title=' +
        encodeURIComponent(title),
    })
  },
})
