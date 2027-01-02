/** 本机「已提交、待整改」队列（服务端不保存自建记录的完成态，与 H5 本机记录同口径）。 */

export interface PendingItem {
  recordId: string
  violation: string
  personName: string
  grid: string
  time: string
}

const KEY = 'hse_mp_pending_rectify'

export function listPending(): PendingItem[] {
  const raw = wx.getStorageSync(KEY)
  return Array.isArray(raw) ? (raw as PendingItem[]) : []
}

export function addPending(item: PendingItem): void {
  const list = listPending().filter((x) => x.recordId !== item.recordId)
  list.unshift(item)
  wx.setStorageSync(KEY, list.slice(0, 50))
}

export function removePending(recordId: string): void {
  wx.setStorageSync(KEY, listPending().filter((x) => x.recordId !== recordId))
}

export function findPending(recordId: string): PendingItem | null {
  const hit = listPending().find((x) => x.recordId === recordId)
  return hit || null
}
