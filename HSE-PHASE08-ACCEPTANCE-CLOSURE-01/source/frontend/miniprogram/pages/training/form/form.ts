import { apiPost } from '../../../utils/api'
import { newClientRequestId } from '../../../utils/format'
import { requireSession } from '../../../utils/session'
import {
  ADMIN_CAT,
  DAILY_L1,
  INSPECT_CAT,
  PhotoItem,
  WEEKLY_CAT,
  WeekRange,
  hasToken,
  hasTransferStation,
  isAuditor,
  isManager,
  isSubmitter,
  monthLabel,
  monthNow,
  monthOptions,
  tokensOf,
  townOf,
  weeksOfMonth,
} from '../training-util'

interface FormItem {
  key: string
  category: string
  label: string
  optional: boolean
  state: string
  reason: string
  trainDate: string
  signPhotos: PhotoItem[]
  scenePhotos: PhotoItem[]
  signMax: number
  sceneMax: number
  signLabel: string
  sceneLabel: string
  signTips: string
  sceneTips: string
}

interface WeekForm {
  state: string
  reason: string
  signPhotos: PhotoItem[]
  scenePhotos: PhotoItem[]
}

function toast(title: string) {
  wx.showToast({ title, icon: 'none', duration: 2600 })
}

Page({
  data: {
    loading: true,
    forbidden: false,
    error: '',
    submitting: false,
    month: monthNow(),
    monthText: monthLabel(monthNow()),
    monthValues: monthOptions(),
    monthRange: monthOptions().map((m) => monthLabel(m)),
    monthIndex: 0,
    monthLocked: false,
    manager: false,
    resubmit: false,
    tab: 'daily',
    items: [] as FormItem[],
    weeks: [] as WeekRange[],
    weekIndex: 0,
    week: { state: '', reason: '', signPhotos: [], scenePhotos: [] } as WeekForm,
    extra: { people: '', count: '', place: '', content: '' },
    originRecordId: '',
    originalNote: '',
    inspectOnly: false,
  },

  onLoad(options: any) {
    const session = requireSession()
    if (!session) return
    if (isAuditor(session) || !isSubmitter(session)) {
      this.setData({ loading: false, forbidden: true })
      return
    }
    const manager = isManager(session)
    const months = monthOptions()
    const fromQuery = String((options && options.month) || '')
    const month = /^\d{4}-\d{2}$/.test(fromQuery) ? fromQuery : months[0]
    if (months.indexOf(month) < 0) months.unshift(month)
    const resubmit = !!(options && options.id)
    const originRecordId = resubmit ? String(options.id) : ''
    this.setData({
      manager,
      month,
      monthText: monthLabel(month),
      monthValues: months,
      monthRange: months.map((m) => monthLabel(m)),
      monthIndex: months.indexOf(month),
      resubmit,
      monthLocked: resubmit,
      originRecordId,
      weeks: weeksOfMonth(month),
      loading: resubmit,
    })
    if (resubmit) {
      this.loadRecord(originRecordId, month)
    } else {
      this.setData({ items: this.buildItems(manager, townOf(session.employee.department)), loading: false })
    }
  },

  buildItems(manager: boolean, town: string): FormItem[] {
    const cats = manager
      ? DAILY_L1.filter((c) => c !== '转运站培训' || hasTransferStation(town))
      : [ADMIN_CAT]
    return cats.map((c) => this.makeItem(c))
  },

  makeItem(category: string): FormItem {
    const optional = category === '其他人员培训'
    return {
      key: category,
      category,
      label: category,
      optional,
      state: '',
      reason: '',
      trainDate: '',
      signPhotos: [],
      scenePhotos: [],
      signMax: 3,
      sceneMax: 5,
      signLabel: '签到表照片',
      sceneLabel: '现场培训照片',
      signTips: optional ? '选填，最多 3 张' : '必填，1~3 张（每页签到表一张）',
      sceneTips: optional ? '选填，最多 5 张' : '必填，1~5 张',
    }
  },

  async loadRecord(recordId: string, month: string) {
    const res = await apiPost<any>('/api/mobile/training/detail', { kind: 'daily', recordId })
    if (!res.ok) {
      this.setData({ loading: false, error: res.message || '记录加载失败，无法重传' })
      return
    }
    const rec = res.body.record || {}
    const category = String(rec.category === '保洁员培训' ? ADMIN_CAT : rec.category || '')
    if (category === INSPECT_CAT) {
      this.setData({
        loading: false,
        inspectOnly: true,
        error: '三检表需按驾驶员逐人重传，请到「三检表」页面操作',
      })
      return
    }
    const nextMonth = String(rec.month || month)
    const months = monthOptions()
    if (months.indexOf(nextMonth) < 0) months.unshift(nextMonth)
    if (category === WEEKLY_CAT) {
      const weeks = weeksOfMonth(nextMonth)
      const idx = Math.max(0, weeks.map((w) => w.range).indexOf(String(rec.trainDate || '')))
      this.setData({
        loading: false,
        month: nextMonth,
        monthText: monthLabel(nextMonth),
        monthValues: months,
        monthRange: months.map((m) => monthLabel(m)),
        monthIndex: months.indexOf(nextMonth),
        weeks,
        weekIndex: idx,
        tab: 'weekly',
        originalNote: String(rec.note || ''),
        week: {
          state: String(rec.state || ''),
          reason: String(rec.noReason || ''),
          signPhotos: [],
          scenePhotos: [],
        },
      })
      return
    }
    const item = this.makeItem(category)
    item.state = String(rec.state || '')
    item.reason = String(rec.noReason || '')
    item.trainDate = String(rec.trainDate || '')
    this.setData({
      loading: false,
      month: nextMonth,
      monthText: monthLabel(nextMonth),
      monthValues: months,
      monthRange: months.map((m) => monthLabel(m)),
      monthIndex: months.indexOf(nextMonth),
      items: [item],
      originalNote: String(rec.note || ''),
    })
  },

  retry() {
    this.setData({ error: '' })
    if (this.data.resubmit) {
      this.setData({ loading: true })
      this.loadRecord(this.data.originRecordId, this.data.month)
    } else {
      this.setData({ loading: false })
    }
  },

  goInspect() {
    wx.navigateTo({
      url: '/pages/training/inspect/inspect?month=' + encodeURIComponent(this.data.month),
    })
  },

  onTab(e: any) {
    const tab = String(e.currentTarget.dataset.tab || '')
    if (!tab || tab === this.data.tab) return
    this.setData({ tab })
  },

  onMonthChange(e: any) {
    if (this.data.monthLocked) return
    const index = Number((e.detail && e.detail.value) || 0)
    const month = this.data.monthValues[index]
    if (!month || month === this.data.month) return
    this.setData({
      month,
      monthText: monthLabel(month),
      monthIndex: index,
      weeks: weeksOfMonth(month),
      weekIndex: 0,
      week: { state: '', reason: '', signPhotos: [], scenePhotos: [] },
    })
  },

  onItemState(e: any) {
    const index = Number(e.currentTarget.dataset.index)
    const state = String(e.currentTarget.dataset.state || '')
    this.setData({ ['items[' + index + '].state']: state })
  },

  onItemReason(e: any) {
    const index = Number(e.currentTarget.dataset.index)
    this.setData({ ['items[' + index + '].reason']: String(e.detail.value || '').slice(0, 100) })
  },

  onItemDate(e: any) {
    const index = Number(e.currentTarget.dataset.index)
    this.setData({ ['items[' + index + '].trainDate']: String(e.detail.value || '') })
  },

  onItemPhotos(e: any) {
    const index = Number(e.currentTarget.dataset.index)
    const slot = String(e.currentTarget.dataset.slot || '')
    const photos = (e.detail && e.detail.photos) || []
    const key = slot === 'sign' ? 'signPhotos' : 'scenePhotos'
    this.setData({ ['items[' + index + '].' + key]: photos })
  },

  onWeekState(e: any) {
    this.setData({ 'week.state': String(e.currentTarget.dataset.state || '') })
  },

  onWeekReason(e: any) {
    this.setData({ 'week.reason': String(e.detail.value || '').slice(0, 100) })
  },

  onWeekPhotos(e: any) {
    const slot = String(e.currentTarget.dataset.slot || '')
    const photos = (e.detail && e.detail.photos) || []
    this.setData({ [slot === 'sign' ? 'week.signPhotos' : 'week.scenePhotos']: photos })
  },

  onWeekChange(e: any) {
    if (this.data.monthLocked) return
    this.setData({ weekIndex: Number((e.detail && e.detail.value) || 0) })
  },

  onExtra(e: any) {
    const key = String(e.currentTarget.dataset.key || '')
    if (!key) return
    this.setData({ ['extra.' + key]: String(e.detail.value || '') })
  },

  collectNote(): string {
    const e = this.data.extra
    const parts: string[] = []
    if (e.people.trim()) parts.push('参训对象：' + e.people.trim())
    if (e.count.trim()) parts.push('参训人数：' + e.count.trim())
    if (e.place.trim()) parts.push('培训地点：' + e.place.trim())
    if (e.content.trim()) parts.push('培训内容：' + e.content.trim())
    return parts.join('；').slice(0, 200)
  },

  hasUploading(): boolean {
    const all: PhotoItem[] = []
    this.data.items.forEach((it) => {
      all.push.apply(all, it.signPhotos)
      all.push.apply(all, it.scenePhotos)
    })
    ;[this.data.week.signPhotos, this.data.week.scenePhotos].forEach((list) => all.push.apply(all, list))
    return all.some((p) => !p.token)
  },

  async submit() {
    if (this.data.submitting) return
    if (this.hasUploading()) {
      toast('照片还在上传，请稍候再提交')
      return
    }
    const month = this.data.month
    const note = this.data.resubmit ? this.data.originalNote : this.collectNote()
    const payload: any = {
      month,
      client_request_id: newClientRequestId(),
      note,
      items: [],
    }

    if (this.data.tab === 'weekly') {
      const w = this.data.week
      const range = (this.data.weeks[this.data.weekIndex] || { range: '' }).range
      if (!w.state) {
        toast('请选择「已上传」或「本周未开例会」')
        return
      }
      if (w.state === '本周未开例会') {
        if (!w.reason.trim()) {
          toast('请填写本周未开例会的原因')
          return
        }
      } else if (!hasToken(w.scenePhotos)) {
        toast('请至少上传 1 张「现场会议照片」')
        return
      }
      payload.items = [
        {
          category: WEEKLY_CAT,
          state: w.state,
          reason: w.state === '本周未开例会' ? w.reason.trim() : '',
          trainDate: range,
          signTokens: tokensOf(w.signPhotos),
          sceneTokens: tokensOf(w.scenePhotos),
          originRecordId: this.data.originRecordId,
        },
      ]
    } else {
      const items: any[] = []
      for (const it of this.data.items) {
        if (!it.state) {
          if (it.optional) continue
          toast('「' + it.label + '」请选择「已上传」或「本月无此类培训」')
          return
        }
        if (it.state === '本月无此类培训') {
          if (!it.reason.trim()) {
            toast('「' + it.label + '」请填写未开展原因')
            return
          }
        } else {
          if (it.category !== '其他人员培训' && !hasToken(it.signPhotos)) {
            toast('「' + it.label + '」请至少上传 1 张签到表照片')
            return
          }
          if (it.category !== '其他人员培训' && !hasToken(it.scenePhotos)) {
            toast('「' + it.label + '」请至少上传 1 张现场培训照片')
            return
          }
        }
        items.push({
          category: it.category,
          state: it.state,
          reason: it.state === '本月无此类培训' ? it.reason.trim() : '',
          trainDate: it.state === '已上传' ? it.trainDate : '',
          signTokens: tokensOf(it.signPhotos),
          sceneTokens: tokensOf(it.scenePhotos),
          originRecordId: this.data.originRecordId,
        })
      }
      if (!items.length) {
        toast('请至少填写一类培训')
        return
      }
      payload.items = items
    }

    this.setData({ submitting: true })
    wx.showLoading({ title: '正在提交', mask: true })
    const res = await apiPost<any>('/api/mobile/training/submit', payload)
    wx.hideLoading()
    this.setData({ submitting: false })
    if (!res.ok) {
      toast(res.message || '提交失败，请稍后重试')
      return
    }
    const body = res.body || {}
    this.setData({ items: [], week: { state: '', reason: '', signPhotos: [], scenePhotos: [] } })
    wx.navigateTo({
      url:
        '/pages/done/done?title=' +
        encodeURIComponent(body.deduplicated ? '该批次已提交过' : '培训已提交') +
        '&id=' +
        encodeURIComponent(String(body.batchNo || '')),
    })
  },
})
