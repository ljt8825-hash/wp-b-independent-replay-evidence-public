import { request } from '../../utils/request'
import { requireSession, getSession, clearSession, goLogin, Employee, maskPhone } from '../../utils/session'
import { APP_VERSION } from '../../utils/config'

interface MeResp {
  success?: boolean
  message?: string
  employee?: Employee
}

Page({
  data: {
    employee: {
      employee_code: '',
      name: '',
      department: '',
      position: '',
      grid_level: '',
      role: '',
      superior: '',
    } as Employee,
    phoneMasked: '',
    avatarText: '',
    version: APP_VERSION,
    pending: 0,
    done: 0,
    isManager: false,
    isHazard: false,
  },

  onShow() {
    const session = requireSession()
    if (!session) return
    this.applyEmployee(session.employee)
    const role = String(session.employee.role || '')
    this.setData({
      isManager: role === '公司管理' || role === '经理',
      isHazard: String(session.employee.department || '') === '安环管理部',
    })
    this.refresh()
    this.refreshWork()
  },

  async refreshWork() {
    try {
      const res = await request<any>('/api/mobile/inbox')
      const body = res.data || {}
      if (res.status === 200 && body.success) {
        this.setData({
          pending: Number(body.pending_count) || 0,
          done: Number(body.monthly_done_count) || Number(body.done_count) || 0,
        })
      }
    } catch (e) {
      // 离线时保持默认 0
    }
  },

  applyEmployee(employee: Employee) {
    const name = String(employee.name || '')
    this.setData({
      employee,
      phoneMasked: maskPhone(employee.employee_code),
      avatarText: name ? name.slice(0, 1) : '巡',
    })
  },

  async refresh() {
    try {
      const res = await request<MeResp>('/api/mobile/me')
      const body = res.data || {}
      if (res.status === 200 && body.success && body.employee) this.applyEmployee(body.employee)
    } catch (e) {
      // 离线时沿用本地会话快照
    }
  },

  goPassword() {
    wx.navigateTo({ url: '/pages/password/password' })
  },

  goRectify() {
    wx.setStorageSync('hse_mp_records_tab', 'rectify')
    wx.switchTab({ url: '/pages/records/records' })
  },

  goReview() {
    wx.setStorageSync('hse_mp_records_tab', 'review')
    wx.switchTab({ url: '/pages/records/records' })
  },

  goSub() {
    wx.setStorageSync('hse_mp_records_tab', 'sub')
    wx.switchTab({ url: '/pages/records/records' })
  },

  goHazardTodos() {
    wx.navigateTo({ url: '/pages/hazard/todos/todos' })
  },

  showAbout() {
    const session = getSession()
    wx.showModal({
      title: '关于',
      content:
        '昼巡日课本 v' + this.data.version + '\n' +
        '服务端：njbkxxhpt.cn\n' +
        '角色：' + ((session && session.employee.role) || '—'),
      showCancel: false,
      confirmText: '知道了',
    })
  },

  onLogout() {
    wx.showModal({
      title: '退出登录',
      content: '退出后需要重新输入手机号和密码',
      confirmText: '退出',
      confirmColor: '#E5484D',
      success: (res) => {
        if (!res.confirm) return
        clearSession()
        goLogin()
      },
    })
  },
})
