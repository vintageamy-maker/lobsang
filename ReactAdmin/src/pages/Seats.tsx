/**
 * 桌位總覽（2026-12-19 業主）：店員用手機看每一桌坐多久、剩幾分、有沒有超時。
 *
 * ⭐ 只給後台店員用；只提醒、不算錢（延長、加收照常在 ZDPOS 處理）。
 * ⭐ 一桌一格，照桌號排：空桌灰、使用中綠、剩 10 分內黃、超時紅、不限時藍。
 * ⭐ 每 15 秒跟伺服器同步一次（好幾支手機一起開也一致）；剩幾分用「伺服器時間」算，手機時間不準也沒關係。
 * ⭐ 變黃、變紅時「叮」一聲＋上方提示（聲音要先按一次「開啟提示音」，手機瀏覽器規定要點過才能出聲）。
 * ⚠ 手機螢幕關掉或切到別的 App，網頁就不會叫（沒做推播）。畫面開著時會試著讓螢幕保持亮著。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Alert, Button, Drawer, Empty, Input, InputNumber, Modal, Select, Space, Spin, Table, Tag, Typography, message } from 'antd'
import { HistoryOutlined, ReloadOutlined, SoundOutlined } from '@ant-design/icons'
import dayjs from 'dayjs'
import { api, ApiError } from '../api'

interface SeatTable { id: number; no: number; note: string | null }
interface Plan { id: number; name: string; minutes: number | null }
interface Session {
  id: number; tableId: number; tableNo: number; linkedIds: number[]; linkedNos: number[]
  planName: string; planMinutes: number | null; extraMinutes: number
  dueAt: string | null; guests: number | null; note: string | null; startAt: string; endAt: string | null
}
interface Overview { now: string; tables: SeatTable[]; sessions: Session[]; plans: Plan[] }

type State = 'free' | 'ok' | 'warn' | 'over' | 'open' | 'linked'
const WARN_MIN = 10
const COLORS: Record<State, { bg: string; border: string; text: string }> = {
  free: { bg: '#f5f5f5', border: '#d9d9d9', text: '#8c8c8c' },
  ok: { bg: '#f6ffed', border: '#73d13d', text: '#237804' },
  warn: { bg: '#fffbe6', border: '#ffc53d', text: '#ad6800' },
  over: { bg: '#fff1f0', border: '#ff4d4f', text: '#a8071a' },
  open: { bg: '#e6f4ff', border: '#4096ff', text: '#0958d9' },
  linked: { bg: '#f0f0f0', border: '#bfbfbf', text: '#595959' },
}

/** 伺服器時間字串（台灣時間、沒有時區）→ 毫秒 */
const ms = (s: string) => dayjs(s).valueOf()

function stateOf(s: Session, now: number): { state: State; mins: number } {
  if (!s.dueAt) return { state: 'open', mins: Math.floor((now - ms(s.startAt)) / 60000) }
  const left = Math.ceil((ms(s.dueAt) - now) / 60000)
  if (left <= 0) return { state: 'over', mins: -left }
  return { state: left <= WARN_MIN ? 'warn' : 'ok', mins: left }
}

const fmtMins = (m: number) => (m >= 60 ? `${Math.floor(m / 60)} 小時${m % 60 ? ` ${m % 60} 分` : ''}` : `${m} 分`)

// ---------- 提示音（WebAudio，不用音檔）----------
let audioCtx: AudioContext | null = null
function beep(times = 1) {
  if (!audioCtx) return
  for (let i = 0; i < times; i++) {
    const o = audioCtx.createOscillator(), g = audioCtx.createGain()
    o.frequency.value = 880
    o.connect(g); g.connect(audioCtx.destination)
    const t = audioCtx.currentTime + i * 0.35
    g.gain.setValueAtTime(0.0001, t)
    g.gain.exponentialRampToValueAtTime(0.4, t + 0.02)
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.3)
    o.start(t); o.stop(t + 0.32)
  }
}

