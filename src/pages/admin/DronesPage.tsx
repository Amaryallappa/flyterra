import { useEffect, useRef, useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { adminApi } from '@/api/admin'
import { apiErrorMsg } from '@/api/client'
import { useForm } from 'react-hook-form'
import { Cpu, Plus, Trash2, Edit2, X, Monitor } from 'lucide-react'
import toast from 'react-hot-toast'
import DroneDetailPanel, { buildGcsUrl } from '@/components/DroneDetailPanel'
import { EmptyState, ErrorState, IconButton, Table, TableSkeleton } from '@/components/ui'
import { rulesApi } from '@/api/chemicals'
import { RULE_FIELDS, formToRules, rulesToForm, validateRules, type RulesForm } from '@/utils/droneRules'

interface Drone {
  drone_id: number; drone_serial_no: string; status: string
  station_id: number | null; operation_type: string
  minutes_per_acre: number; active_date: string
  drone_companion_url: string | null
  base_setup_time_mins: number
  max_acres_per_tank: number
  station_refill_time_mins: number
  daily_start_time: string
  daily_end_time: string
}

const NEW_DRONE = {
  drone_serial_no: '', active_date: '', station_id: '', drone_companion_url: '',
  minutes_per_acre: 8, operation_type: 'Spray', base_setup_time_mins: 15,
  max_acres_per_tank: 2.5, station_refill_time_mins: 5, daily_start_time: '06:00', daily_end_time: '18:00',
}

// ── Status badge ───────────────────────────────────────────────────────────────
function statusBadge(s: string) {
  return (
    <span className={
      s === 'Active' ? 'badge-green' : s === 'In_Use' ? 'badge-blue' :
      s === 'Maintenance' ? 'badge-yellow' : 'badge-red'
    }>{s.replace('_', ' ')}</span>
  )
}

// ── Main page ─────────────────────────────────────────────────────────────────
export default function DronesPage() {
  const qc = useQueryClient()
  const [showForm, setShowForm]       = useState(false)
  const [editing, setEditing]         = useState<Drone | null>(null)
  const [selectedDrone, setSelectedDrone] = useState<Drone | null>(null)

  const { data: drones, isLoading, error, refetch } = useQuery<Drone[]>({
    queryKey: ['admin-drones'], queryFn: adminApi.listDrones,
  })
  const { data: stations = [] } = useQuery({ queryKey: ['admin-stations'], queryFn: adminApi.listStations })
  const { register, handleSubmit, reset } = useForm()

  // The details open below the list, which on a phone is off the screen.
  const detailRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    detailRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }, [selectedDrone])

  const stationName = (id: number | null) => id
    ? stations.find((s: { station_id: number }) => s.station_id === id)?.station_serial_no ?? `#${id}`
    : null

  const save = useMutation({
    mutationFn: async (d: Record<string, unknown>) => {
      // Coerce empty strings to null for optional fields Pydantic expects int|None or str|None
      const cleaned = { ...d }
      if (cleaned.station_id === '' || cleaned.station_id === undefined) cleaned.station_id = null
      else cleaned.station_id = Number(cleaned.station_id)

      if (cleaned.drone_companion_url === '') cleaned.drone_companion_url = null

      // Coerce numeric fields
      if (cleaned.minutes_per_acre !== undefined) cleaned.minutes_per_acre = Number(cleaned.minutes_per_acre)
      if (cleaned.base_setup_time_mins !== undefined) cleaned.base_setup_time_mins = Number(cleaned.base_setup_time_mins)
      if (cleaned.station_refill_time_mins !== undefined) cleaned.station_refill_time_mins = Number(cleaned.station_refill_time_mins)
      if (cleaned.max_acres_per_tank !== undefined) cleaned.max_acres_per_tank = Number(cleaned.max_acres_per_tank)

      // The flight rules live in drone_rules, not in the drones row.
      const rulesForm = cleaned.rules as RulesForm | undefined
      delete cleaned.rules
      const problem = rulesForm ? validateRules(rulesForm) : null
      if (problem) throw new Error(problem)

      const droneId = editing
        ? (await adminApi.updateDrone(editing.drone_id, cleaned), editing.drone_id)
        : Number((await adminApi.createDrone(cleaned)).drone_id)
      if (rulesForm) await rulesApi.saveForDrone(droneId, formToRules(rulesForm))
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['admin-drones'] })
      toast.success('Saved'); setShowForm(false); setEditing(null)
    },
    onError: (err) => toast.error(apiErrorMsg(err, 'Could not save the drone')),
  })
  const del = useMutation({
    mutationFn: (id: number) => adminApi.deleteDrone(id),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['admin-drones'] }); toast.success('Deleted') },
    onError: (err) => toast.error(apiErrorMsg(err, 'Could not delete the drone')),
  })

  const openAdd = async () => {
    setEditing(null)
    const g = await rulesApi.get().catch(() => null)
    reset({ ...NEW_DRONE, rules: g ? rulesToForm(g) : undefined })
    setShowForm(true)
  }
  const openEdit = async (d: Drone) => {
    setEditing(d)
    const r = await rulesApi.forDrone(d.drone_id).catch(() => null)
    reset({
      rules: r ? rulesToForm(r) : undefined,
      drone_serial_no: d.drone_serial_no,
      active_date: d.active_date,
      station_id: d.station_id ?? '',
      drone_companion_url: d.drone_companion_url ?? '',
      minutes_per_acre: d.minutes_per_acre,
      operation_type: d.operation_type,
      base_setup_time_mins: d.base_setup_time_mins,
      max_acres_per_tank: d.max_acres_per_tank,
      station_refill_time_mins: d.station_refill_time_mins,
      daily_start_time: d.daily_start_time,
      daily_end_time: d.daily_end_time,
      status: d.status,
    })
    setShowForm(true)
  }
  const toggleDetail = (d: Drone) =>
    setSelectedDrone((prev) => (prev?.drone_id === d.drone_id ? null : d))

  const actions = (d: Drone) => (
    <div className="flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
      <IconButton icon={Monitor} label={`Open the control station for ${d.drone_serial_no}`}
        onClick={() => window.open(buildGcsUrl(d), '_blank')} />
      <IconButton icon={Edit2} label={`Edit ${d.drone_serial_no}`} onClick={() => void openEdit(d)} />
      <IconButton icon={Trash2} danger label={`Delete ${d.drone_serial_no}`} disabled={del.isPending}
        onClick={() => { if (confirm(`Delete drone ${d.drone_serial_no}?`)) del.mutate(d.drone_id) }} />
    </div>
  )

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold text-gray-900">Drones{drones && ` (${drones.length})`}</h1>
        <button onClick={() => void openAdd()} className="btn-primary"><Plus size={16} /> Add Drone</button>
      </div>

      {/* Add/Edit form modal */}
      {showForm && (
        <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl shadow-xl w-full max-w-lg p-6 max-h-screen overflow-y-auto">
            <div className="flex items-center justify-between mb-6">
              <h2 className="font-bold text-lg">{editing ? 'Edit Drone' : 'Add Drone'}</h2>
              <IconButton icon={X} label="Close" onClick={() => { setShowForm(false); setEditing(null) }} />
            </div>
            <form onSubmit={handleSubmit((d) => save.mutate(d))} className="space-y-4">
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1">Serial No</label>
                <input {...register('drone_serial_no', { required: true })} className="input" placeholder="DRN-001" disabled={!!editing} />
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1">Active Date</label>
                <input {...register('active_date', { required: true })} type="date" className="input" disabled={!!editing} />
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1">Station</label>
                <select {...register('station_id')} className="input">
                  <option value="">Unassigned</option>
                  {stations.map((s: { station_id: number; station_serial_no: string }) => (
                    <option key={s.station_id} value={s.station_id}>{s.station_serial_no}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1">Min/Acre</label>
                <input {...register('minutes_per_acre')} type="number" className="input" />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1 text-xs">Setup Buffer (mins)</label>
                  <input {...register('base_setup_time_mins')} type="number" className="input" />
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1 text-xs">Refill Time (mins)</label>
                  <input {...register('station_refill_time_mins')} type="number" className="input" />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1 text-xs">Max Acres/Tank</label>
                  <input {...register('max_acres_per_tank')} type="number" step="0.1" className="input" />
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1 text-xs">Operation Mode</label>
                  <select {...register('operation_type')} className="input">
                    <option>Spray</option><option>Spread</option><option>Both</option>
                  </select>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1 text-xs">Daily Start</label>
                  <input {...register('daily_start_time')} type="time" className="input" />
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1 text-xs">Daily End</label>
                  <input {...register('daily_end_time')} type="time" className="input" />
                </div>
              </div>

              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1">
                  Drone computer address
                  <span className="ml-1 text-xs text-gray-400 font-normal">(optional)</span>
                </label>
                <input {...register('drone_companion_url')} className="input"
                  placeholder="https://xxxx.trycloudflare.com" />
                <p className="text-xs text-gray-400 mt-1">
                  Only for the manual control page. The camera and live readings need no address.
                </p>
              </div>
              <div className="border-t border-gray-100 pt-4 space-y-4">
                <div>
                  <p className="text-xs font-bold text-gray-400 uppercase tracking-widest">Flight rules for this drone</p>
                  <p className="text-xs text-gray-500 mt-1">
                    Every drone has its own rules. A new drone starts with the standard values.
                  </p>
                </div>
                {RULE_FIELDS.map((group) => (
                  <div key={group.title}>
                    <p className="text-sm font-semibold text-gray-800 mb-2">{group.title}</p>
                    <div className="grid grid-cols-2 gap-3">
                      {group.fields.map(([key, label, unit, hint]) => (
                        <div key={key}>
                          <label className="block text-xs font-medium text-gray-700 mb-1">
                            {label} <span className="text-gray-400 font-normal">({unit})</span>
                          </label>
                          <input {...register(`rules.${key}`)} type="number" step="any" className="input" />
                          {hint && <p className="text-[11px] text-gray-400 mt-1">{hint}</p>}
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
                <label className="flex items-center gap-2 text-sm text-gray-700">
                  <input type="checkbox" {...register('rules.daylight_only')} /> Fly in daylight only
                </label>
                <label className="flex items-center gap-2 text-sm text-gray-700">
                  <input type="checkbox" {...register('rules.require_operator_launch_approval')} />
                  An operator must press Launch before the drone flies
                </label>
              </div>

              {editing && (
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1">Status</label>
                  <select {...register('status')} className="input">
                    <option>Active</option><option>In_Use</option>
                    <option>Maintenance</option><option>Retired</option>
                  </select>
                </div>
              )}
              <div className="flex gap-3 pt-2">
                <button type="button" onClick={() => { setShowForm(false); setEditing(null) }}
                  className="btn-secondary flex-1">Cancel</button>
                <button type="submit" disabled={save.isPending} className="btn-primary flex-1">
                  {save.isPending ? 'Saving…' : 'Save'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {isLoading ? <TableSkeleton cols={6} /> : !drones ? (
        <ErrorState title="We could not load the drones" error={error} onRetry={() => refetch()} />
      ) : drones.length === 0 ? (
        <EmptyState icon={Cpu} title="No drones yet" description="Add a drone and give it a station, and it can be booked." />
      ) : (
        <>
          <Table.CardList items={drones} getKey={(d) => d.drone_id} render={(d) => (
            <>
              <button className="w-full text-left" onClick={() => toggleDetail(d)}>
                <span className="flex items-start justify-between gap-3">
                  <span className="font-medium text-gray-900">{d.drone_serial_no}</span>
                  {statusBadge(d.status)}
                </span>
                <span className="block text-xs text-gray-600 mt-0.5">
                  {stationName(d.station_id) ?? 'No station'} · {d.operation_type}
                </span>
              </button>
              {actions(d)}
            </>
          )} />

          <Table className="hidden sm:block">
            <Table.Root>
              <Table.Head>
                <tr>
                  <Table.HeaderCell sticky>Serial No</Table.HeaderCell>
                  <Table.HeaderCell>Station</Table.HeaderCell>
                  <Table.HeaderCell>Type</Table.HeaderCell>
                  <Table.HeaderCell>Status</Table.HeaderCell>
                  <Table.HeaderCell><span className="sr-only">Actions</span></Table.HeaderCell>
                </tr>
              </Table.Head>
              <Table.Body>
                {drones.map((d) => (
                  <Table.Row
                    key={d.drone_id}
                    className={`cursor-pointer ${selectedDrone?.drone_id === d.drone_id ? 'bg-blue-50 hover:bg-blue-50' : ''}`}
                    onClick={() => toggleDetail(d)}
                  >
                    <Table.Cell sticky><button className="font-medium">{d.drone_serial_no}</button></Table.Cell>
                    <Table.Cell>{stationName(d.station_id) ?? '—'}</Table.Cell>
                    <Table.Cell>{d.operation_type}</Table.Cell>
                    <Table.Cell>{statusBadge(d.status)}</Table.Cell>
                    <Table.Cell>{actions(d)}</Table.Cell>
                  </Table.Row>
                ))}
              </Table.Body>
            </Table.Root>
          </Table>
        </>
      )}

      {selectedDrone && (
        <div ref={detailRef}>
          <DroneDetailPanel
            drone={selectedDrone}
            onClose={() => setSelectedDrone(null)}
            onOpenGCS={() => window.open(buildGcsUrl(selectedDrone), '_blank')}
          />
        </div>
      )}
    </div>
  )
}
