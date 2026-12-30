/**
 * Operator API — uses Supabase client for reads, Edge Functions for staff writes.
 */
import { istDays, istToday } from '@/utils/istRange'
import { fetchFunction } from './functions'
import { supabase } from './supabase'

// ── Auth helper ───────────────────────────────────────────────────────────────

async function authPost(endpoint: string, body: Record<string, unknown>) {
  const res = await fetchFunction(endpoint, { body })
  const json = await res.json()
  if (!res.ok) throw new Error(json.error || json.detail || 'Request failed')
  return json
}

export type LaunchFix = 'change_chemical' | 'reschedule' | 'hold' | 'cancel' | 'release_hold'

export interface LaunchProblem {
  code: string
  message: string
  fixes: LaunchFix[]
  chemical_id?: number
  chemical_name?: string
}

export interface LoadedChemical {
  chemical_id: number
  chemical_name: string
  volume_ml: number
  default_ml_per_acre: number | null
  min_ml_per_acre: number | null
  max_ml_per_acre: number | null
  price_per_litre: number | null
}

export interface LaunchCheck {
  ok: boolean
  booking_id: number
  status: string
  total_acres: number
  staff_note: string | null
  problems: LaunchProblem[]
  loaded: LoadedChemical[]
  booked: Array<{ chemical_id: number; chemical_name: string; ml_per_acre: number; total_ml: number; line_cost: number }>
}

/** Staff RPCs answer { error } for a refusal the person can fix. */
async function staffRpc(fn: string, args: Record<string, unknown>) {
  const { data, error } = await supabase.rpc(fn, args)
  if (error) throw error
  if (data?.error) throw new Error(data.error)
  return data
}

