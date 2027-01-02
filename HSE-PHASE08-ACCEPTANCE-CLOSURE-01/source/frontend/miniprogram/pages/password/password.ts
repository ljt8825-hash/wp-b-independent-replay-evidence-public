import { request } from '../../utils/request'
import { getSession, patchToken, goLogin } from '../../utils/session'

interface PwdResp {
  success?: boolean
  code?: string
  message?: string
  token?: string
  expiresIn?: number
}

Page({
  data: {
    force: false,
    oldPassword: '',
    newPassword: '',
    confirmPassword: '',
    loading: false,
    err: '',
  },

  onLoad(options: any) {
    if (!getSession()) {
      goLogin()
      return
    }
    this.setData({ force: String(options && options.force) === '1' })
  },

  onOldInput(e: any) {
    this.setData({ oldPassword: e.detail.value, err: '' })
  },

  onNewInput(e: any) {
    this.setData({ newPassword: e.detail.value, err: '' })
  },

  onConfirmInput(e: any) {
    this.setData({ confirmPassword: e.detail.value, err: '' })
  },

  async onSubmit() {
    if (this.data.loading) return
    const oldPassword = String(this.data.oldPassword || '')
    const newPassword = String(this.data.newPassword || '')
    const confirmPassword = String(this.data.confirmPassword || '')
    if (!oldPassword || !newPassword) {
      this.setData({ err: '请填写原密码和新密码' })
      return
    }
    if (newPassword !== confirmPassword) {
      this.setData({ err: '两次输入的新密码不一致' })
      return
    }

    this.setData({ loading: true, err: '' })
    try {
      const res = await request<PwdResp>('/api/mobile/auth/password', {
        method: 'POST',
        data: { old_password: oldPassword, new_password: newPassword, confirm_password: confirmPassword },
      })
      const body = res.data || {}
      if (res.status === 200 && body.success && body.token) {
        patchToken(body.token, body.expiresIn || 7200)
        wx.showToast({ title: '密码已修改', icon: 'success' })
        setTimeout(() => {
          wx.switchTab({ url: '/pages/home/home' })
        }, 800)
        return
      }
      this.setData({ err: body.message || '修改失败（HTTP ' + res.status + '）' })
    } catch (e) {
      this.setData({ err: '网络异常，请检查网络后重试' })
    } finally {
      this.setData({ loading: false })
    }
  },
})
