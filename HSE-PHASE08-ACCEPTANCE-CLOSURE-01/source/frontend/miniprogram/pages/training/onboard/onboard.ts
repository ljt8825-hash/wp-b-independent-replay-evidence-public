import { apiPost } from '../../../utils/api'
import { newClientRequestId } from '../../../utils/format'
import { requireSession } from '../../../utils/session'
import {
  ONBOARD_SLOTS,
  PhotoItem,
  isAuditor,
  isSubmitter,
  monthLabel,
  monthNow,
  monthOptions,
} from '../training-util'

interface Candidate {
  code: string
  name: string
  dept: string
  hireDate: string
  isNewHire: boolean
  submitted: boolean
}

interface PhotoSlot {
  key: string
  label: string
  photos: PhotoItem[]
}

function freshSlots(): PhotoSlot[] {
  return ONBOARD_SLOTS.map((s) => ({ key: s.key, label: s.label, photos: [] as PhotoItem[] }))
}

function toast(title: string) {
  wx.showToast({ title, icon: 'none', duration: 2600 })
}

Page({
  data: {
    loading: true,
    error: '',
    forbidden: false,
    submitting: false,
    month: monthNow(),
    monthText: monthLabel(monthNow()),
    monthValues: monthOptions(),
    monthRange: monthOptions().map((m) => monthLabel(m)),
    monthIndex: 0,
    view: 'list',
    candidates: [] as Candidate[],
    total: 0,
    town: '',
    resubmit: false,
    originRecordId: '',
    current: { name: '', code: '', dept: '', hireDate: '', isNewHire: false } as Candidate,
    slots: freshSlots(),
  },

  onLoad(options: any) {
    const session = requireSession()
    if (!session) return
    if (isAuditor(session) || !isSubmitter(session)) {
      this.setData({ loading: false, forbidden: true })
      return
    }
    const months = monthOptions()
    const fromQuery = String((options && options.month) || '')
    const month = /^\d{4}-\d{2}$/.test(fromQuery) ? fromQuery : months[0]
    if (months.indexOf(month) < 0) months.unshift(month)
    this.setData({
      month,
      monthText: monthLabel(month),
      monthValues: months,
      monthRange: months.map((m) => monthLabel(m)),
      monthIndex: months.indexOf(month),
    })
    const id = String((options && options.id) || '')
    if (id) {
      this.loadRecord(id)
    } else {
      this.loadCandidates()
    }
  },

  async loadCandidates() {
    this.setData({ loading: true, error: '' })
    const res = await apiPost<any>('/api/mobile/training/onboard/candidates', { month: this.data.month })
    if (!res.ok) {
      this.setData({ loading: false, error: res.message || '新员工名单加载失败' })
      return
    }
    const body = res.body || {}
    this.setData({
      loading: false,
      view: 'list',
      candidates: Array.isArray(body.candidates) ? body.candidates : [],
      total: Number(body.total || 0),
      town: String(body.town || ''),
    })
  },

  async loadRecord(recordId: string) {
    this.setData({ loading: true, error: '' })
    const res = await apiPost<any>('/api/mobile/training/detail', { kind: 'onboard', recordId })
    if (!res.ok) {
      this.setData({ loading: false, error: res.message || '记录加载失败，无法重传' })
      return
    }
    const rec = res.body.record || {}
    const nextMonth = String(rec.month || this.data.month)
    const months = this.data.monthValues.slice()
    if (months.indexOf(nextMonth) < 0) months.unshift(nextMonth)
    this.setData({
      loading: false,
      view: 'form',
      resubmit: true,
      originRecordId: recordId,
      month: nextMonth,
      monthText: monthLabel(nextMonth),
      monthValues: months,
      monthRange: months.map((m) => monthLabel(m)),
      monthIndex: months.indexOf(nextMonth),
      current: {
        code: String(rec.empCode || ''),
        name: String(rec.empName || ''),
        dept: String(rec.empTeam || rec.submitterDept || ''),
        hireDate: String(rec.hireDate || ''),
        isNewHire: false,
        submitted: false,
      },
      slots: freshSlots(),
    })
  },

  retry() {
    if (this.data.resubmit) this.loadRecord(this.data.originRecordId)
    else this.loadCandidates()
  },

  onMonthChange(e: any) {
    if (this.data.resubmit) return
    const index = Number((e.detail && e.detail.value) || 0)
    const month = this.data.monthValues[index]
    if (!month || month === this.data.month) return
    this.setData({ month, monthText: monthLabel(month), monthIndex: index })
    this.loadCandidates()
  },

  onSelect(e: any) {
    const code = String(e.currentTarget.dataset.code || '')
    const item = this.data.candidates.filter((c) => c.code === code)[0]
    if (!item) return
    if (item.submitted) {
      toast('该员工本月已提交入职培训，无需重复提交')
      return
    }
    this.setData({
      view: 'form',
      current: item,
      slots: freshSlots(),
      originRecordId: '',
      resubmit: false,
    })
  },

  backToList() {
    if (this.data.resubmit) {
      wx.navigateBack()
      return
    }
    this.setData({ view: 'list' })
    this.loadCandidates()
  },

  onSlotPhotos(e: any) {
    const index = Number(e.currentTarget.dataset.index)
    const photos = (e.detail && e.detail.photos) || []
    this.setData({ ['slots[' + index + '].photos']: photos })
  },

  hasUploading(): boolean {
    let uploading = false
    this.data.slots.forEach((s) => {
      if (s.photos.some((p) => !p.token)) uploading = true
    })
    return uploading
  },

  async submit() {
    if (this.data.submitting) return
    const cur = this.data.current
    if (!cur.code || !cur.name) {
      toast('缺少员工信息，请返回重新选择')
      return
    }
    if (this.hasUploading()) {
      toast('照片还在上传，请稍候再提交')
      return
    }
    const emp: any = {
      name: cur.name,
      code: cur.code,
      dept: cur.dept,
      hireDate: cur.hireDate,
      originRecordId: this.data.originRecordId,
    }
    for (const slot of this.data.slots) {
      const first = slot.photos[0]
      if (!first || !first.token) {
        toast('请补拍「' + slot.label + '」，6 个拍照位缺一不可')
        return
      }
      emp[slot.key] = first.token
    }
    this.setData({ submitting: true })
    wx.showLoading({ title: '正在提交', mask: true })
    const res = await apiPost<any>('/api/mobile/training/onboard/submit', {
      month: this.data.month,
      client_request_id: newClientRequestId(),
      employees: [emp],
    })
    wx.hideLoading()
    this.setData({ submitting: false })
    if (!res.ok) {
      toast(res.message || '提交失败，请稍后重试')
      return
    }
    const body = res.body || {}
    this.setData({ slots: freshSlots() })
    wx.navigateTo({
      url:
        '/pages/done/done?title=' +
        encodeURIComponent(body.deduplicated ? '该员工已提交过' : '入职培训已提交') +
        '&id=' +
        encodeURIComponent(String(body.batchNo || '')),
    })
  },
})
