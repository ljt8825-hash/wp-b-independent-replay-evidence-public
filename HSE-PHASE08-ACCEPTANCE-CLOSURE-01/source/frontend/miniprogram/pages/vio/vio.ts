import { apiGet } from '../../utils/api'
import { requireSession, getSession } from '../../utils/session'
import { saveCheckDraft } from '../../utils/checkDraft'

Page({
  data: {
    violations: [] as string[],
    loading: true,
    error: '',
    selected: '',
  },

  onLoad() {
    if (!requireSession()) return
    this.load()
  },

  async load() {
    this.setData({ loading: true, error: '' })
    const res = await apiGet<any>('/api/mobile/patrol/meta')
    if (!res.ok) {
      this.setData({ loading: false, error: res.message || '三违行为库加载失败' })
      return
    }
    const list: string[] = (res.body && res.body.violation_types) || []
    this.setData({ violations: list, loading: false, error: list.length ? '' : '暂无三违行为库' })
  },

  onPick(e: any) {
    const value = String(e.currentTarget.dataset.value || '')
    if (!value) return
    saveCheckDraft({ violation: value })
    this.setData({ selected: value })
    const session = getSession()
    const role = String((session && session.employee.role) || '')
    const mode = role === '公司管理' ? 'co' : role === '经理' ? 'admin' : 'crew'
    wx.navigateTo({ url: '/pages/person/person?mode=' + mode })
  },

  onRetry() {
    this.load()
  },
})
