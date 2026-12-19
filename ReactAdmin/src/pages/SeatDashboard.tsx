/**
 * 桌位儀表板（2026-12-19 業主，只給管理員）：看經營狀況——哪個時段最滿、客人平均坐多久、超時多不多。
 * 資料來自桌位控管的入座紀錄（API /api/admin/seat-dashboard，計算都在後端）。
 *
 * ⭐ 電腦、手機都要能看：數字卡電腦一排 4 張、手機 2 張；圖表電腦兩欄、手機一欄；熱度圖可左右滑。
 * ⭐ 圖表都是單一數列 ⇒ 單一色系（深淺代表多寡），不用類別色；每個格子／長條滑過去有數字，另外都有表格可看。
 * ⭐ 兩種單位不同的數字（組數、停留分鐘）分成兩張圖，不做雙軸。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Button, Card, Col, DatePicker, Empty, Grid, Row, Segmented, Spin, Statistic, Table, Tag, Tooltip, Typography, message } from 'antd'
import { CloudDownloadOutlined, ReloadOutlined } from '@ant-design/icons'
import dayjs, { type Dayjs } from 'dayjs'
import { api, ApiError } from '../api'
import { downloadBlob, EXPORT_FONT } from './Books'

interface Daily { date: string; weekday: number; closed: boolean; holiday: string | null; groups: number; guests: number; avgStay: number; overtime: number; utilization: number; peak: number; fullTimes: number }
interface PlanRow { plan: string; groups: number; guests: number; avgStay: number; overtime: number; avgOvertime: number; timed: boolean }
interface TableUse { no: number; active: boolean; times: number; minutes: number }
interface Row { tableNo: number; linkedNos: number[]; plan: string; guests: number | null; note: string | null; start: string; end: string | null; stay: number; over: number }
interface Dash {
  now: string; from: string; to: string
  hours: { open: string; close: string; closedWeekdays: number[] }
  live: { busyTables: number; totalTables: number; groupsNow: number; guestsNow: number; todayGroups: number; todayGuests: number; todayPeak: number; todayFullTimes: number; todayClosed: boolean }
  summary: { groups: number; guests: number; guestsFilled: number; avgStay: number; overtime: number; overtimeRate: number; avgOvertime: number; utilization: number; openDays: number }
  heat: { slots: string[]; rows: { weekday: number; values: (number | null)[] }[] }
  daily: Daily[]; plans: PlanRow[]; tables: TableUse[]; rows: Row[]
}

const WD = ['日', '一', '二', '三', '四', '五', '六']
const mins = (m: number) => (m >= 60 ? `${Math.floor(m / 60)} 小時${m % 60 ? ` ${Math.round(m % 60)} 分` : ''}` : `${Math.round(m)} 分`)

// 單一色系（橘，跟後台主色同一系）：0＝最淡，1＝最深。文字顏色依底色深淺換，維持對比
const RAMP = ['#fff7ed', '#ffedd5', '#fed7aa', '#fdba74', '#fb923c', '#f97316', '#ea580c', '#c2410c', '#9a3412']
const shade = (r: number) => RAMP[Math.max(0, Math.min(RAMP.length - 1, Math.round(r * (RAMP.length - 1))))]
const inkOn = (r: number) => (r > 0.55 ? '#ffffff' : '#3f3f46')
const BAR = '#ea580c'

type RangeKey = '7' | '30' | 'month' | 'custom'

export default function SeatDashboard() {
  const narrow = !Grid.useBreakpoint().md
  const [range, setRange] = useState<RangeKey>('7')
  const [custom, setCustom] = useState<[Dayjs, Dayjs]>([dayjs().subtract(6, 'day'), dayjs()])
  const [data, setData] = useState<Dash | null>(null)
  const [loading, setLoading] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  const span = useMemo((): [Dayjs, Dayjs] => {
    const today = dayjs()
    if (range === '7') return [today.subtract(6, 'day'), today]
    if (range === '30') return [today.subtract(29, 'day'), today]
    if (range === 'month') return [today.startOf('month'), today]
    return custom
  }, [range, custom])

  const load = useCallback(async () => {
    setLoading(true)
    try {
      setData(await api.get<Dash>(`/api/admin/seat-dashboard?from=${span[0].format('YYYY-MM-DD')}&to=${span[1].format('YYYY-MM-DD')}`))
      setErr(null)
    } catch (e) {
      // ⚠ 失敗時要顯示原因，不然畫面會一直轉圈（2026-12-19 用 staff 實測發現）
      const m = e instanceof ApiError ? e.message : '載入儀表板失敗'
      message.error(m); setErr(m)
    } finally { setLoading(false) }
  }, [span])
  useEffect(() => { load() }, [load])

  const exportXlsx = async () => {
    if (!data) return
    const ExcelJS = (await import('exceljs')).default
    const wb = new ExcelJS.Workbook()
    const sheet = (name: string, header: string[], rows: (string | number | null)[][], widths?: number[]) => {
      const ws = wb.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1 }] })
      ws.addRow(header).font = { name: EXPORT_FONT, bold: true }
      rows.forEach(r => { ws.addRow(r).font = { name: EXPORT_FONT } })
      header.forEach((_, i) => { ws.getColumn(i + 1).width = widths?.[i] ?? 14 })
    }
    const s = data.summary
    sheet('摘要', ['項目', '數值'], [
      ['期間', `${data.from} ～ ${data.to}`], ['營業時間', `${data.hours.open}～${data.hours.close}`], ['營業天數', s.openDays],
      ['入座組數', s.groups], ['來客人數（有填的）', s.guests], ['平均停留（分）', s.avgStay],
      ['超時組數', s.overtime], ['超時比例（%）', s.overtimeRate], ['平均超時（分）', s.avgOvertime], ['平均使用率（%）', s.utilization],
    ], [20, 24])
    sheet('每日', ['日期', '星期', '公休', '組數', '人數', '平均停留（分）', '超時組數', '使用率（%）', '最多同時幾桌', '客滿次數'],
      data.daily.map(d => [d.date, WD[d.weekday], d.closed ? (d.holiday ?? '公休') : '', d.groups, d.guests, d.avgStay, d.overtime, d.closed ? null : d.utilization, d.peak, d.fullTimes]))
    sheet('方案', ['方案', '組數', '人數', '平均停留（分）', '超時組數', '平均超時（分）'],
      data.plans.map(p => [p.plan, p.groups, p.guests, p.avgStay, p.timed ? p.overtime : null, p.timed ? p.avgOvertime : null]), [18])
    sheet('各桌', ['桌號', '使用次數', '總共坐了（分）', '停用'], data.tables.map(t => [t.no, t.times, t.minutes, t.active ? '' : '停用']))
    sheet('熱度（平均幾桌有人）', ['星期', ...data.heat.slots], data.heat.rows.map(r => [`星期${WD[r.weekday]}`, ...r.values]), [10])
    sheet('入座明細', ['桌號', '併桌', '方案', '人數', '入座', '離開', '停留（分）', '超時（分）', '備註'],
      data.rows.map(r => [r.tableNo, r.linkedNos.join('、'), r.plan, r.guests, dayjs(r.start).format('YYYY-MM-DD HH:mm'),
        r.end ? dayjs(r.end).format('YYYY-MM-DD HH:mm') : '還在', r.stay, r.over || null, r.note]), [8, 10, 14, 8, 18, 18, 12, 12, 30])
    const blob = new Blob([await wb.xlsx.writeBuffer()], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })
    downloadBlob(blob, `桌位儀表板_${data.from}_${data.to}.xlsx`)
  }

  const s = data?.summary
  const l = data?.live

  return (
    <div style={{ maxWidth: 1200, margin: '0 auto' }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, marginBottom: 12 }}>
        <Typography.Title level={4} style={{ margin: 0, marginRight: 'auto' }}>桌位儀表板</Typography.Title>
        <Segmented<RangeKey> value={range} onChange={setRange}
          options={[{ value: '7', label: '最近 7 天' }, { value: '30', label: '最近 30 天' }, { value: 'month', label: '本月' }, { value: 'custom', label: '自訂' }]} />
        {range === 'custom' && (
          <DatePicker.RangePicker value={custom} allowClear={false} disabledDate={d => d.isAfter(dayjs(), 'day')}
            onChange={v => v?.[0] && v[1] && setCustom([v[0], v[1]])} />
        )}
        <Button icon={<CloudDownloadOutlined />} disabled={!data} onClick={exportXlsx}>匯出 Excel</Button>
        <Button icon={<ReloadOutlined />} loading={loading} onClick={load} aria-label="重新整理" />
      </div>

      {!data ? (err ? <Empty description={err} /> : <div style={{ textAlign: 'center', padding: 48 }}><Spin /></div>) : (
        <Spin spinning={loading}>
          <Typography.Paragraph type="secondary" style={{ marginBottom: 12 }}>
            {data.from} ～ {data.to}・營業 {data.hours.open}～{data.hours.close}・公休星期{data.hours.closedWeekdays.map(w => WD[w]).join('、') || '（無）'}・營業 {s!.openDays} 天
          </Typography.Paragraph>

          {/* 今天即時 */}
          <Card size="small" title={<>今天即時 {l!.todayClosed && <Tag>今天公休</Tag>}</>} style={{ marginBottom: 12 }}>
            <Row gutter={[12, 12]}>
              <Col xs={12} md={6}><Statistic title="現在有人的桌" value={l!.busyTables} suffix={`/ ${l!.totalTables}`} /></Col>
              <Col xs={12} md={6}><Statistic title="今天入座組數" value={l!.todayGroups} suffix={l!.todayGuests ? `組・${l!.todayGuests} 人` : '組'} /></Col>
              <Col xs={12} md={6}><Statistic title="今天最多同時" value={l!.todayPeak} suffix="桌" /></Col>
              <Col xs={12} md={6}><Statistic title="今天客滿次數" value={l!.todayFullTimes} suffix="次" /></Col>
            </Row>
          </Card>

          {/* 範圍內的數字卡 */}
          <Row gutter={[12, 12]} style={{ marginBottom: 12 }}>
            <Col xs={12} md={6}><Card size="small"><Statistic title="入座組數" value={s!.groups} suffix="組" />
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>來客 {s!.guests} 人（{s!.guestsFilled} 組有填人數）</Typography.Text></Card></Col>
            <Col xs={12} md={6}><Card size="small"><Statistic title="平均停留" value={mins(s!.avgStay)} /></Card></Col>
            <Col xs={12} md={6}><Card size="small"><Statistic title="超時" value={s!.overtime} suffix="組" />
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>佔 {s!.overtimeRate}%・平均超時 {mins(s!.avgOvertime)}（不限時的不算）</Typography.Text></Card></Col>
            <Col xs={12} md={6}><Card size="small"><Statistic title="平均使用率" value={s!.utilization} suffix="%" />
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>營業時間內有人坐的比例</Typography.Text></Card></Col>
          </Row>

          <Row gutter={[12, 12]}>
            <Col xs={24}>
              <Card size="small" title="時段熱度（平均幾桌有人）">
                <Heatmap heat={data.heat} total={l!.totalTables} />
              </Card>
            </Col>
            <Col xs={24} lg={12}>
              <Card size="small" title="每日入座組數">
                <DailyBars daily={data.daily} pick={d => d.groups} unit="組" narrow={narrow} />
              </Card>
            </Col>
            <Col xs={24} lg={12}>
              <Card size="small" title="每日平均停留（分鐘）">
                <DailyBars daily={data.daily} pick={d => d.avgStay} unit="分" narrow={narrow} />
              </Card>
            </Col>
            <Col xs={24} lg={12}>
              <Card size="small" title="方案">
                {data.plans.length === 0 ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="這段期間沒有入座" /> : (
                  <>
                    <HBars items={data.plans.map(p => ({ label: p.plan, value: p.groups, text: `${p.groups} 組` }))} />
                    <Table<PlanRow> rowKey="plan" size="small" pagination={false} style={{ marginTop: 12 }} dataSource={data.plans} scroll={{ x: 420 }}
                      columns={[
                        { title: '方案', dataIndex: 'plan' },
                        { title: '組數', dataIndex: 'groups', width: 60 },
                        { title: '平均停留', dataIndex: 'avgStay', width: 100, render: (v: number) => mins(v) },
                        { title: '超時', key: 'ov', width: 120, render: (_, p) => (p.timed ? `${p.overtime} 組・平均 ${mins(p.avgOvertime)}` : '不限時') },
                      ]} />
                  </>
                )}
              </Card>
            </Col>
            <Col xs={24} lg={12}>
              <Card size="small" title="各桌使用次數">
                <HBars items={data.tables.map(t => ({ label: `${t.no} 號${t.active ? '' : '（停用）'}`, value: t.times, text: `${t.times} 次・${mins(t.minutes)}` }))} compact />
              </Card>
            </Col>
            <Col xs={24}>
              <Card size="small" title="每日明細">
                <Table<Daily> rowKey="date" size="small" pagination={false} dataSource={[...data.daily].reverse()} scroll={{ x: 640, y: 360 }}
                  columns={[
                    { title: '日期', dataIndex: 'date', width: 110, render: (v: string, d) => `${v.slice(5)}（${WD[d.weekday]}）` },
                    { title: '', key: 'c', width: 90, render: (_, d) => (d.closed ? <Tag>{d.holiday ?? '公休'}</Tag> : null) },
                    { title: '組數', dataIndex: 'groups', width: 60 },
                    { title: '人數', dataIndex: 'guests', width: 60 },
                    { title: '平均停留', dataIndex: 'avgStay', width: 100, render: (v: number, d) => (d.groups ? mins(v) : '') },
                    { title: '超時', dataIndex: 'overtime', width: 60 },
                    { title: '使用率', dataIndex: 'utilization', width: 80, render: (v: number, d) => (d.closed ? '' : `${v}%`) },
                    { title: '最多同時', dataIndex: 'peak', width: 80, render: (v: number) => `${v} 桌` },
                    { title: '客滿', dataIndex: 'fullTimes', width: 60, render: (v: number) => (v ? `${v} 次` : '') },
                  ]} />
              </Card>
            </Col>
          </Row>
        </Spin>
      )}
    </div>
  )
}

