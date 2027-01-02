/**
 * 安全培训模块公共口径：与 worker/training.js 的角色、乡镇、类别判定保持一致。
 * 纯函数，无任何副作用；页面只引用这里，避免各页各写一套。
 */
import { Session } from '../../utils/session'

export interface PhotoItem {
  path: string
  token: string
}

export interface WeekRange {
  label: string
  range: string
}

export interface TrainRecordLite {
  kind?: string
  category?: string
  month?: string
  note?: string
  trainDate?: string
  empName?: string
}

export const ADMIN_CAT = '月度培训'
export const WEEKLY_CAT = '周例会'
export const INSPECT_CAT = '三检表'
export const DAILY_L1 = ['管理员培训', '转运站培训', '驾驶员培训', '其他人员培训']
export const TOWNS_NO_TRANSFER = ['津城街道', '宁城街道']
export const ONBOARD_SLOTS = [
  { key: 'duty', label: '目标责任书' },
  { key: 'companyExam', label: '公司级试卷' },
  { key: 'deptExam', label: '部门级试卷' },
  { key: 'teamExam', label: '班组级试卷' },
  { key: 'threeViol', label: '三级安全教育培训登记卡' },
  { key: 'induction', label: '入职培训照片' },
]

export function pad2(n: number): string {
  return n < 10 ? '0' + n : String(n)
}

export function monthNow(): string {
  const d = new Date()
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1)
}

export function shiftMonth(month: string, delta: number): string {
  const s = /^\d{4}-\d{2}$/.test(String(month || '')) ? String(month) : monthNow()
  const y = Number(s.slice(0, 4))
  const m = Number(s.slice(5, 7))
  const d = new Date(y, m - 1 + delta, 1)
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1)
}

export function monthLabel(month: string): string {
  const s = String(month || '')
  if (!/^\d{4}-\d{2}$/.test(s)) return s || '—'
  return s.slice(0, 4) + '年' + Number(s.slice(5, 7)) + '月'
}

/** 近 12 个月（含当月），从新到旧 */
export function monthOptions(): string[] {
  const out: string[] = []
  for (let i = 0; i < 12; i++) out.push(shiftMonth(monthNow(), -i))
  return out
}

/** 与后端 townOf 同口径：去掉「片区 / 一班…」后缀 */
export function townOf(department: string): string {
  return String(department || '')
    .replace(/(片区|[\d一二三四五六七八九十百]+班)$/u, '')
    .trim()
}

function deptOf(session: Session): string {
  return String((session.employee && session.employee.department) || '').trim()
}

function roleOf(session: Session): string {
  return String((session.employee && session.employee.role) || '')
}

/** 审核门：部门=安环管理部 且 角色 ∈ {管理员, 公司管理} */
export function isAuditor(session: Session): boolean {
  return deptOf(session) === '安环管理部' && ['管理员', '公司管理'].indexOf(roleOf(session)) >= 0
}

/** 提交门：角色 ∈ {经理, 管理员}，非审核员，且部门可解析出乡镇/作业中心 */
export function isSubmitter(session: Session): boolean {
  const role = roleOf(session)
  if (['经理', '管理员'].indexOf(role) < 0 || isAuditor(session)) return false
  return /(镇|乡|街道|公园|作业中心)$/u.test(townOf(deptOf(session)))
}

export function isManager(session: Session): boolean {
  return roleOf(session) === '经理'
}

export function roleText(session: Session): string {
  const role = roleOf(session)
  if (role === '经理') return '乡镇主管'
  return role || '—'
}

export function hasTransferStation(town: string): boolean {
  return TOWNS_NO_TRANSFER.indexOf(String(town || '')) < 0
}

/** 审核状态 → 全局 tag 类名 */
export function statusClass(status: string): string {
  if (status === '待审核') return 'tag-warn'
  if (status === '已通过') return 'tag-ok'
  if (status === '未通过') return 'tag-danger'
  return 'tag'
}

/** 记录展示标题（日常 / 周例会 / 三检表 / 入职） */
export function recordTitle(rec: TrainRecordLite): string {
  if (String(rec.kind) === 'onboard') return '新员工入职培训-' + (rec.empName || '—')
  const cat = String(rec.category || '')
  let title = cat || '培训记录'
  if (cat === ADMIN_CAT || cat === '保洁员培训') {
    const m = /^\d{4}-(\d{2})$/.exec(String(rec.month || ''))
    title = (m ? Number(m[1]) + '月份' : '') + ADMIN_CAT
  } else if (cat === INSPECT_CAT) {
    const hit = /驾驶员：([^（(]+)/.exec(String(rec.note || ''))
    title = INSPECT_CAT + (hit ? '-' + hit[1].trim() : '')
  }
  if (cat === WEEKLY_CAT) {
    const week = weekLabelFromDate(String(rec.trainDate || ''))
    if (week) title += ' · ' + week
  }
  return title
}

/** 周例会周次：周一至周日，第 1 周从当月第一个周一起 */
export function weeksOfMonth(month: string): WeekRange[] {
  const s = /^\d{4}-\d{2}$/.test(String(month || '')) ? String(month) : monthNow()
  const y = Number(s.slice(0, 4))
  const m = Number(s.slice(5, 7))
  const last = new Date(y, m, 0).getDate()
  const firstDow = new Date(y, m - 1, 1).getDay()
  const firstMon = 1 + ((8 - firstDow) % 7)
  const out: WeekRange[] = []
  let n = 0
  for (let d = firstMon; d <= last; d += 7) {
    n++
    const end = new Date(y, m - 1, d + 6)
    const em = end.getMonth() + 1
    const ed = end.getDate()
    const ey = end.getFullYear()
    const cross = em !== m
    const startText = s + '-' + pad2(d)
    const endText = ey + '-' + pad2(em) + '-' + pad2(ed)
    out.push({
      label: '第' + n + '周（' + d + '日-' + (cross ? em + '月' : '') + ed + '日）',
      range: startText + '~' + endText,
    })
  }
  return out
}

export function weekLabelFromDate(trainDate: string): string {
  const s = String(trainDate || '')
  const hit = weeksOfMonth(s.slice(0, 7)).filter((w) => w.range === s)[0]
  if (hit) return hit.label
  const md = /^(\d{4})-(\d{2})-(\d{2})~(\d{4})-(\d{2})-(\d{2})$/.exec(s)
  if (!md) return ''
  const sm = Number(md[2])
  const sd = Number(md[3])
  const em = Number(md[5])
  const ed = Number(md[6])
  return '（' + sd + '日-' + (em !== sm ? em + '月' : '') + ed + '日）'
}

export function shortTime(v: string): string {
  return String(v || '').replace('T', ' ')
}

export function tokensOf(photos: PhotoItem[]): string[] {
  return (photos || []).map((p) => p.token).filter(Boolean)
}

export function hasToken(photos: PhotoItem[]): boolean {
  return (photos || []).some((p) => !!p.token)
}
