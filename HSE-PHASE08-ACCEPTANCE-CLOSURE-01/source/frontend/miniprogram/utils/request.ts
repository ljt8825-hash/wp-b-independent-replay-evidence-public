/** 统一请求封装：自动带 Session Token、401 统一回登录页、照片上传/下载。 */
import { API_BASE } from './config'
import { getSession, clearSession } from './session'
import { extractUploadToken, normalizePresignedDownloadUrl } from './contracts'

export interface ApiResponse<T = any> {
  status: number
  data: T
}

export interface RequestOptions {
  method?: 'GET' | 'POST'
  data?: any
  /** 默认 true；登录等公开接口传 false */
  auth?: boolean
  timeout?: number
}

let redirecting = false

function handleUnauthorized(): void {
  clearSession()
  if (redirecting) return
  const pages = getCurrentPages()
  const current = pages.length ? pages[pages.length - 1].route : ''
  if (current === 'pages/login/login') return
  redirecting = true
  wx.reLaunch({
    url: '/pages/login/login',
    complete: () => {
      redirecting = false
    },
  })
}

export function request<T = any>(path: string, options?: RequestOptions): Promise<ApiResponse<T>> {
  const opt = options || {}
  const session = getSession()
  const header: Record<string, string> = { 'Content-Type': 'application/json' }
  if (opt.auth !== false && session) header.Authorization = 'Bearer ' + session.token

  return new Promise<ApiResponse<T>>((resolve, reject) => {
    wx.request({
      url: API_BASE + path,
      method: opt.method || 'GET',
      data: opt.data,
      header,
      timeout: opt.timeout || 25000,
      success: (res) => {
        if (res.statusCode === 401 && opt.auth !== false) handleUnauthorized()
        resolve({ status: res.statusCode, data: res.data as T })
      },
      fail: (err) => reject(err),
    })
  })
}

const UPLOAD_STATUS_MESSAGE: Record<number, string> = {
  400: '照片格式或参数不正确',
  403: '无权上传照片',
  404: '上传接口不存在',
  413: '图片大小不能超过 5MB',
  500: '服务器异常，照片上传失败',
}

/**
 * 上传单张照片 → v1 附件编号（提交业务时随 photo_tokens 落库）。
 * 合同：POST /api/mobile/v1/attachments，multipart 字段名 file；HTTP 200/201 + success=true + data.attachmentId。
 * 兼容历史响应顶层 file_token；任何失败/无效编号都不返回成功，避免产生虚假 token。
 */
export function uploadPhoto(filePath: string): Promise<string> {
  const session = getSession()
  return new Promise<string>((resolve, reject) => {
    wx.uploadFile({
      url: API_BASE + '/api/mobile/v1/attachments',
      filePath,
      name: 'file',
      header: session ? { Authorization: 'Bearer ' + session.token } : {},
      timeout: 60000,
      success: (res) => {
        const status = Number(res.statusCode)
        if (status === 401) {
          handleUnauthorized()
          reject(new Error('登录态已失效'))
          return
        }
        let body: any = {}
        try {
          body = JSON.parse(res.data)
        } catch (e) {
          body = {}
        }
        body = body && typeof body === 'object' ? body : {}
        if ((status === 200 || status === 201) && body.success === true) {
          const token = extractUploadToken(body)
          if (token) {
            resolve(token)
          } else {
            reject(new Error('照片上传响应缺少附件编号'))
          }
          return
        }
        const fallback = UPLOAD_STATUS_MESSAGE[status] || '照片上传失败'
        reject(new Error(body.message || body.errorCode || (fallback + '（HTTP ' + status + '）')))
      },
      fail: () => reject(new Error('照片上传失败，请检查网络')),
    })
  })
}

function cacheDownloadedFile(url: string, headers?: Record<string, string>): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const options: any = {
      url,
      timeout: 30000,
      success: (res: any) => {
        if (res.statusCode === 200 && res.tempFilePath) resolve(res.tempFilePath)
        else reject(new Error('图片加载失败'))
      },
      fail: () => reject(new Error('图片加载失败')),
    }
    if (headers !== undefined) options.header = headers
    wx.downloadFile(options)
  })
}

function legacyPhotoDownload(token: string, session: any): Promise<string> {
  // 历史接口与 HSE API 同源；维持原有 Bearer 认证行为，不把 Token 发往预签名对象存储域名
  return cacheDownloadedFile(
    API_BASE + '/api/mobile/photo?ft=' + encodeURIComponent(token),
    session ? { Authorization: 'Bearer ' + session.token } : {}
  )
}

/**
 * 读取照片到本地临时文件。
 * - 新 v1 附件编号（纯数字）：先请求 /api/mobile/v1/attachments/:id/url 取授权地址，再下载。
 *   预签名地址属于对象存储域名，下载时绝不携带 HSE Authorization。
 * - 历史 file_token：优先查询 /api/mobile/v1/attachments/legacy/:token/url（已迁移历史附件走统一鉴权与预签名直链，不带认证头）；
 *   仅当 404（尚未迁移/旧路由不存在）时回退旧 /api/mobile/photo?ft= 路径（HSE 同源接口，维持原 Bearer 认证行为）。
 *   401/403/异常响应不降级回退，避免绕过权限或把异常地址当作可信地址。
 */
export function downloadPhoto(fileToken: string): Promise<string> {
  const session = getSession()
  const token = String(fileToken || '').trim()
  if (/^[1-9]\d*$/.test(token)) {
    return request<any>('/api/mobile/v1/attachments/' + encodeURIComponent(token) + '/url', {
      method: 'GET',
      timeout: 30000,
    }).then((res) => {
      const body: any = res.data && typeof res.data === 'object' ? res.data : {}
      const data = body.data && typeof body.data === 'object' ? body.data : {}
      const rawUrl = body.success === true ? (data.url || body.url) : ''
      const url = normalizePresignedDownloadUrl(rawUrl)
      if (!url) {
        if (rawUrl) throw new Error('图片地址不合法')
        throw new Error(body.message || '图片地址获取失败')
      }
      // 预签名地址是对象存储直链，禁止携带任何 HSE 认证头
      return cacheDownloadedFile(url)
    })
  }
  if (!token) return Promise.reject(new Error('缺少图片编号'))
  return request<any>('/api/mobile/v1/attachments/legacy/' + encodeURIComponent(token) + '/url', {
    method: 'GET',
    timeout: 30000,
  }).then((res) => {
    if (res.status === 404) return legacyPhotoDownload(token, session)
    const body: any = res.data && typeof res.data === 'object' ? res.data : {}
    const data = body.data && typeof body.data === 'object' ? body.data : {}
    const rawUrl = body.success === true ? (data.url || body.url) : ''
    const url = normalizePresignedDownloadUrl(rawUrl)
    if (!url) {
      if (rawUrl) throw new Error('图片地址不合法')
      throw new Error(body.message || '图片地址获取失败')
    }
    return cacheDownloadedFile(url)
  })
}
