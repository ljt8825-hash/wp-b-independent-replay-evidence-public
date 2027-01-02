/** 时间与业务小工具（与 H5 端格式保持一致，避免时区差异）。 */

const pad = (n: number): string => (n < 10 ? '0' + n : String(n))

export function nowDate(): string {
  const d = new Date()
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
}

export function nowTime(): string {
  const d = new Date()
  return pad(d.getHours()) + ':' + pad(d.getMinutes())
}

/** 服务端 inspection_time 格式：YYYY-MM-DD HH:mm（本地时间，不用 ISO/UTC） */
export function nowInspectionTime(): string {
  return nowDate() + ' ' + nowTime()
}

/** 当前月份 YYYY-MM */
export function currentMonth(): string {
  const d = new Date()
  return d.getFullYear() + '-' + pad(d.getMonth() + 1)
}

/** 幂等键：8~64 位 [A-Za-z0-9_-]，同一草稿重试复用同一个值 */
export function newClientRequestId(): string {
  const rnd = Date.now().toString(36) + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2)
  return rnd.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32)
}

export function scopeLabel(scope: string): string {
  if (scope === 'ALL') return '全公司'
  if (scope === 'DEPT') return '本中心'
  return '本人'
}
