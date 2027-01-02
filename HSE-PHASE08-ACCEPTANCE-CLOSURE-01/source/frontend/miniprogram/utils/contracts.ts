/**
 * 移动端接口契约归一化：集中处理历史字段与 v1 字段差异，不改变后端接口。
 * - 隐患提交：兼容 recordIds[0] / record_id / hazardId（顶层及 data、item 嵌套）。
 * - 附件上传：兼容 v1 data.attachmentId 与旧顶层 file_token。
 * - 预签名下载地址：仅接受无凭据、无控制字符/空白的 https 绝对地址。
 */
function normalizeId(value: any): string {
  if (value === null || value === undefined) return ''
  const text = String(value).trim()
  if (!text || text === 'null' || text === 'undefined' || /^0+$/.test(text)) return ''
  return text
}

/** 校验预签名下载地址：仅允许合法 https 绝对地址，拒绝 http/协议相对地址/凭据/控制字符。无效返回空字符串。 */
export function normalizePresignedDownloadUrl(value: any): string {
  if (typeof value !== 'string') return ''
  const text = value.trim()
  if (!text || text.length > 4096) return ''
  if (!/^https:\/\//i.test(text)) return ''
  if (/[\u0000-\u0020\u007f\\]/.test(text)) return ''
  const rest = text.slice('https://'.length)
  const authority = rest.split(/[/?#]/, 1)[0]
  if (!authority || authority.length > 255) return ''
  if (authority.includes('@')) return ''
  if (!/^[A-Za-z0-9.-]+(?::\d{1,5})?$/.test(authority)) return ''
  if (authority.startsWith('.') || authority.endsWith('.') || authority.includes('..')) return ''
  return text
}

/** 从隐患提交响应中提取唯一记录编号；空响应/异常值返回空字符串，不伪造编号。 */
export function normalizeHazardRecordId(body: any): string {
  const res = body || {}
  const data = res.data && typeof res.data === 'object' ? res.data : {}
  const item = res.item && typeof res.item === 'object' ? res.item : {}
  const dataItem = data.item && typeof data.item === 'object' ? data.item : {}
  const candidates = [
    Array.isArray(res.recordIds) ? res.recordIds[0] : '',
    res.record_id,
    res.hazardId,
    Array.isArray(data.recordIds) ? data.recordIds[0] : '',
    data.record_id,
    data.hazardId,
    item.recordId,
    dataItem.recordId,
  ]
  for (const candidate of candidates) {
    const id = normalizeId(candidate)
    if (id) return id
  }
  return ''
}

/** 从附件上传响应中提取附件编号（v1 attachmentId 或历史 file_token）；无效时返回空字符串。 */
export function extractUploadToken(body: any): string {
  const res = body || {}
  const data = res.data && typeof res.data === 'object' ? res.data : {}
  const candidates = [
    data.attachmentId,
    data.file_token,
    res.attachmentId,
    res.file_token,
  ]
  for (const candidate of candidates) {
    const token = normalizeId(candidate)
    if (token) return token
  }
  return ''
}
