import { apiGet } from '../../utils/api'
import { requireSession } from '../../utils/session'
import { saveCheckDraft, CheckPerson } from '../../utils/checkDraft'

interface OrgPerson {
  name: string
  department?: string
  position?: string
  gridLevel?: string
  grade?: string
  phone?: string
}

interface PersonRow {
  name: string
  meta: string
  grade: string
  id: string
  tel: string
  department: string
  position: string
  sex: string
  age: string
}

function toRow(p: OrgPerson): PersonRow {
  const meta = [p.position || p.grade, p.department, p.phone ? String(p.phone).replace(/(\d{3})\d{4}(\d{4})/, '$1****$2') : '']
    .filter(Boolean)
    .join('　·　')
  return {
    name: p.name,
    meta,
    grade: String(p.grade || ''),
    id: String(p.phone || ''),
    tel: String(p.phone || ''),
    department: String(p.department || ''),
    position: String(p.position || ''),
    sex: '',
    age: '',
  }
}

Page({
  data: {
    mode: 'crew',
    view: 'people',
    people: [] as PersonRow[],
    towns: [] as PersonRow[],
    townPeople: [] as PersonRow[],
    townName: '',
    currentUnder: '',
    title: '选择违章人员',
    keyword: '',
    searching: false,
    results: [] as PersonRow[],
    loading: true,
    error: '',
  },

  onLoad(options: any) {
    if (!requireSession()) return
    const mode = String(options.mode || 'crew')
    const titles: Record<string, string> = {
      crew: '选择违章人员',
      admin: '选择下属人员',
      co: '选择责任单位与人员',
    }
    this.setData({ mode, title: titles[mode] || '选择人员', view: mode === 'co' ? 'towns' : 'people' })
    this.loadRoot()
  },

  async loadRoot() {
    this.setData({ loading: true, error: '', currentUnder: '' })
    const res = await apiGet<any>('/api/mobile/org/subordinates')
    if (!res.ok) {
      this.setData({ loading: false, error: res.message || '组织信息加载失败' })
      return
    }
    const body = res.body || {}
    if (body.code === 'AMBIGUOUS_SELF') {
      this.setData({ loading: false, error: body.message || '台账姓名不唯一，无法解析下级' })
      return
    }
    const flat: OrgPerson[] = []
      .concat(body.admins || [], body.managers || [], body.others || []) as OrgPerson[]
    const towns: PersonRow[] = (body.towns || []).map((t: any) => ({
      name: String(t.town || ''),
      meta: '负责人 ' + String((t.manager && t.manager.name) || '—') + '　·　' + String(t.peopleCount || 0) + ' 人',
      grade: '',
      id: '',
      tel: '',
      department: String(t.department || ''),
      position: '',
      sex: '',
      age: '',
    }))
    this.setData({
      loading: false,
      people: flat.map(toRow),
      towns,
      view: this.data.mode === 'co' ? 'towns' : 'people',
      error: this.data.mode === 'co' ? '' : flat.length ? '' : '没有可选择的直属下级',
    })
  },

  async loadUnder(e: any) {
    const name = String(e.currentTarget.dataset.name || '')
    if (!name) return
    wx.showLoading({ title: '加载下级', mask: true })
    const res = await apiGet<any>('/api/mobile/org/subordinates?under=' + encodeURIComponent(name))
    wx.hideLoading()
    if (!res.ok) {
      wx.showToast({ title: res.message || '加载失败', icon: 'none' })
      return
    }
    const body = res.body || {}
    const flat: OrgPerson[] = []
      .concat(body.admins || [], body.managers || [], body.others || []) as OrgPerson[]
    if (!flat.length) {
      wx.showToast({ title: '该人员没有下级', icon: 'none' })
      return
    }
    this.setData({ view: 'people', currentUnder: name, people: flat.map(toRow), error: '' })
  },

  async openTown(e: any) {
    const town = String(e.currentTarget.dataset.name || '')
    const found = this.data.towns.find((t) => t.name === town)
    if (!found) return
    const res = await apiGet<any>('/api/mobile/org/subordinates')
    if (!res.ok) {
      wx.showToast({ title: res.message || '加载失败', icon: 'none' })
      return
    }
    const raw = ((res.body && res.body.towns) || []).find((t: any) => t.town === town) || {}
    const flat: OrgPerson[] = []
      .concat(raw.admins || [], raw.managers || [], raw.others || []) as OrgPerson[]
    this.setData({
      view: 'townPeople',
      townName: town,
      townPeople: flat.map(toRow),
      error: flat.length ? '' : '该单位暂无登记人员，可用姓名搜索',
    })
  },

  backToRoot() {
    this.setData({ view: this.data.mode === 'co' ? 'towns' : 'people', currentUnder: '', error: '' })
  },

  backToTowns() {
    this.setData({ view: 'towns', error: '' })
  },

  onKeyword(e: any) {
    this.setData({ keyword: e.detail.value })
  },

  async onSearch() {
    const q = String(this.data.keyword || '').trim()
    if (!q) {
      this.setData({ results: [] })
      return
    }
    this.setData({ searching: true })
    const res = await apiGet<any>('/api/mobile/roster?q=' + encodeURIComponent(q) + '&limit=50')
    this.setData({ searching: false })
    if (!res.ok) {
      wx.showToast({ title: res.message || '搜索失败', icon: 'none' })
      return
    }
    const items: any[] = (res.body && res.body.items) || []
    this.setData({
      results: items.map((r) => ({
        name: String(r.name || ''),
        meta: [r.job, r.area || r.dept].filter(Boolean).join('　·　'),
        grade: '',
        id: String(r.code || r.phone || ''),
        tel: String(r.phone || ''),
        department: String(r.dept || r.area || ''),
        position: String(r.job || ''),
        sex: String(r.sex || ''),
        age: String(r.age || ''),
      })),
    })
  },

  onPick(e: any) {
    const idx = Number(e.currentTarget.dataset.index)
    const scope = String(e.currentTarget.dataset.scope || 'people')
    const list: PersonRow[] =
      scope === 'results' ? this.data.results : scope === 'town' ? this.data.townPeople : this.data.people
    const row = list[idx]
    if (!row) return
    if (!row.id) {
      wx.showToast({ title: '该人员缺少工号/手机号，无法派发', icon: 'none' })
      return
    }
    const person: CheckPerson = {
      id: row.id,
      name: row.name,
      job: row.position,
      team: row.department,
      area: row.department,
      tel: row.tel,
      sex: row.sex,
      age: row.age,
      grade: row.grade,
    }
    saveCheckDraft({ person })
    wx.navigateTo({ url: '/pages/confirm/confirm' })
  },
})
