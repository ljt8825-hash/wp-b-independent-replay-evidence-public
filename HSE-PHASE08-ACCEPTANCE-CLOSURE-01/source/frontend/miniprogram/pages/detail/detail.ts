import { request, downloadPhoto } from '../../utils/request'
import { apiPost } from '../../utils/api'
import { requireSession, getSession } from '../../utils/session'
import { removePending } from '../../utils/pendingRectify'

interface RecordDetail {
  record_id: string
  inspection_time: string
  created_at: string
  grid: string
  grid_level: string
  problem_type: string
  description: string
  is_violation: string
  violation_desc: string
  violation_people: string
  violation_sex: string
  violation_age: string
  violation_job: string
  checker_name: string
  name: string
  employee_code: string
  photo_count: number
  rectify_photo_count: number
  scene_photo_tokens: string[]
  rectify_photo_tokens: string[]
  todo_status: string
  assignee_name: string
  assigner_name: string
  todo_note: string
  source: string
}

Page({
  data: {
    id: '',
    record: null as RecordDetail | null,
    photoPaths: [] as string[],
    afterPaths: [] as string[],
    photoLoading: false,
    afterLoading: false,
    loading: true,
    err: '',
    canContinue: false,
    canAttach: false,
    attachPhotos: [] as { path: string; token: string }[],
    attaching: false,
  },

  onLoad(options: any) {
    if (!requireSession()) return
    const id = String((options && options.id) || '')
    if (!id) {
      this.setData({ loading: false, err: '缺少记录参数' })
      return
    }
    this.setData({ id })
    this.load(id)
  },

  async load(id: string) {
    this.setData({ loading: true, err: '' })
    try {
      const res = await request<any>('/api/mobile/patrol/records?id=' + encodeURIComponent(id))
      const body = res.data || {}
      if (res.status !== 200 || !body.success || !body.record) {
        this.setData({ loading: false, err: body.message || '记录不存在或无权限查看' })
        return
      }
      const record: RecordDetail = body.record
      const session = getSession()
      const meName = String((session && session.employee.name) || '')
      const todoMine = record.todo_status !== '已完成' && !!record.assignee_name && record.assignee_name === meName
      this.setData({
        record,
        loading: false,
        canContinue: todoMine,
        canAttach: record.is_violation === '是' && !Number(record.rectify_photo_count || 0),
      })
      this.loadPhotos(record.scene_photo_tokens || [])
      this.loadAfterPhotos(record.rectify_photo_tokens || [])
    } catch (e) {
      this.setData({ loading: false, err: '网络异常，请检查网络后重试' })
    }
  },

  async loadPhotos(tokens: string[]) {
    if (!tokens.length) return
    this.setData({ photoLoading: true })
    const paths: string[] = []
    for (const token of tokens) {
      try {
        paths.push(await downloadPhoto(token))
      } catch (e) {
        // 单张失败不影响其他照片
      }
    }
    this.setData({ photoPaths: paths, photoLoading: false })
  },

  async loadAfterPhotos(tokens: string[]) {
    if (!tokens.length) return
    this.setData({ afterLoading: true })
    const paths: string[] = []
    for (const token of tokens) {
      try {
        paths.push(await downloadPhoto(token))
      } catch (e) {
        // 忽略单张失败
      }
    }
    this.setData({ afterPaths: paths, afterLoading: false })
  },

  onRetry() {
    if (this.data.loading || !this.data.id) return
    this.load(this.data.id)
  },

  retryScene() {
    const record = this.data.record
    if (!record || this.data.photoLoading) return
    this.loadPhotos(record.scene_photo_tokens || [])
  },

  retryAfter() {
    const record = this.data.record
    if (!record || this.data.afterLoading) return
    this.loadAfterPhotos(record.rectify_photo_tokens || [])
  },

  preview(e: any) {
    const index = Number(e.currentTarget.dataset.index) || 0
    const scope = String(e.currentTarget.dataset.scope || 'scene')
    const urls = scope === 'after' ? this.data.afterPaths : this.data.photoPaths
    if (!urls.length) return
    wx.previewImage({ urls, current: urls[index] })
  },

  onAttachPhotos(e: any) {
    this.setData({ attachPhotos: (e.detail && e.detail.photos) || [] })
  },

  async submitAttach() {
    if (this.data.attaching) return
    const id = this.data.id
    const tokens = this.data.attachPhotos.map((p) => p.token).filter(Boolean)
    if (!tokens.length) {
      wx.showToast({ title: '请先拍照', icon: 'none' })
      return
    }
    this.setData({ attaching: true })
    const res = await apiPost<any>('/api/mobile/patrol/attach', { record_id: id, kind: 'rectify', photo_tokens: tokens })
    this.setData({ attaching: false })
    if (!res.ok) {
      wx.showToast({ title: res.message || '上传失败', icon: 'none', duration: 2600 })
      return
    }
    removePending(id)
    wx.showToast({ title: '整改照片已上传', icon: 'success' })
    this.setData({ attachPhotos: [] })
    this.load(id)
  },

  onContinue() {
    const record = this.data.record
    if (!record) return
    wx.navigateTo({
      url: '/pages/rectify/rectify?rid=' + encodeURIComponent(record.record_id) + '&src=todo&from=' + encodeURIComponent(record.violation_desc || ''),
    })
  },
})