export const operatorApi = {
  /** The base stations the signed-in operator works at (admin: all). */
  myStationIds: async (): Promise<number[]> => {
    const { data, error } = await supabase.rpc('my_station_ids')
    if (error) throw error
    return ((data ?? []) as Array<number | { my_station_ids: number }>).map((r) => typeof r === 'number' ? r : r.my_station_ids)
  },

  // ── Fields ──────────────────────────────────────────────────────────────

  listPendingFields: async () => {
    const { data, error } = await supabase
      .from('fields')
      .select(`
        field_id, farmer_id, field_name, crop_type, area_acres, boundary_coordinates,
        is_verified, verification_date, created_at, station_id, nearest_station_id,
        exclusion_file_path,
        farmers(full_name, mobile_number, email)
      `)
      .eq('is_verified', false)
      .order('created_at', { ascending: false })
    if (error) throw error
    return data ?? []
  },

  listVerifiedFields: async () => {
    const { data, error } = await supabase
      .from('fields')
      .select(`
        field_id, farmer_id, field_name, crop_type, area_acres, boundary_coordinates,
        is_verified, verification_date, created_at, station_id, nearest_station_id,
        exclusion_file_path,
        farmers(full_name, mobile_number, email)
      `)
      .eq('is_verified', true)
      .order('verification_date', { ascending: false })
    if (error) throw error
    return data ?? []
  },

  downloadBoundaryPlan: async (fieldId: number) => {
    // Return the boundary coordinates as a JSON blob download
    const { data, error } = await supabase
      .from('fields')
      .select('field_name, boundary_coordinates, area_acres')
      .eq('field_id', fieldId)
      .single()
    if (error) throw error
    return data
  },

  listStations: async () => {
    // last_known_lat/lng are needed by the mission planner: the base→field
    // transit starts at the station's landing pad, not at the field.
    // Only the stations this operator works at (an admin gets all of them).
    const [{ data, error }, mine] = await Promise.all([
      supabase
        .from('base_stations')
        .select('station_id, station_serial_no, display_name, status, last_known_lat, last_known_lng')
        .order('station_serial_no', { ascending: true }),
      operatorApi.myStationIds(),
    ])
    if (error) throw error
    const ids = new Set(mine)
    return (data ?? []).filter((s) => ids.has(s.station_id) && s.status !== 'Inactive')
  },

  /** Upload three generated `.waypoints` documents and verify the field in one
   *  go. Same storage layout and same `operator-actions` call as the manual
   *  upload path — only the bytes differ, because the planner wrote them. */
  /** The saved `.plan` (geofence + the operator's editable plan), or null. */
  loadPlanFile: async (path: string | null | undefined): Promise<string | null> => {
    if (!path || !path.endsWith('.plan')) return null
    const { data, error } = await supabase.storage.from('missions').download(path)
    if (error || !data) return null
    return data.text()
  },

  verifyFieldWithGeneratedMissions: async (
    fieldId: number,
    stationId: number,
    missions: { base_to_field: string; field_to_base: string; polygon_spray: string },
    planFile?: string | null,
  ) => {
    const colMap: Record<keyof typeof missions, string> = {
      base_to_field: 'base_to_field_file_path',
      field_to_base: 'field_to_base_file_path',
      polygon_spray: 'mission_file_path',
    }
    const patch: Record<string, string> = {}
    const stamp = Date.now()

    for (const key of Object.keys(missions) as Array<keyof typeof missions>) {
      const text = missions[key]
      if (!text || !text.startsWith('QGC WPL 110')) {
        throw new Error(`Generated ${key} mission is not a QGC WPL 110 document — refusing to upload it.`)
      }
      const path = `field_${fieldId}/${key}_${stamp}.waypoints`
      const { error: uploadErr } = await supabase.storage.from('missions')
        .upload(path, new Blob([text], { type: 'text/plain' }), {
          contentType: 'text/plain', cacheControl: '3600', upsert: false,
        })
      if (uploadErr) throw new Error(`Upload failed for ${key}: ${uploadErr.message}`)
      patch[colMap[key]] = path
    }

    if (planFile) {
      // the keep-in geofence the drone enforces, plus the plan for editing later
      JSON.parse(planFile)
      const path = `field_${fieldId}/exclusion_${stamp}.plan`
      const { error: planErr } = await supabase.storage.from('missions')
        .upload(path, new Blob([planFile], { type: 'application/json' }), {
          contentType: 'application/json', cacheControl: '3600', upsert: false,
        })
      if (planErr) throw new Error(`Upload failed for the geofence plan: ${planErr.message}`)
      patch.exclusion_file_path = path
    }

    return authPost('operator-actions', {
      action: 'verify_field', field_id: fieldId, station_id: stationId, ...patch,
    })
  },

  verifyField: async (fieldId: number, stationId: number, fd: FormData) => {
    // 1. Upload files to Supabase Storage
    const patch: any = {}
    const keys = ['base_to_field', 'field_to_base', 'polygon_spray', 'exclusion']
    const colMap: Record<string, string> = {
      'base_to_field': 'base_to_field_file_path',
      'field_to_base': 'field_to_base_file_path',
      'polygon_spray': 'mission_file_path',
      'exclusion':     'exclusion_file_path'
    }

    for (const key of keys) {
      const file = fd.get(key) as File | null
      if (file && file.size > 0) {
        const ext = file.name.split('.').pop() || 'waypoints'
        const path = `field_${fieldId}/${key}_${Date.now()}.${ext}`

        // Convert File to Blob explicitly for better compatibility
        const arrayBuffer = await file.arrayBuffer()
        const blob = new Blob([arrayBuffer], { type: file.type || 'application/octet-stream' })

        const { error: uploadErr } = await supabase.storage
          .from('missions')
          .upload(path, blob, {
            contentType: file.type || 'application/octet-stream',
            cacheControl: '3600',
            upsert: false
          })
        
        if (uploadErr) {
          console.error(`Upload error details for ${key}:`, JSON.stringify(uploadErr, null, 2))
          throw new Error(`Upload failed for ${key}: ${uploadErr.message}`)
        }
        patch[colMap[key]] = path
      }
    }

    // 2. Call Edge Function with the paths and station_id
    return authPost('operator-actions', { 
      action: 'verify_field', 
      field_id: fieldId, 
      station_id: stationId,
      ...patch
    })
  },

  // ── Bookings / Jobs ──────────────────────────────────────────────────────

  getTodayJobs: async () => {
    const today = istToday()

    const { data, error } = await supabase
      .from('bookings')
      .select(`
        booking_id, service_status, scheduled_start, scheduled_end,
        total_cost, created_at,
        booking_fields(spray_order, crop_variety, planting_date, fields(field_id, field_name, area_acres)),
        drones(drone_id, drone_serial_no, drone_companion_url),
        base_stations(station_id, station_serial_no, status)
      `)
      .gte('scheduled_start', today.start)
      .lt('scheduled_start', today.end)
      .order('scheduled_start', { ascending: true })

    if (error) throw error

    return (data ?? []).map((b) => {
      const fields = (b.booking_fields as unknown as Array<{ spray_order: number; crop_variety: string | null; planting_date: string | null; fields: { field_id: number; field_name: string; area_acres: number } }>) ?? []
      const totalAcres = fields.reduce((s, f) => s + Number(f.fields?.area_acres ?? 0), 0)
      const drone = b.drones as unknown as { drone_id: number; drone_serial_no: string; drone_companion_url: string | null } | null
      const station = b.base_stations as unknown as { station_id: number; station_serial_no: string; status: string } | null
      return {
        booking_id: b.booking_id,
        service_status: b.service_status,
        scheduled_start: b.scheduled_start,
        scheduled_end: b.scheduled_end,
        total_cost: b.total_cost,
        total_acres: totalAcres,
        field_count: fields.length,
        crops: fields.map((f) => ({
          field_name: f.fields?.field_name ?? '', crop_variety: f.crop_variety, planting_date: f.planting_date,
        })),
        created_at: b.created_at,
        drone_id: drone?.drone_id ?? null,
        drone_serial_no: drone?.drone_serial_no ?? null,
        drone_companion_url: drone?.drone_companion_url ?? null,
        station_id: station?.station_id ?? null,
        station_serial_no: station?.station_serial_no ?? null,
        station_status: station?.status ?? null,
      }
    })
  },

  getUpcomingJobs: async () => {
    const nextSevenDays = istDays(1, 7)

    const { data, error } = await supabase
      .from('bookings')
      .select(`
        booking_id, service_status, scheduled_start, scheduled_end,
        total_cost, created_at,
        booking_fields(spray_order, crop_variety, planting_date, fields(field_id, field_name, area_acres)),
        drones(drone_id, drone_serial_no, drone_companion_url),
        base_stations(station_id, station_serial_no, status)
      `)
      .gte('scheduled_start', nextSevenDays.start)
      .lt('scheduled_start', nextSevenDays.end)
      .in('service_status', ['Pending', 'Confirmed'])
      .order('scheduled_start', { ascending: true })

    if (error) throw error

    return (data ?? []).map((b) => {
      const fields = (b.booking_fields as unknown as Array<{ spray_order: number; crop_variety: string | null; planting_date: string | null; fields: { field_id: number; field_name: string; area_acres: number } }>) ?? []
      const totalAcres = fields.reduce((s, f) => s + Number(f.fields?.area_acres ?? 0), 0)
      const drone = b.drones as unknown as { drone_id: number; drone_serial_no: string; drone_companion_url: string | null } | null
      const station = b.base_stations as unknown as { station_id: number; station_serial_no: string; status: string } | null
      return {
        booking_id: b.booking_id,
        service_status: b.service_status,
        scheduled_start: b.scheduled_start,
        scheduled_end: b.scheduled_end,
        total_cost: b.total_cost,
        total_acres: totalAcres,
        field_count: fields.length,
        crops: fields.map((f) => ({
          field_name: f.fields?.field_name ?? '', crop_variety: f.crop_variety, planting_date: f.planting_date,
        })),
        created_at: b.created_at,
        drone_id: drone?.drone_id ?? null,
        drone_serial_no: drone?.drone_serial_no ?? null,
        drone_companion_url: drone?.drone_companion_url ?? null,
        station_id: station?.station_id ?? null,
        station_serial_no: station?.station_serial_no ?? null,
        station_status: station?.status ?? null,
      }
    })
  },

  getJobDetail: async (bookingId: number) => {
    const { data, error } = await supabase
      .from('bookings')
      .select(`
        booking_id, service_status, scheduled_start, scheduled_end,
        actual_start, actual_end, total_cost, notes, created_at,
        drones(drone_serial_no, operation_type),
        base_stations(station_serial_no),
        booking_fields(spray_order, fields(field_id, field_name, area_acres, is_verified))
      `)
      .eq('booking_id', bookingId)
      .single()
    if (error) throw error
    return data
  },

  getAllJobs: async () => {
    const { data, error } = await supabase
      .from('bookings')
      .select(`
        booking_id, service_status, scheduled_start, scheduled_end,
        total_cost, created_at,
        booking_fields(spray_order, crop_variety, planting_date, fields(field_id, field_name, area_acres)),
        drones(drone_id, drone_serial_no, drone_companion_url),
        base_stations(station_id, station_serial_no, status)
      `)
      .in('service_status', ['Pending', 'Confirmed', 'In_Progress', 'On_Hold'])
      .order('scheduled_start', { ascending: false })
      .limit(200)

    if (error) throw error

    return (data ?? []).map((b) => {
      const fields = (b.booking_fields as unknown as Array<{ spray_order: number; crop_variety: string | null; planting_date: string | null; fields: { field_id: number; field_name: string; area_acres: number } }>) ?? []
      const totalAcres = fields.reduce((s, f) => s + Number(f.fields?.area_acres ?? 0), 0)
      const drone = b.drones as unknown as { drone_id: number; drone_serial_no: string; drone_companion_url: string | null } | null
      const station = b.base_stations as unknown as { station_id: number; station_serial_no: string; status: string } | null
      return {
        booking_id: b.booking_id,
        service_status: b.service_status,
        scheduled_start: b.scheduled_start,
        scheduled_end: b.scheduled_end,
        total_cost: b.total_cost,
        total_acres: totalAcres,
        field_count: fields.length,
        crops: fields.map((f) => ({
          field_name: f.fields?.field_name ?? '', crop_variety: f.crop_variety, planting_date: f.planting_date,
        })),
        created_at: b.created_at,
        drone_id: drone?.drone_id ?? null,
        drone_serial_no: drone?.drone_serial_no ?? null,
        drone_companion_url: drone?.drone_companion_url ?? null,
        station_id: station?.station_id ?? null,
        station_serial_no: station?.station_serial_no ?? null,
        station_status: station?.status ?? null,
      }
    })
  },

  confirmBooking: (bookingId: number) =>
    authPost('operator-actions', { action: 'confirm_booking', booking_id: bookingId }),

  releaseHold: async (bookingId: number) => {
    const { error } = await supabase
      .from('bookings')
      .update({ service_status: 'Confirmed' })
      .eq('booking_id', bookingId)
      .eq('service_status', 'On_Hold')
    if (error) throw error
    return { ok: true }
  },

  /** Everything that would stop this booking, with the fixes for each. */
  launchCheck: async (bookingId: number): Promise<LaunchCheck> => {
    const { data, error } = await supabase.rpc('booking_launch_check', { p_booking_id: bookingId })
    if (error) throw error
    return data as LaunchCheck
  },

  swapChemical: (bookingId: number, oldId: number, newId: number, mlPerAcre?: number) =>
    staffRpc('booking_swap_chemical', {
      p_booking_id: bookingId, p_old_chemical_id: oldId, p_new_chemical_id: newId,
      p_ml_per_acre: mlPerAcre ?? null,
    }),

  reschedule: (bookingId: number, newStartIso: string) =>
    staffRpc('booking_reschedule', { p_booking_id: bookingId, p_new_start: newStartIso }),

  holdBooking: (bookingId: number, reason: string) =>
    staffRpc('booking_hold', { p_booking_id: bookingId, p_reason: reason }),

  launchBooking: (bookingId: number) =>
    authPost('operations-launch', { booking_id: bookingId }),

  getBookingOperations: async (bookingId: number) => {
    const { data: booking, error: bErr } = await supabase
      .from('bookings')
      .select('booking_id, service_status, actual_start, actual_end')
      .eq('booking_id', bookingId)
      .single()
    if (bErr) throw bErr

    const { data: ops, error: oErr } = await supabase
      .from('operations')
      .select(`
        operation_id, field_id, spray_order, status, current_phase,
        spray_progress_percent, refill_cycle, started_at, completed_at, updated_at, notes,
        fields(field_name, area_acres)
      `)
      .eq('booking_id', bookingId)
      .order('spray_order', { ascending: true })
    if (oErr) throw oErr

    const operations = (ops ?? []).map((op) => {
      const field = op.fields as unknown as ({ field_name: string; area_acres: number } | null)
      return {
        operation_id: op.operation_id,
        field_id: op.field_id,
        field_name: field?.field_name ?? '',
        area_acres: Number(field?.area_acres ?? 0),
        spray_order: op.spray_order,
        status: op.status,
        current_phase: op.current_phase,
        spray_progress_percent: op.spray_progress_percent,
        refill_cycle: op.refill_cycle,
        started_at: op.started_at,
        completed_at: op.completed_at,
        updated_at: op.updated_at,
        notes: op.notes,
      }
    })

    const allDone = operations.length > 0 &&
      operations.every((o) => ['Completed', 'Failed'].includes(o.status))

    return {
      booking_id: booking.booking_id,
      service_status: booking.service_status,
      actual_start: booking.actual_start,
      actual_end: booking.actual_end,
      operations,
      all_done: allDone,
    }
  },

  completeBooking: (bookingId: number) =>
    authPost('operator-actions', { action: 'complete_booking', booking_id: bookingId }),

  abortBooking: (bookingId: number) =>
    authPost('operator-actions', { action: 'abort_booking', booking_id: bookingId }),

  // ── Drones ───────────────────────────────────────────────────────────────

  getDrones: async () => {
    const { data, error } = await supabase
      .from('drones')
      .select('*, base_stations(station_serial_no, status)')
      .order('drone_id', { ascending: true })
    if (error) throw error
    return data ?? []
  },

  sendDroneCommand: async (
    drone: { drone_id: number; drone_companion_url: string | null },
    command: string,
    params?: { param1?: number; param2?: number; mode?: string },
  ) => {
    let baseUrl = drone.drone_companion_url
    if (!baseUrl) throw new Error('Drone companion URL not configured')

    // Normalise: convert ws(s):// to http(s):// and strip /ws suffix
    baseUrl = baseUrl.replace(/^wss:\/\//i, 'https://').replace(/^ws:\/\//i, 'http://')
    if (!/^https?:\/\//i.test(baseUrl)) {
      baseUrl = (baseUrl.includes('localhost') || baseUrl.includes('127.0.0.1')) ? `http://${baseUrl}` : `https://${baseUrl}`
    }

    const cleanUrl = baseUrl.replace(/\/ws\/?$/, '').replace(/\/$/, '')
    const cmdUpper = command.toUpperCase()
    let endpoint = `${cleanUrl}/command/${command.toLowerCase()}`
    let body: Record<string, unknown> | null = null

    if (cmdUpper === 'TAKEOFF') {
      body = { alt: params?.param1 ?? 10 }
    } else if (cmdUpper === 'SET_MODE' || cmdUpper === 'MODE' || cmdUpper === 'LOITER' || cmdUpper === 'HOLD') {
      endpoint = `${cleanUrl}/command/mode`
      const modeMap: Record<string, string> = { LOITER: 'LOITER', HOLD: 'BRAKE' }
      body = { mode: modeMap[cmdUpper] ?? params?.mode ?? 'GUIDED' }
    } else if (cmdUpper === 'SET_SPEED' || cmdUpper === 'SPEED') {
      endpoint = `${cleanUrl}/command/speed`
      body = { speed: params?.param1 ?? 5 }
    } else if (cmdUpper === 'SET_ALTITUDE' || cmdUpper === 'ALTITUDE') {
      endpoint = `${cleanUrl}/command/altitude`
      body = { alt: params?.param1 ?? 10 }
    } else if (cmdUpper === 'START_MISSION') {
      endpoint = `${cleanUrl}/mission/start`
    } else if (cmdUpper === 'GOTO') {
      endpoint = `${cleanUrl}/command/goto`
      body = { lat: params?.param1, lon: params?.param2 }
    }

    // For commands with a body, send JSON; for simple commands (ARM, DISARM,
    // KILL, RTL, LAND, etc.) send a plain POST to avoid CORS preflight.
    const fetchOpts: RequestInit = { method: 'POST' }
    if (body) {
      fetchOpts.headers = { 'Content-Type': 'application/json' }
      fetchOpts.body = JSON.stringify(body)
    }

    const res = await fetch(endpoint, fetchOpts)

    if (!res.ok) {
      const data = await res.json().catch(() => ({}))
      throw new Error(data.detail || `Command failed with status ${res.status}`)
    }
    return res.json().catch(() => ({ ok: true }))
  },
}
