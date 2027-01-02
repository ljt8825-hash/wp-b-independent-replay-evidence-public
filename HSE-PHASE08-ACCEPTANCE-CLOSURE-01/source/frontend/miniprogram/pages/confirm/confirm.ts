import { apiPost } from '../../utils/api'
import { requireSession, getSession } from '../../utils/session'
import { loadCheckDraft, clearCheckDraft, saveCheckDraft, newClientRequestId, CheckPerson } from '../../utils/checkDraft'
import { addPending } from '../../utils/pendingRectify'

Page({
  data: {
    photos: [] as { path: string; token: string }[],
    violation: '',
    person: null as CheckPerson | null,
    grid: '',
    submitting: false,
  },

  onShow() {
    if (!requireSession()) return
    const draft = loadCheckDraft()
    if (!draft.violation || !draft.person) {
      wx.showToast({ title: '流程已失效，请重新巡查', icon: 'none' })
      setTimeout(() => wx.navigateBack(), 800)
      return
    }
    this.setData({
      photos: draft.photos,
      violation: draft.violation,
      person: draft.person,
      grid: draft.grid,
    })
  },

  onCall() {
    const person = this.data.person
    const tel = String((person && person.tel) || '').replace(/[^\d]/g, '')
    if (!tel) {
      wx.showToast({ title: '该人员未登记电话', icon: 'none' })
      return
    }
    wx.makePhoneCall({ phoneNumber: tel })
  },

  async submit(later: boolean) {
    if (this.data.submitting) return
    const session = getSession()
    if (!session) return
    const draft = loadCheckDraft()
    const person = draft.person
    if (!person) return

    const role = String(session.employee.role || '')
    const isDispatchRole = role === '公司管理' || role === '经理'
    const body = {
      inspection_time: draft.inspectionTime,
      grid: draft.grid,
      problem_type: '三违',
      description: draft.violation + '（' + person.name + (person.team ? '·' + person.team : '') + '）',
      is_violation: '是',
      violation_desc: draft.violation,
      violation_people: person.name,
      violation_sex: person.sex,
      violation_age: person.age,
      violation_job: person.job,
      client_request_id: newClientRequestId(),
      source: isDispatchRole ? '派发' : '上报',
      photo_taken: draft.photos.length > 0,
      photo_tokens: draft.photos.map((p) => p.token).filter(Boolean),
    }

    this.setData({ submitting: true })
    wx.showLoading({ title: later ? '保存中' : '提交中', mask: true })
    const res = await apiPost<any>('/api/mobile/patrol/submit', body)
    wx.hideLoading()
    this.setData({ submitting: false })

    if (!res.ok) {
      wx.showToast({ title: res.message || '提交失败', icon: 'none', duration: 2600 })
      return
    }

    const recordId = String((res.body.recordIds && res.body.recordIds[0]) || '')
    if (!recordId) {
      wx.showToast({ title: '未取得记录编号，请到台账查看', icon: 'none' })
      return
    }

    if (later) {
      addPending({
        recordId,
        violation: draft.violation,
        personName: person.name,
        grid: draft.grid,
        time: draft.inspectionTime,
      })
      clearCheckDraft()
      wx.redirectTo({
        url: '/pages/done/done?title=' + encodeURIComponent('记录已保存') + '&id=' + encodeURIComponent(recordId) + '&later=1',
      })
      return
    }

    saveCheckDraft({ grid: draft.grid })
    wx.redirectTo({
      url: '/pages/rectify/rectify?rid=' + encodeURIComponent(recordId) + '&src=self&from=' + encodeURIComponent(draft.violation),
    })
  },

  onNow() {
    this.submit(false)
  },

  onLater() {
    this.submit(true)
  },
})
