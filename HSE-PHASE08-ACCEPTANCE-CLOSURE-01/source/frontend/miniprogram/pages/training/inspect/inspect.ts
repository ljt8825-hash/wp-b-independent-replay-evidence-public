import { apiPost } from '../../../utils/api'
import { newClientRequestId } from '../../../utils/format'
import { requireSession } from '../../../utils/session'
import {
  PhotoItem,
  hasToken,
  isManager,
  monthLabel,
  monthNow,
  monthOptions,
  tokensOf,
} from '../training-util'

interface InspectRow {
  code: string
  name: string
  dept: string
  status: string
  statusText: string
  statusCls: string
  recordId: string
  rejectReason: string
  state: string
  reason: string
  signPhotos: PhotoItem[]
  scenePhotos: PhotoItem[]
}

function toast(title: string) {
  wx.showToast({ title, icon: 'none', duration: 2600 })
}

function statusOf(status: string): { text: string; cls: string } {
  if (status === 'pending') return { text: '待审核', cls: 'tag-warn' }
  if (status === 'approved') return { text: '已通过', cls: 'tag-ok' }
  if (status === 'rejected') return { text: '未通过', cls: 'tag-danger' }
  return { text: '未上报', cls: 'tag' }
}

Page({
  data: {
    loading: true,
    error: '',
    forbidden: false,
    submitting: false,
    progressText: '',
    month: monthNow(),
    monthText: monthLabel(monthNow()),
    monthValues: monthOptions(),
    monthRange: monthOptions().map((m) => monthLabel(m)),
    monthIndex: 0,
    town: '',
    rows: [] as InspectRow[],
    total: 0,
    done: 0,
    untrained: 0,
  },

  onLoad(options: any) {
    const session = requireSession()
    if (!session) return
    if (!isManager(session)) {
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
    this.load()
  },

  async load() {
    this.setData({ loading: true, error: '' })
    const res = await apiPost<any>('/api/mobile/training/inspect/candidates', { month: this.data.month })
    if (!res.ok) {
      this.setData({ loading: false, error: res.message || '驾驶员名单加载失败' })
      return
    }
    const body = res.body || {}
    const rows: InspectRow[] = (Array.isArray(body.candidates) ? body.candidates : []).map((c: any) => {
      const status = String(c.status || 'untrained')
      const s = statusOf(status)
      return {
        code: String(c.code || ''),
        name: String(c.name || ''),
        dept: String(c.dept || ''),
        status,
        statusText: s.text,
        statusCls: s.cls,
        recordId: String(c.recordId || ''),
        rejectReason: String(c.rejectReason || ''),
        state: '',
        reason: '',
        signPhotos: [],
        scenePhotos: [],
      }
    })
    this.setData({
      loading: false,
      rows,
      total: Number(body.total || rows.length),
      done: Number(body.done || 0),
      untrained: Number(body.untrained || rows.length),
      town: String(body.town || ''),
    })
  },

  retry() {
    this.load()
  },

  onMonthChange(e: any) {
    const index = Number((e.detail && e.detail.value) || 0)
    const month = this.data.monthValues[index]
    if (!month || month === this.data.month) return
    this.setData({ month, monthText: monthLabel(month), monthIndex: index })
    this.load()
  },

  onState(e: any) {
    const index = Number(e.currentTarget.dataset.index)
    const state = String(e.currentTarget.dataset.state || '')
    this.setData({ ['rows[' + index + '].state']: state })
  },

  onReason(e: any) {
    const index = Number(e.currentTarget.dataset.index)
    this.setData({ ['rows[' + index + '].reason']: String(e.detail.value || '').slice(0, 100) })
  },

  onPhotos(e: any) {
    const index = Number(e.currentTarget.dataset.index)
    const slot = String(e.currentTarget.dataset.slot || '')
    const photos = (e.detail && e.detail.photos) || []
    this.setData({ ['rows[' + index + '].' + (slot === 'sign' ? 'signPhotos' : 'scenePhotos')]: photos })
  },

  submitAll() {
    if (this.data.submitting) return
    const rows = this.data.rows
    const targets: number[] = []
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]
      if (r.status === 'pending' || r.status === 'approved') continue
      if (!r.state) continue
      if (r.state === '本月无三检表') {
        if (!r.reason.trim()) {
          toast('「' + r.name + '」请填写本月无三检表原因')
          return
        }
      } else {
        if (r.signPhotos.length !== 1 || !r.signPhotos[0].token) {
          toast('「' + r.name + '」请上传 1 张三检表照片')
          return
        }
        if (!hasToken(r.scenePhotos)) {
          toast('「' + r.name + '」请至少上传 1 张现场检查照片')
          return
        }
        if (r.scenePhotos.some((p) => !p.token)) {
          toast('「' + r.name + '」照片还在上传，请稍候')
          return
        }
      }
      targets.push(i)
    }
    if (!targets.length) {
      toast('请至少选择一位驾驶员的检查结果')
      return
    }
    wx.showModal({
      title: '批量提交',
      content: '本次将提交 ' + targets.length + ' 位驾驶员的三检表，确认提交？',
      success: (r) => {
        if (!r.confirm) return
        this.doSubmit(targets)
      },
    })
  },

  async doSubmit(targets: number[]) {
    this.setData({ submitting: true, progressText: '正在提交 0/' + targets.length })
    let okCount = 0
    for (let k = 0; k < targets.length; k++) {
      const index = targets[k]
      this.setData({ progressText: '正在提交 ' + (k + 1) + '/' + targets.length })
      const row = this.data.rows[index]
      const res = await apiPost<any>('/api/mobile/training/submit', {
        month: this.data.month,
        client_request_id: newClientRequestId(),
        items: [
          {
            category: '三检表',
            state: row.state === '本月无三检表' ? '本月无此类培训' : '已上传',
            reason: row.state === '本月无三检表' ? row.reason.trim() : '',
            trainDate: '',
            signTokens: tokensOf(row.signPhotos),
            sceneTokens: tokensOf(row.scenePhotos),
            originRecordId: row.status === 'rejected' ? row.recordId : '',
            empCode: row.code,
            empName: row.name,
          },
        ],
      })
      if (!res.ok) {
        this.setData({ submitting: false, progressText: '' })
        toast(res.message || '「' + row.name + '」提交失败')
        if (okCount > 0) this.load()
        return
      }
      okCount++
      const s = statusOf('pending')
      this.setData({
        ['rows[' + index + '].status']: 'pending',
        ['rows[' + index + '].statusText']: s.text,
        ['rows[' + index + '].statusCls']: s.cls,
        ['rows[' + index + '].recordId']: '',
      })
    }
    this.setData({
      submitting: false,
      progressText: '',
      done: this.data.done + okCount,
      untrained: Math.max(0, this.data.untrained - okCount),
    })
    wx.showToast({ title: '已提交 ' + okCount + ' 人', icon: 'success' })
  },
})
