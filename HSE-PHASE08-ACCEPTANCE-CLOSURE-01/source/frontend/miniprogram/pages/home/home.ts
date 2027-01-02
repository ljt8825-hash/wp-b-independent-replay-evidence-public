import { apiGet } from '../../utils/api'
import { requireSession, maskPhone, Employee } from '../../utils/session'

interface HomeTodo {
  text: string
  tab: string
  arrow: boolean
}

Page({
  data: {
    employee: null as Employee | null,
    roleText: '',
    avatarText: '',
    phoneText: '',
    gpsText: '正在定位…',
    gpsState: 'loading',
    lat: 0,
    lng: 0,
    stats: {
      month: 0,
      monthLabel: '本月上报',
      monthDrill: 'month_post',
      pending: 0,
      rectified: 0,
      closed: 0,
    },
    showRectified: false,
    todoCount: 0,
    todos: [] as HomeTodo[],
    isHazard: false,
    trainingEnabled: false,
    trainingTitle: '安全培训上报',
    isTest: false,
    loaded: false,
    error: '',
  },

  onShow() {
    const session = requireSession()
    if (!session) return
    const emp = session.employee
    const role = String(emp.role || '').trim()
    const dept = String(emp.department || '').trim()
    const isDispatchRole = role === '公司管理' || role === '经理'

    this.setData({
      employee: emp,
      roleText: role || emp.position || '',
      avatarText: (emp.name || '?').slice(-2),
      phoneText: maskPhone(String((emp as any).phone || '')),
      stats: {
        month: 0,
        monthLabel: isDispatchRole ? '本月派发' : '本月上报',
        monthDrill: isDispatchRole ? 'month_dispatch' : 'month_post',
        pending: 0,
        rectified: 0,
        closed: 0,
      },
      showRectified: role === '经理' || role === '管理员',
      isHazard: dept === '安环管理部',
      trainingEnabled: this.trainingAllowed(role, dept),
      trainingTitle: this.trainingTitle(role, dept),
      isTest: String(emp.env || '') === 'test' || String((emp as any).test_account || '') === '1',
    })

    this.refresh()
  },

  trainingAllowed(role: string, dept: string): boolean {
    const auditor = dept === '安环管理部' && (role === '管理员' || role === '公司管理')
    if (auditor) return true
    if (['经理', '管理员'].indexOf(role) < 0) return false
    const unit = dept.replace(/(片区|[\d一二三四五六七八九十百]+班)$/u, '').trim()
    return /(镇|乡|街道|公园|作业中心)$/u.test(unit)
  },

  trainingTitle(role: string, dept: string): string {
    if (dept === '安环管理部' && (role === '管理员' || role === '公司管理')) return '安全培训·周例会管理'
    if (role === '经理') return '安全培训·周例会上报'
    return '安全培训上报'
  },

  async refresh() {
    const [sum, inbox] = await Promise.all([
      apiGet<any>('/api/mobile/summary'),
      apiGet<any>('/api/mobile/inbox'),
    ])

    if (!sum.ok && !inbox.ok) {
      this.setData({ loaded: true, error: sum.message || inbox.message || '加载失败' })
      return
    }

    const s = (sum.ok ? sum.body : {}) || {}
    const ib = (inbox.ok ? inbox.body : {}) || {}
    const role = String((this.data.employee && this.data.employee.role) || '')
    const isDispatchRole = role === '公司管理' || role === '经理'

    const todos: HomeTodo[] = []
    const rawTodos: any[] = ib.todos || []
    rawTodos
      .filter((t) => String(t.todo_status || '') !== '已完成')
      .slice(0, 3)
      .forEach((t) => {
        const who = String(t.violation_people || '未指定')
        const what = String(t.violation_desc || t.description || '整改任务')
        todos.push({ text: who + ' ' + what + '，待整改', tab: 'rectify', arrow: true })
      })
    if (!todos.length) todos.push({ text: '暂无待办，一切正常', tab: '', arrow: false })

    this.setData({
      loaded: true,
      error: '',
      stats: {
        month: Number(isDispatchRole ? s.month_dispatch : s.month_post) || 0,
        monthLabel: isDispatchRole ? '本月派发' : '本月上报',
        monthDrill: isDispatchRole ? 'month_dispatch' : 'month_post',
        pending: Number(s.pending) || Number(ib.pending_count) || 0,
        rectified: Number(s.rectified) || 0,
        closed: Number(isDispatchRole ? s.dispatch_done : ib.done_count) || 0,
      },
      todoCount: Number(s.pending) || Number(ib.pending_count) || 0,
      todos,
    })
  },

  onPullDownRefresh() {
    this.refresh().then(() => {
      wx.stopPullDownRefresh()
    })
  },

  onDrill(e: any) {
    const drill = String(e.currentTarget.dataset.drill || 'month_post')
    wx.navigateTo({ url: '/pages/stat/stat?drill=' + drill })
  },

  goCheck() {
    wx.switchTab({ url: '/pages/check/check' })
  },

  goHazard() {
    wx.navigateTo({ url: '/pages/hazard/list/list' })
  },

  goTraining() {
    wx.navigateTo({ url: '/pages/training/home/home' })
  },

  onTodoTap(e: any) {
    const tab = String(e.currentTarget.dataset.tab || '')
    if (!tab) return
    wx.setStorageSync('hse_mp_records_tab', tab)
    wx.switchTab({ url: '/pages/records/records' })
  },
})