/** 熱度圖：星期 × 半小時，格子深淺＝平均幾桌有人（相對總桌數）；滑過去看數字 */
function Heatmap({ heat, total }: { heat: Dash['heat']; total: number }) {
  const max = Math.max(total, 1)
  if (heat.rows.every(r => r.values.every(v => v == null)))
    return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="這段期間還沒有營業日資料" />
  return (
    <div style={{ overflowX: 'auto' }}>
      <table style={{ borderCollapse: 'separate', borderSpacing: 2, fontSize: 12, minWidth: 40 + heat.slots.length * 34 }}>
        <thead>
          <tr>
            <th />
            {heat.slots.map((s, i) => (
              <th key={s} style={{ fontWeight: 400, color: '#71717a', textAlign: 'left', whiteSpace: 'nowrap', width: 32 }}>{i % 2 === 0 ? s : ''}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {heat.rows.map(r => (
            <tr key={r.weekday}>
              <th style={{ fontWeight: 400, color: '#52525b', paddingRight: 6, whiteSpace: 'nowrap' }}>星期{WD[r.weekday]}</th>
              {r.values.map((v, i) => {
                const ratio = v == null ? 0 : v / max
                return (
                  <Tooltip key={i} title={v == null ? `星期${WD[r.weekday]} ${heat.slots[i]}：沒有資料` : `星期${WD[r.weekday]} ${heat.slots[i]} 起：平均 ${v} 桌有人（${Math.round(ratio * 100)}%）`}>
                    <td style={{
                      height: 28, minWidth: 32, borderRadius: 4, textAlign: 'center', cursor: 'default',
                      background: v == null ? '#fafafa' : shade(ratio), color: inkOn(ratio),
                      border: v == null ? '1px dashed #e4e4e7' : 'none',
                    }}>{v == null ? '' : v >= 1 ? Math.round(v) : ''}</td>
                  </Tooltip>
                )
              })}
            </tr>
          ))}
        </tbody>
      </table>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 8, fontSize: 12, color: '#71717a' }}>
        <span>少</span>
        {RAMP.map(c => <span key={c} style={{ width: 16, height: 10, borderRadius: 2, background: c, display: 'inline-block' }} />)}
        <span>多（滿 {total} 桌）</span>
      </div>
    </div>
  )
}

/** 每日長條（單一數列）：公休日畫成灰色細格；滑過去看數字 */
function DailyBars({ daily, pick, unit, narrow }: { daily: Daily[]; pick: (d: Daily) => number; unit: string; narrow: boolean }) {
  if (!daily.length) return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} />
  const max = Math.max(1, ...daily.map(pick))
  const H = 140
  const every = Math.ceil(daily.length / (narrow ? 7 : 15))   // x 軸標籤不擠在一起
  return (
    <div style={{ overflowX: 'auto' }}>
      <div style={{ display: 'flex', alignItems: 'flex-end', gap: 2, height: H + 20, minWidth: daily.length * 14, borderBottom: '1px solid #e4e4e7', position: 'relative' }}>
        {daily.map((d, i) => {
          const v = pick(d)
          return (
            <Tooltip key={d.date} title={`${d.date}（${WD[d.weekday]}）${d.closed ? ` ${d.holiday ?? '公休'}` : `：${v} ${unit}`}`}>
              <div style={{ flex: 1, minWidth: 10, height: '100%', display: 'flex', flexDirection: 'column', justifyContent: 'flex-end', alignItems: 'center', cursor: 'default' }}>
                {d.closed
                  ? <div style={{ width: '100%', height: 4, background: '#e4e4e7', borderRadius: 2 }} />
                  : <div style={{ width: '70%', maxWidth: 28, height: Math.max(v > 0 ? 3 : 0, (v / max) * H), background: BAR, borderRadius: '4px 4px 0 0' }} />}
                <div style={{ fontSize: 10, color: '#71717a', height: 16, whiteSpace: 'nowrap' }}>{i % every === 0 ? d.date.slice(5) : ''}</div>
              </div>
            </Tooltip>
          )
        })}
      </div>
      <div style={{ fontSize: 12, color: '#71717a', marginTop: 4 }}>最高 {max} {unit}・灰色細格＝公休</div>
    </div>
  )
}

/** 橫條（單一數列，依數值排序），標籤和數字用文字色 */
function HBars({ items, compact }: { items: { label: string; value: number; text: string }[]; compact?: boolean }) {
  const max = Math.max(1, ...items.map(x => x.value))
  const sorted = [...items].sort((a, b) => b.value - a.value)
  return (
    <div style={{ maxHeight: compact ? 360 : undefined, overflowY: compact ? 'auto' : undefined }}>
      {sorted.map(x => (
        <div key={x.label} style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6, fontSize: 13 }}>
          <div style={{ width: compact ? 64 : 96, flexShrink: 0, color: '#3f3f46', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={x.label}>{x.label}</div>
          <div style={{ flex: 1, background: '#f4f4f5', borderRadius: 4, height: compact ? 12 : 16 }}>
            <div style={{ width: `${(x.value / max) * 100}%`, minWidth: x.value > 0 ? 4 : 0, height: '100%', background: BAR, borderRadius: 4 }} />
          </div>
          <div style={{ minWidth: 110, flexShrink: 0, color: '#52525b', textAlign: 'right', whiteSpace: 'nowrap', paddingRight: 4 }}>{x.text}</div>
        </div>
      ))}
    </div>
  )
}