export default function Seats() {
  const [data, setData] = useState<Overview | null>(null)
  const [loading, setLoading] = useState(false)
  const offset = useRef(0)                 // 伺服器時間 − 手機時間
  const [tick, setTick] = useState(Date.now())
  const now = tick + offset.current

  const load = useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true)
    try {
      const r = await api.get<Overview>('/api/admin/seats')
      offset.current = ms(r.now) - Date.now()
      setData(r)
      setTick(Date.now())
    } catch (e) {
      if (!quiet) message.error(e instanceof ApiError ? e.message : '載入桌位失敗')
    } finally { if (!quiet) setLoading(false) }
  }, [])

  // 每 15 秒同步、每 5 秒重算剩幾分；切回這個分頁時馬上同步
  useEffect(() => {
    load()
    const sync = window.setInterval(() => { if (!document.hidden) load(true) }, 15000)
    const t = window.setInterval(() => setTick(Date.now()), 5000)
    const onVis = () => { if (!document.hidden) load(true) }
    document.addEventListener('visibilitychange', onVis)
    return () => { window.clearInterval(sync); window.clearInterval(t); document.removeEventListener('visibilitychange', onVis) }
  }, [load])

  // 畫面開著時盡量讓螢幕保持亮著（支援的瀏覽器才有；不支援就算了）
  useEffect(() => {
    let lock: { release: () => Promise<void> } | null = null
    const req = async () => {
      try {
        const wl = (navigator as unknown as { wakeLock?: { request: (t: 'screen') => Promise<{ release: () => Promise<void> }> } }).wakeLock
        if (wl && !document.hidden) lock = await wl.request('screen')
      } catch { /* 不支援或被拒絕就算了 */ }
    }
    req()
    document.addEventListener('visibilitychange', req)
    return () => { document.removeEventListener('visibilitychange', req); lock?.release().catch(() => {}) }
  }, [])

  // ---------- 狀態、提醒 ----------
  const byTable = useMemo(() => {
    const m = new Map<number, { s: Session; main: boolean }>()
    data?.sessions.forEach(s => {
      m.set(s.tableId, { s, main: true })
      s.linkedIds.forEach(id => m.set(id, { s, main: false }))
    })
    return m
  }, [data])

  const [soundOn, setSoundOn] = useState(false)
  const notified = useRef(new Map<number, State>())
  useEffect(() => {
    if (!data) return
    const alerts: string[] = []
    let level = 0
    for (const s of data.sessions) {
      const { state, mins } = stateOf(s, now)
      const prev = notified.current.get(s.id)
      if ((state === 'warn' || state === 'over') && prev !== state) {
        // 第一次載入就已經黃／紅的也提醒一次
        alerts.push(state === 'over' ? `${s.tableNo} 號桌超時 ${mins} 分` : `${s.tableNo} 號桌剩 ${mins} 分`)
        level = Math.max(level, state === 'over' ? 2 : 1)
      }
      notified.current.set(s.id, state)
    }
    if (alerts.length) {
      if (soundOn) beep(level === 2 ? 3 : 1)
      if (level === 2) message.error({ content: alerts.join('、'), duration: 8 })
      else message.warning({ content: alerts.join('、'), duration: 6 })
    }
  }, [data, now, soundOn])

  const toggleSound = () => {
    if (!soundOn) {
      try {
        audioCtx ??= new (window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext)()
        audioCtx.resume()
        beep(1)
      } catch { message.warning('這支手機的瀏覽器不能出聲') }
    }
    setSoundOn(v => !v)
  }

  const counts = useMemo(() => {
    const c = { free: 0, used: 0, warn: 0, over: 0 }
    data?.tables.forEach(t => {
      const hit = byTable.get(t.id)
      if (!hit) c.free++
      else if (hit.main) {
        const st = stateOf(hit.s, now).state
        if (st === 'over') c.over++
        else if (st === 'warn') c.warn++
        else c.used++
      }
    })
    return c
  }, [data, byTable, now])

  // ---------- 操作 ----------
  const [picked, setPicked] = useState<SeatTable | null>(null)
  const pickedHit = picked ? byTable.get(picked.id) : undefined
  const session = pickedHit?.s ?? null
  const [busy, setBusy] = useState(false)
  const run = async (fn: () => Promise<unknown>, ok: string, close = true) => {
    setBusy(true)
    try {
      await fn()
      message.success(ok)
      if (close) setPicked(null)
      await load(true)
    } catch (e) {
      message.error(e instanceof ApiError ? e.message : '操作失敗')
      load(true)
    } finally { setBusy(false) }
  }

  // 入座表單
  const [planId, setPlanId] = useState<number | null>(null)
  const [guests, setGuests] = useState<number | null>(null)
  const [note, setNote] = useState('')
  useEffect(() => {
    if (!picked) return
    if (session) { setGuests(session.guests); setNote(session.note ?? '') }
    else { setPlanId(data?.plans[0]?.id ?? null); setGuests(null); setNote('') }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [picked?.id, session?.id])

  const freeTables = (data?.tables ?? []).filter(t => !byTable.has(t.id))
  const [moveTo, setMoveTo] = useState<number | null>(null)
  const [linkIds, setLinkIds] = useState<number[]>([])
  // ⚠ 依賴用字串：每 15 秒同步都是新陣列，直接放陣列會把店員正在選的併桌洗掉
  const linkedKey = session?.linkedIds.join(',') ?? ''
  useEffect(() => { setMoveTo(null); setLinkIds(session?.linkedIds ?? []) }, [session?.id, linkedKey])  // eslint-disable-line react-hooks/exhaustive-deps

  const confirmEnd = (s: Session) => Modal.confirm({
    title: `${s.tableNo} 號桌結束？`,
    content: `入座 ${dayjs(s.startAt).format('HH:mm')}，坐了 ${fmtMins(Math.floor((now - ms(s.startAt)) / 60000))}。結束後這一桌變空桌。`,
    okText: '結束', cancelText: '取消',
    onOk: () => run(() => api.post(`/api/admin/seats/sessions/${s.id}/end`), `${s.tableNo} 號桌已結束`),
  })

  // ---------- 今日紀錄 ----------
  const [logOpen, setLogOpen] = useState(false)
  const [logDate, setLogDate] = useState(dayjs().format('YYYY-MM-DD'))
  const [log, setLog] = useState<Session[] | null>(null)
  const loadLog = useCallback(async (d: string) => {
    setLog(null)
    try { setLog((await api.get<{ items: Session[] }>(`/api/admin/seats/sessions?date=${d}`)).items) }
    catch (e) { message.error(e instanceof ApiError ? e.message : '載入紀錄失敗'); setLog([]) }
  }, [])
  useEffect(() => { if (logOpen) loadLog(logDate) }, [logOpen, logDate, loadLog])

  if (!data) return <div style={{ textAlign: 'center', padding: 48 }}><Spin /></div>

  return (
    <div style={{ maxWidth: 900, margin: '0 auto' }}>
      <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginBottom: 12 }}>
        <Typography.Title level={4} style={{ margin: 0, marginRight: 'auto' }}>桌位總覽</Typography.Title>
        <Button icon={<SoundOutlined />} type={soundOn ? 'primary' : 'default'} onClick={toggleSound}>
          {soundOn ? '提示音開' : '開啟提示音'}
        </Button>
        <Button icon={<HistoryOutlined />} onClick={() => setLogOpen(true)}>紀錄</Button>
        <Button icon={<ReloadOutlined />} loading={loading} onClick={() => load()} aria-label="重新整理" />
      </div>
      <Space wrap size={6} style={{ marginBottom: 12 }}>
        <Tag>空桌 {counts.free}</Tag>
        <Tag color="green">使用中 {counts.used}</Tag>
        <Tag color="gold">快到時間 {counts.warn}</Tag>
        <Tag color="red">超時 {counts.over}</Tag>
      </Space>

      {data.tables.length === 0
        ? <Empty description="還沒有桌子，請到「桌位設定」新增" />
        : (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(76px, 1fr))', gap: 8 }}>
            {data.tables.map(t => {
              const hit = byTable.get(t.id)
              const st = hit ? (hit.main ? stateOf(hit.s, now) : { state: 'linked' as State, mins: 0 }) : { state: 'free' as State, mins: 0 }
              const c = COLORS[st.state]
              // ⭐ 2026-12-19 業主：文字要整齊 ⇒ 每格固定 4 行、從上往下排（桌號／狀態＋分鐘同一行／方案／人數），
              //   每行固定高度、不斷行（太長用「…」），空的行也佔位，桌號才會在同一條線上
              const line = (h: number, size: number, bold = false): React.CSSProperties => ({
                height: h, lineHeight: `${h}px`, fontSize: size, fontWeight: bold ? 700 : 400,
                whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', width: '100%',
              })
              const label = !hit ? '空桌' : !hit.main ? `併 ${hit.s.tableNo} 號` : st.state === 'over' ? '超時' : st.state === 'open' ? '已坐' : '剩'
              return (
                <button key={t.id} type="button" onClick={() => setPicked(t)} title={t.note ?? undefined}
                  style={{
                    background: c.bg, border: `2px solid ${c.border}`, borderRadius: 10, padding: '6px 4px',
                    cursor: 'pointer', textAlign: 'center', color: c.text, display: 'flex', flexDirection: 'column', alignItems: 'center',
                  }}>
                  <div style={line(26, 22, true)}>{t.no}</div>
                  {/* 業主：「已坐 21 分」要在同一行（剩、超時也一樣） */}
                  <div style={{ ...line(22, 13), letterSpacing: -0.3 }}>
                    {hit?.main
                      ? <>{label} <b style={{ fontSize: 16 }}>{st.mins}</b> 分</>
                      : label}
                  </div>
                  <div style={line(15, 11)}>{hit?.main ? hit.s.planName : (t.note ?? '')}</div>
                  <div style={line(15, 11)}>{hit?.main && hit.s.guests ? `${hit.s.guests} 人` : ''}</div>
                </button>
              )
            })}
          </div>
        )}

      {/* 點桌子：空桌＝入座；有人＝看詳細／延長／換桌／併桌／結束 */}
      <Modal open={!!picked} onCancel={() => setPicked(null)} footer={null} destroyOnHidden width={420}
        title={picked ? `${pickedHit && !pickedHit.main ? pickedHit.s.tableNo : picked.no} 號桌${picked.note ? `（${picked.note}）` : ''}` : ''}>
        {picked && !session && (
          <Space direction="vertical" size={12} style={{ width: '100%' }}>
            <div>
              <div style={{ marginBottom: 6 }}>方案</div>
              <Space wrap>
                {data.plans.map(p => (
                  <Button key={p.id} size="large" type={planId === p.id ? 'primary' : 'default'} onClick={() => setPlanId(p.id)}>
                    {p.name}{p.minutes == null ? '' : `（${fmtMins(p.minutes)}）`}
                  </Button>
                ))}
              </Space>
            </div>
            <div>
              <div style={{ marginBottom: 6 }}>人數（可不填）</div>
              <Space wrap>
                {[1, 2, 3, 4, 5, 6].map(n => (
                  <Button key={n} type={guests === n ? 'primary' : 'default'} onClick={() => setGuests(guests === n ? null : n)}>{n}</Button>
                ))}
                <InputNumber min={0} max={99} value={guests} onChange={v => setGuests(v ?? null)} placeholder="其他" style={{ width: 80 }} />
              </Space>
            </div>
            <Input value={note} onChange={e => setNote(e.target.value)} maxLength={200} placeholder="備註（例：會員 999、穿藍衣）" allowClear />
            <Button type="primary" size="large" block loading={busy} disabled={!planId}
              onClick={() => run(() => api.post('/api/admin/seats/sessions', { tableId: picked.id, planId, guests, note }), `${picked.no} 號桌入座`)}>
              入座，開始計時
            </Button>
          </Space>
        )}

        {picked && session && (() => {
          const st = stateOf(session, now)
          return (
            <Space direction="vertical" size={12} style={{ width: '100%' }}>
              <Alert showIcon type={st.state === 'over' ? 'error' : st.state === 'warn' ? 'warning' : 'info'}
                message={st.state === 'over' ? `超時 ${fmtMins(st.mins)}` : st.state === 'open' ? `不限時，已坐 ${fmtMins(st.mins)}` : `剩 ${fmtMins(st.mins)}`}
                description={<>
                  {session.planName}・入座 {dayjs(session.startAt).format('HH:mm')}
                  {session.dueAt && `・到 ${dayjs(session.dueAt).format('HH:mm')}`}
                  {session.extraMinutes > 0 ? `（已延長 ${session.extraMinutes} 分）` : session.extraMinutes < 0 ? `（已減少 ${-session.extraMinutes} 分）` : ''}
                  {session.linkedNos.length > 0 && <div>併桌：{session.linkedNos.join('、')} 號</div>}
                </>} />

              {session.dueAt && (
                <div>
                  <div style={{ marginBottom: 6 }}>延長</div>
                  <Space wrap>
                    {[30, 60].map(m => (
                      <Button key={m} size="large" loading={busy}
                        onClick={() => run(() => api.post(`/api/admin/seats/sessions/${session.id}/extend`, { minutes: m }), `已延長 ${m} 分`, false)}>
                        ＋{m} 分
                      </Button>
                    ))}
                    <Button loading={busy} onClick={() => run(() => api.post(`/api/admin/seats/sessions/${session.id}/extend`, { minutes: -30 }), '已減 30 分', false)}>
                      －30 分
                    </Button>
                  </Space>
                </div>
              )}

              <div>
                <div style={{ marginBottom: 6 }}>人數／備註</div>
                <Space.Compact style={{ width: '100%' }}>
                  <InputNumber min={0} max={99} value={guests} onChange={v => setGuests(v ?? null)} placeholder="人數" style={{ width: 80 }} />
                  <Input value={note} onChange={e => setNote(e.target.value)} maxLength={200} placeholder="備註" />
                  <Button loading={busy} onClick={() => run(() => api.put(`/api/admin/seats/sessions/${session.id}`, { guests, note }), '已儲存', false)}>存</Button>
                </Space.Compact>
              </div>

              <div>
                <div style={{ marginBottom: 6 }}>換桌</div>
                <Space.Compact style={{ width: '100%' }}>
                  <Select showSearch optionFilterProp="label" style={{ flex: 1 }} placeholder="換到幾號桌" value={moveTo} onChange={setMoveTo}
                    options={freeTables.map(t => ({ value: t.id, label: `${t.no} 號${t.note ? `（${t.note}）` : ''}` }))} />
                  <Button disabled={!moveTo} loading={busy}
                    onClick={() => run(() => api.post(`/api/admin/seats/sessions/${session.id}/move`, { tableId: moveTo }), '已換桌')}>換</Button>
                </Space.Compact>
              </div>

              <div>
                <div style={{ marginBottom: 6 }}>併桌（一起鎖住的桌子）</div>
                <Space.Compact style={{ width: '100%' }}>
                  <Select mode="multiple" optionFilterProp="label" style={{ flex: 1 }} placeholder="選要一起鎖的桌子" value={linkIds} onChange={setLinkIds}
                    options={[...freeTables, ...data.tables.filter(t => session.linkedIds.includes(t.id))]
                      .sort((a, b) => a.no - b.no).map(t => ({ value: t.id, label: `${t.no} 號` }))} />
                  <Button loading={busy}
                    onClick={() => run(() => api.post(`/api/admin/seats/sessions/${session.id}/link`, { tableIds: linkIds }), linkIds.length ? '已併桌' : '已取消併桌', false)}>存</Button>
                </Space.Compact>
              </div>

              <Button danger type="primary" size="large" block loading={busy} onClick={() => confirmEnd(session)}>結束（客人離開）</Button>
            </Space>
          )
        })()}
      </Modal>

      <Drawer title="入座紀錄" open={logOpen} onClose={() => setLogOpen(false)} width={Math.min(720, window.innerWidth)} placement="right">
        <Space style={{ marginBottom: 12 }}>
          <Input type="date" value={logDate} onChange={e => e.target.value && setLogDate(e.target.value)} style={{ width: 170 }} />
          <Button onClick={() => loadLog(logDate)} icon={<ReloadOutlined />} aria-label="重新整理" />
        </Space>
        {log === null ? <Spin /> : (
          <>
            <Typography.Paragraph type="secondary" style={{ marginBottom: 8 }}>
              共 {log.length} 筆；超時 {log.filter(s => s.dueAt && ms(s.endAt ?? dayjs(now).format('YYYY-MM-DDTHH:mm:ss')) > ms(s.dueAt)).length} 筆
            </Typography.Paragraph>
            <Table<Session> rowKey="id" size="small" dataSource={log} pagination={false} scroll={{ x: 560 }}
              columns={[
                { title: '桌', key: 't', width: 60, render: (_, s) => `${s.tableNo}${s.linkedNos.length ? `+${s.linkedNos.join('+')}` : ''}` },
                { title: '方案', dataIndex: 'planName', width: 110 },
                { title: '入座', key: 'in', width: 60, render: (_, s) => dayjs(s.startAt).format('HH:mm') },
                { title: '離開', key: 'out', width: 60, render: (_, s) => (s.endAt ? dayjs(s.endAt).format('HH:mm') : <Tag color="green">還在</Tag>) },
                { title: '坐了', key: 'dur', width: 90, render: (_, s) => fmtMins(Math.floor(((s.endAt ? ms(s.endAt) : now) - ms(s.startAt)) / 60000)) },
                {
                  title: '超時', key: 'over', width: 80, render: (_, s) => {
                    if (!s.dueAt) return ''
                    const o = Math.floor(((s.endAt ? ms(s.endAt) : now) - ms(s.dueAt)) / 60000)
                    return o > 0 ? <Tag color="red">{o} 分</Tag> : ''
                  },
                },
                { title: '人數', dataIndex: 'guests', width: 50 },
                { title: '備註', dataIndex: 'note', ellipsis: true },
              ]} />
          </>
        )}
      </Drawer>
    </div>
  )
}
