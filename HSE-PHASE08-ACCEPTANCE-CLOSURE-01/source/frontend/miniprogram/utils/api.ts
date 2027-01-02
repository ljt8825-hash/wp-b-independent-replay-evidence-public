/**
 * 业务接口薄封装：统一成功判定与错误文案，页面不再各自拼 try/catch。
 * 底层仍走 utils/request.ts（自动带 Session Token、401 统一回登录页）。
 */
import { request } from './request'

export interface ApiResult<T> {
  ok: boolean
  status: number
  body: T
  message: string
}

const NETWORK_ERROR = '网络异常，请检查网络后重试'

async function call<T>(method: 'GET' | 'POST', path: string, data?: any, timeout?: number): Promise<ApiResult<T>> {
  try {
    const res = await request<T>(path, { method, data, timeout })
    const body = (res.data || {}) as any
    const ok = res.status === 200 && !!body.success
    return {
      ok,
      status: res.status,
      body: body as T,
      message: String(body.message || body.code || (ok ? '' : '请求失败（HTTP ' + res.status + '）')),
    }
  } catch (e) {
    return { ok: false, status: 0, body: {} as T, message: NETWORK_ERROR }
  }
}

export function apiGet<T = any>(path: string, timeout?: number): Promise<ApiResult<T>> {
  return call<T>('GET', path, undefined, timeout)
}

export function apiPost<T = any>(path: string, data?: any, timeout?: number): Promise<ApiResult<T>> {
  return call<T>('POST', path, data, timeout)
}

/** 轮询等待条件成立（用于 AI 识图等长耗时接口的轻提示场景）。 */
export function toastError(message: string): void {
  wx.showToast({ title: message || NETWORK_ERROR, icon: 'none', duration: 2600 })
}
