import { request } from '../../utils/request'
import { getSession, saveSession, Employee } from '../../utils/session'

interface LoginResp {
  success?: boolean
  code?: string
  message?: string
  token?: string
  expiresIn?: number
  must_change_password?: boolean
  employee?: Employee
}

Page({
  data: {
    phone: '',
    password: '',
    showPwd: false,
    loading: false,
    err: '',
  },

  onLoad() {
    if (getSession()) wx.switchTab({ url: '/pages/home/home' })
  },

  onPhoneInput(e: any) {
    this.setData({ phone: e.detail.value, err: '' })
  },

  onPwdInput(e: any) {
    this.setData({ password: e.detail.value, err: '' })
  },

  togglePwd() {
    this.setData({ showPwd: !this.data.showPwd })
  },

  async onSubmit() {
    if (this.data.loading) return
    const phone = String(this.data.phone || '').trim()
    const password = String(this.data.password || '')
    if (!/^1\d{10}$/.test(phone)) {
      this.setData({ err: '请输入 11 位手机号' })
      return
    }
    if (!password) {
      this.setData({ err: '请输入密码' })
      return
    }

    this.setData({ loading: true, err: '' })
    try {
      const res = await request<LoginResp>('/api/mobile/auth/login', {
        method: 'POST',
        auth: false,
        data: { phone, password },
      })
      const body = res.data || {}
      if (res.status === 200 && body.success && body.token && body.employee) {
        saveSession(body.token, body.expiresIn || 7200, body.employee, !!body.must_change_password)
        if (body.must_change_password) {
          wx.redirectTo({ url: '/pages/password/password?force=1' })
        } else {
          wx.switchTab({ url: '/pages/home/home' })
        }
        return
      }
      this.setData({ err: this.errorText(res.status, body) })
    } catch (e) {
      this.setData({ err: '网络异常，请检查网络后重试' })
    } finally {
      this.setData({ loading: false })
    }
  },

  errorText(status: number, body: LoginResp): string {
    if (status === 401) return '手机号或密码错误'
    if (status === 429) return '尝试过于频繁，请稍后再试'
    if (status === 403) return body.message || '移动端登录未启用'
    if (body && body.message) return body.message
    return '登录失败（HTTP ' + status + '）'
  },
})
