import { apiPost } from '../../../utils/api'
import { requireSession } from '../../../utils/session'
import { newClientRequestId, nowInspectionTime } from '../../../utils/format'
import { normalizeHazardRecordId } from '../../../utils/contracts'

interface PhotoItem {
  path: string
  token: string
}

const CATEGORIES = ['设备设施', '消防安全', '用电安全', '危化品', '作业安全', '高处作业', '交通运输', '公共设施', '环境卫生', '违规操作', '其他']
const LEVELS = ['一般隐患', '重大隐患']
const YES_NO = ['是', '否']
const RISK_LEVELS = ['重大风险', '较大风险', '一般风险', '低风险']
const LOCATIONS = [
  '大曹镇', '保店镇', '相衙镇', '时集镇', '刘营伍乡', '张大庄镇', '长官镇', '大柳镇',
  '杜集镇', '柴胡店镇', '宁城街道', '津城街道', '康宁湖', '中心公园', '福宁河', '新河公园',
]

function readBase64(filePath: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    wx.getFileSystemManager().readFile({
      filePath,
      encoding: 'base64',
      success: (res) => resolve(String(res.data || '')),
      fail: () => reject(new Error('照片读取失败')),
    })
  })
}

Page({
  data: {
    step: 'photo',
    photos: [] as PhotoItem[],
    categories: CATEGORIES,
    category: '',
    levels: LEVELS,
    level: '',
    description: '',
    basis: '',
    suggestion: '',
    yesNo: YES_NO,
    threeViolation: '',
    majorHazard: '',
    riskLevels: RISK_LEVELS,
    riskLevel: '',
    locations: LOCATIONS,
    location: '',
    lat: '',
    lng: '',
    aiRaw: '',
    geoLoading: false,
    aiLoading: false,
    submitting: false,
  },

  onLoad() {
    requireSession()
  },

  onPhotos(e: any) {
    const photos: PhotoItem[] = (e.detail && e.detail.photos) || []
    this.setData({ photos })
  },

  toPreview() {
    if (!this.data.photos.length) {
      wx.showToast({ title: '请先拍摄隐患现场照片', icon: 'none' })
      return
    }
    this.setData({ step: 'preview' })
  },

  backToPhoto() {
    this.setData({ step: 'photo' })
  },

  previewPhoto(e: any) {
    const index = Number(e.currentTarget.dataset.index) || 0
    const urls = this.data.photos.map((p) => p.path).filter(Boolean)
    if (!urls.length) return
    wx.previewImage({ urls, current: urls[index] })
  },

  async runAi() {
    if (this.data.aiLoading) return
    const photos = this.data.photos
    if (!photos.length) {
      wx.showToast({ title: '请先拍一张现场照再识别', icon: 'none' })
      return
    }
    this.setData({ aiLoading: true })
    wx.showLoading({ title: 'AI 识别中', mask: true })
    try {
      const path = photos[0].path
      const base64 = await readBase64(path)
      const mime = /\.png$/i.test(path) ? 'png' : 'jpeg'
      const res = await apiPost<any>('/api/mobile/hazard/ai-fill', {
        image: 'data:image/' + mime + ';base64,' + base64,
      }, 60000)
      const body = res.body || {}
      if (res.status === 200 && !body.ai_disabled) {
        const patch: Record<string, string> = {}
        if (body.description) patch.description = String(body.description)
        if (body.basis) patch.basis = String(body.basis)
        if (body.suggestion) patch.suggestion = String(body.suggestion)
        if (body.category && CATEGORIES.indexOf(String(body.category)) >= 0) patch.category = String(body.category)
        if (body.threeViolation) patch.threeViolation = String(body.threeViolation)
        if (body.majorHazard) patch.majorHazard = String(body.majorHazard)
        if (body.riskLevel) patch.riskLevel = String(body.riskLevel)
        if (body.raw) patch.aiRaw = String(body.raw)
        this.setData(Object.assign({}, patch) as any)
        wx.hideLoading()
        wx.showToast({ title: '识别完成，请核对修改', icon: 'none', duration: 2200 })
      } else {
        wx.hideLoading()
        wx.showToast({ title: '识别失败，可手动填写', icon: 'none', duration: 2600 })
      }
    } catch {
      wx.hideLoading()
      wx.showToast({ title: '识别失败，可手动填写', icon: 'none', duration: 2600 })
    }
    this.setData({ aiLoading: false, step: 'form' })
  },

  skipAi() {
    this.setData({ step: 'form' })
  },

  onInput(e: any) {
    const field = String(e.currentTarget.dataset.field || '')
    if (!field) return
    this.setData({ [field]: e.detail.value } as any)
  },

  onPick(e: any) {
    const field = String(e.currentTarget.dataset.field || '')
    const value = String(e.currentTarget.dataset.value || '')
    if (!field || !value) return
    this.setData({ [field]: value } as any)
  },

  onPickLocation(e: any) {
    const value = String(e.currentTarget.dataset.value || '')
    if (!value) return
    this.setData({ location: this.data.location === value ? '' : value })
  },

  onGeo() {
    wx.showToast({ title: '请手动填写位置', icon: 'none' })
  },

  async submit() {
    if (this.data.submitting) return
    if (!this.data.category) {
      wx.showToast({ title: '请选择隐患类别', icon: 'none' })
      return
    }
    if (!this.data.level) {
      wx.showToast({ title: '请选择隐患级别', icon: 'none' })
      return
    }
    const description = String(this.data.description || '').trim()
    if (!description) {
      wx.showToast({ title: '请填写隐患描述', icon: 'none' })
      return
    }

    this.setData({ submitting: true })
    wx.showLoading({ title: '正在提交', mask: true })

    const body: Record<string, any> = {
      category: this.data.category,
      level: this.data.level,
      description,
      location: String(this.data.location || '').trim(),
      find_time: nowInspectionTime(),
      client_request_id: newClientRequestId(),
      ai_raw: this.data.aiRaw || '',
    }
    if (this.data.basis) body.rectify_basis = this.data.basis
    if (this.data.suggestion) body.rectify_suggestion = this.data.suggestion
    if (this.data.threeViolation) body.three_violation = this.data.threeViolation
    if (this.data.majorHazard) body.major_hazard = this.data.majorHazard
    if (this.data.riskLevel) body.risk_level = this.data.riskLevel
    if (this.data.lat && this.data.lng) {
      body.latitude = this.data.lat
      body.longitude = this.data.lng
    }
    const tokens = this.data.photos.map((p) => p.token).filter(Boolean)
    if (tokens.length) body.photo_tokens = tokens

    const res = await apiPost<any>('/api/mobile/hazard/submit', body)
    wx.hideLoading()
    this.setData({ submitting: false })

    if (!res.ok) {
      wx.showToast({ title: res.message || '提交失败，请重试', icon: 'none', duration: 2600 })
      return
    }
    const resBody = res.body || {}
    // HFM-06：后端顶层返回 record_id / hazardId，历史/兼容字段可能为 recordIds[0] 或 data 内字段
    const recordId = normalizeHazardRecordId(resBody)
    if (!recordId) {
      wx.showToast({ title: '提交成功但未返回记录编号，请在记录列表查看', icon: 'none', duration: 2600 })
      return
    }
    wx.redirectTo({
      url: '/pages/done/done?title=' + encodeURIComponent('隐患已登记') + '&id=' + encodeURIComponent(recordId),
    })
  },
})
