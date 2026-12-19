/**
 * 桌位設定（2026-12-19 業主）：桌子（桌號是數字）和入座方案。需要 table.config（業主：只給管理員）。
 * ⭐ 不刪資料，只「停用」：舊的入座紀錄還要對得到桌號、方案。
 * ⭐ 方案的分鐘數空白＝不限時（例：藏書家會員）。改方案不影響已經入座的那幾桌（入座當下抄了一份）。
 */
import { useCallback, useEffect, useState } from 'react'
import { Button, Card, Checkbox, Form, Input, InputNumber, Modal, Popconfirm, Space, Switch, Table, Tag, message } from 'antd'
import { PlusOutlined } from '@ant-design/icons'
import { api, ApiError } from '../api'

interface TableRow { id: number; no: number; note: string | null; isActive: boolean }
interface PlanRow { id: number; name: string; minutes: number | null; sortOrder: number; isActive: boolean }
interface Hours { open: string; close: string; closedWeekdays: number[] }
interface Holiday { id: number; date: string; name: string }
const WD = ['日', '一', '二', '三', '四', '五', '六']

export default function SeatSettings() {
  const [tables, setTables] = useState<TableRow[]>([])
  const [plans, setPlans] = useState<PlanRow[]>([])
  const [hours, setHours] = useState<Hours>({ open: '09:30', close: '17:30', closedWeekdays: [1] })
  const [holidays, setHolidays] = useState<Holiday[]>([])
  const [loading, setLoading] = useState(false)
  const load = useCallback(async () => {
    setLoading(true)
    try {
      const r = await api.get<{ tables: TableRow[]; plans: PlanRow[]; hours: Hours; holidays: Holiday[] }>('/api/admin/seats/config')
      setTables(r.tables); setPlans(r.plans); setHours(r.hours); setHolidays(r.holidays)
    } catch (e) { message.error(e instanceof ApiError ? e.message : '載入失敗') } finally { setLoading(false) }
  }, [])
  useEffect(() => { load() }, [load])

  const [tForm] = Form.useForm()
  const [pForm] = Form.useForm()
  const [editingTable, setEditingTable] = useState<TableRow | 'new' | null>(null)
  const [editingPlan, setEditingPlan] = useState<PlanRow | 'new' | null>(null)

  const saveTable = async (row: TableRow | 'new', v: { no: number; note?: string; isActive: boolean }) => {
    try {
      if (row === 'new') await api.post('/api/admin/seats/config/tables', v)
      else await api.put(`/api/admin/seats/config/tables/${row.id}`, v)
      message.success('已儲存'); setEditingTable(null); load()
    } catch (e) { message.error(e instanceof ApiError ? e.message : '儲存失敗') }
  }
  const savePlan = async (row: PlanRow | 'new', v: { name: string; minutes?: number | null; sortOrder?: number; isActive: boolean }) => {
    try {
      const body = { ...v, minutes: v.minutes ?? null, sortOrder: v.sortOrder ?? 0 }
      if (row === 'new') await api.post('/api/admin/seats/config/plans', body)
      else await api.put(`/api/admin/seats/config/plans/${row.id}`, body)
      message.success('已儲存'); setEditingPlan(null); load()
    } catch (e) { message.error(e instanceof ApiError ? e.message : '儲存失敗') }
  }

  // ---------- 營業時間、公休日（2026-12-19 桌位儀表板算使用率用）----------
  const saveHours = async (h: Hours) => {
    try { await api.put('/api/admin/seats/config/hours', h); setHours(h); message.success('已儲存營業時間') }
    catch (e) { message.error(e instanceof ApiError ? e.message : '儲存失敗'); load() }
  }
  const [newDay, setNewDay] = useState('')
  const [newName, setNewName] = useState('')
  const [showPast, setShowPast] = useState(false)
  const addHoliday = async () => {
    try {
      await api.post('/api/admin/seats/config/holidays', { date: newDay, name: newName || '公休' })
      message.success('已加入公休日'); setNewDay(''); setNewName(''); load()
    } catch (e) { message.error(e instanceof ApiError ? e.message : '加入失敗') }
  }
  const removeHoliday = async (h: Holiday) => {
    try { await api.del(`/api/admin/seats/config/holidays/${h.id}`); message.success(`已移除 ${h.date}`); load() }
    catch (e) { message.error(e instanceof ApiError ? e.message : '移除失敗') }
  }
  const todayStr = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10)
  const shownHolidays = holidays.filter(h => showPast || h.date >= todayStr)

  return (
    <Space direction="vertical" size={16} style={{ width: '100%', maxWidth: 720 }}>
      <Card title="營業時間（桌位儀表板算使用率用）">
        <Space wrap align="center">
          <span>每天</span>
          <Input type="time" value={hours.open} style={{ width: 150 }} onChange={e => setHours(h => ({ ...h, open: e.target.value }))} />
          <span>～</span>
          <Input type="time" value={hours.close} style={{ width: 150 }} onChange={e => setHours(h => ({ ...h, close: e.target.value }))} />
          <Button type="primary" onClick={() => saveHours(hours)}>儲存</Button>
        </Space>
        <div style={{ marginTop: 12 }}>
          <span style={{ marginRight: 8 }}>固定公休：</span>
          <Checkbox.Group value={hours.closedWeekdays}
            onChange={v => saveHours({ ...hours, closedWeekdays: (v as number[]).slice().sort() })}
            options={[1, 2, 3, 4, 5, 6, 0].map(w => ({ value: w, label: `星期${WD[w]}` }))} />
        </div>
      </Card>

      <Card title={`公休日（國定假日、臨時公休；${shownHolidays.length} 天）`} extra={
        <Checkbox checked={showPast} onChange={e => setShowPast(e.target.checked)}>顯示已過的</Checkbox>
      }>
        <Space wrap style={{ marginBottom: 12 }}>
          <Input type="date" value={newDay} onChange={e => setNewDay(e.target.value)} style={{ width: 160 }} />
          <Input value={newName} onChange={e => setNewName(e.target.value)} maxLength={50} placeholder="名稱（例：臨時公休）" style={{ width: 180 }} />
          <Button icon={<PlusOutlined />} disabled={!newDay} onClick={addHoliday}>加入</Button>
        </Space>
        <Table<Holiday> rowKey="id" size="small" loading={loading} dataSource={shownHolidays} pagination={{ pageSize: 10, hideOnSinglePage: true }}
          columns={[
            { title: '日期', dataIndex: 'date', width: 150, render: (d: string) => `${d}（${WD[new Date(d + 'T00:00:00').getDay()]}）` },
            { title: '名稱', dataIndex: 'name' },
            {
              title: '', key: 'op', width: 70, render: (_, h) => (
                <Popconfirm title={`移除 ${h.date} 這個公休日？`} okText="移除" cancelText="取消" onConfirm={() => removeHoliday(h)}>
                  <Button size="small" danger>移除</Button>
                </Popconfirm>
              ),
            },
          ]} />
      </Card>

      <Card title={`入座方案（${plans.length}）`} extra={
        <Button icon={<PlusOutlined />} onClick={() => { setEditingPlan('new'); pForm.setFieldsValue({ name: '', minutes: null, sortOrder: plans.length + 1, isActive: true }) }}>新增方案</Button>
      }>
        <Table<PlanRow> rowKey="id" size="small" loading={loading} dataSource={plans} pagination={false}
          columns={[
            { title: '順序', dataIndex: 'sortOrder', width: 60 },
            { title: '名稱', dataIndex: 'name' },
            { title: '時間', dataIndex: 'minutes', width: 100, render: (m: number | null) => (m == null ? <Tag color="blue">不限時</Tag> : `${m} 分`) },
            { title: '狀態', dataIndex: 'isActive', width: 70, render: (a: boolean) => (a ? <Tag color="green">使用中</Tag> : <Tag>停用</Tag>) },
            { title: '', key: 'op', width: 70, render: (_, p) => <Button size="small" onClick={() => { setEditingPlan(p); pForm.setFieldsValue(p) }}>編輯</Button> },
          ]} />
      </Card>

      <Card title={`桌子（${tables.filter(t => t.isActive).length} 張使用中）`} extra={
        <Button icon={<PlusOutlined />} onClick={() => { setEditingTable('new'); tForm.setFieldsValue({ no: (Math.max(0, ...tables.map(t => t.no)) + 1), note: '', isActive: true }) }}>新增桌子</Button>
      }>
        <Table<TableRow> rowKey="id" size="small" loading={loading} dataSource={tables} pagination={false}
          columns={[
            { title: '桌號', dataIndex: 'no', width: 70 },
            { title: '說明', dataIndex: 'note', render: (n: string | null) => n ?? '' },
            {
              title: '使用中', dataIndex: 'isActive', width: 80,
              render: (a: boolean, t) => <Switch size="small" checked={a} onChange={c => saveTable(t, { no: t.no, note: t.note ?? '', isActive: c })} />,
            },
            { title: '', key: 'op', width: 70, render: (_, t) => <Button size="small" onClick={() => { setEditingTable(t); tForm.setFieldsValue(t) }}>編輯</Button> },
          ]} />
      </Card>

      <Modal title={editingPlan === 'new' ? '新增方案' : '編輯方案'} open={!!editingPlan} onCancel={() => setEditingPlan(null)} destroyOnHidden
        okText="儲存" cancelText="取消" onOk={async () => editingPlan && savePlan(editingPlan, await pForm.validateFields())}>
        <Form form={pForm} layout="vertical">
          <Form.Item name="name" label="名稱" rules={[{ required: true, message: '請輸入名稱' }]}><Input maxLength={50} placeholder="例：入場 1 小時" /></Form.Item>
          <Form.Item name="minutes" label="可坐幾分鐘" extra="空白＝不限時（只記入座時間）"><InputNumber min={1} max={1440} style={{ width: 160 }} addonAfter="分" /></Form.Item>
          <Form.Item name="sortOrder" label="排列順序"><InputNumber min={0} max={999} style={{ width: 120 }} /></Form.Item>
          <Form.Item name="isActive" label="使用中" valuePropName="checked"><Switch /></Form.Item>
        </Form>
      </Modal>

      <Modal title={editingTable === 'new' ? '新增桌子' : '編輯桌子'} open={!!editingTable} onCancel={() => setEditingTable(null)} destroyOnHidden
        okText="儲存" cancelText="取消" onOk={async () => editingTable && saveTable(editingTable, await tForm.validateFields())}>
        <Form form={tForm} layout="vertical">
          <Form.Item name="no" label="桌號" rules={[{ required: true, message: '請輸入桌號' }]}><InputNumber min={1} max={9999} style={{ width: 120 }} /></Form.Item>
          <Form.Item name="note" label="說明（可空白）"><Input maxLength={50} placeholder="例：窗邊" /></Form.Item>
          <Form.Item name="isActive" label="使用中" valuePropName="checked"><Switch /></Form.Item>
        </Form>
      </Modal>
    </Space>
  )
}
