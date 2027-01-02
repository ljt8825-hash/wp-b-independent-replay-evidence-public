/** 登录态（Worker Session JWT）本地存储与读写。 */

export interface Employee {
  employee_code: string
  name: string
  department: string
  position: string
  grid_level: string
  role?: string
  superior?: string
  env?: string
}

export interface Session {
  token: string
  expiresAt: number
  mustChangePassword: boolean
  employee: Employee
}

const STORAGE_KEY = 'hse_mp_session'

export function getSession(): Session | null {
  const raw = wx.getStorageSync(STORAGE_KEY)
  if (!raw || typeof raw !== 'object' || !(raw as Session).token) return null
  const session = raw as Session
  if (session.expiresAt && Date.now() >= session.expiresAt) {
    wx.removeStorageSync(STORAGE_KEY)
    return null
  }
  return session
}

export function saveSession(
  token: string,
  expiresIn: number,
  employee: Employee,
  mustChangePassword: boolean,
): Session {
  const session: Session = {
    token,
    expiresAt: Date.now() + Math.max(60, Number(expiresIn) || 7200) * 1000,
    mustChangePassword: !!mustChangePassword,
    employee,
  }
  wx.setStorageSync(STORAGE_KEY, session)
  return session
}

/** 改密成功后服务端会重新签发会话，这里只替换 token 与有效期。 */
export function patchToken(token: string, expiresIn: number): void {
  const session = getSession()
  if (!session) return
  session.token = token
  session.expiresAt = Date.now() + Math.max(60, Number(expiresIn) || 7200) * 1000
  session.mustChangePassword = false
  wx.setStorageSync(STORAGE_KEY, session)
}

export function clearSession(): void {
  wx.removeStorageSync(STORAGE_KEY)
}

export function goLogin(): void {
  wx.reLaunch({ url: '/pages/login/login' })
}

/** 页面 onShow 调用：无有效登录态时跳登录页并返回 null。 */
export function requireSession(): Session | null {
  const session = getSession()
  if (!session) {
    goLogin()
    return null
  }
  return session
}

export function maskPhone(phone: string): string {
  const p = String(phone || '').replace(/\D/g, '')
  if (p.length !== 11) return p
  return p.slice(0, 3) + '****' + p.slice(7)
}
