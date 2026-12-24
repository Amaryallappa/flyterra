/**
 * Over-the-air software updates of the drones and base stations.
 *
 * The rules (who gets what, and when) are in the database functions of
 * 20261224_software_updates.sql in the station and drone repository. The units
 * check the owner's signature themselves, so this page can only offer them
 * files that were signed on the owner's computer.
 */
import { supabase } from './supabase'
import {
  readManifest, storagePath,
  type Manifest, type ReleaseStatus, type UnitKind, type UnitView, type UpdateState,
} from '@/utils/softwareUpdates'

export interface Release {
  release_id: number
  kind: UnitKind
  board: string
  version: string
  size_bytes: number
  notes: string
  status: ReleaseStatus
  rollout_pct: number
  created_at: string
  published_at: string | null
}

export interface UpdateRow {
  update_id: number
  release_id: number
  drone_id: number | null
  station_id: number | null
  version: string
  from_version: string | null
  state: UpdateState
  progress_pct: number
  note: string | null
  requested_by: string | null
  created_at: string
  updated_at: string
}

export interface Unit extends UnitView {
  kind: UnitKind
  id: number
  name: string
  board: string | null
  auto_update: boolean
  active: UpdateRow | null
}

export interface SoftwareOverview {
  units: Unit[]
  releases: Release[]
  history: UpdateRow[]
}

const UPDATE_COLUMNS =
  'update_id, release_id, drone_id, station_id, from_version, state, progress_pct, note, requested_by, created_at, updated_at'
const ACTIVE = ['requested', 'downloading', 'installing']

/** Supabase's answer when the tables of this feature are not there yet. */
const NOT_INSTALLED = new Set(['42P01', '42703', 'PGRST200', 'PGRST202', 'PGRST204', 'PGRST205'])

function check<T>({ data, error }: { data: T | null; error: { code?: string } | null }): T {
  if (error) {
    if (NOT_INSTALLED.has(error.code ?? '')) {
      throw new Error('The database is not ready for software updates yet: apply the migration 20261224_software_updates.sql first.')
    }
    throw error
  }
  return data as T
}

async function sha256Hex(file: File): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', await file.arrayBuffer())
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('')
}

/** Finds the .json and the file it speaks of among the picked files, and checks
 *  that they belong together. */
export async function pickRelease(files: File[]): Promise<{ manifest: Manifest; file: File }> {
  const jsons = files.filter((f) => f.name.endsWith('.json'))
  if (files.length !== 2 || jsons.length !== 1) {
    throw new Error('Pick exactly two files: the update (.bin or .tar.gz) and its .json.')
  }
  const manifest = readManifest(await jsons[0].text())
  const file = files.find((f) => f !== jsons[0])!
  if (file.size !== manifest.size || (await sha256Hex(file)) !== manifest.sha256) {
    throw new Error(`${file.name} is not the file that was signed for version ${manifest.version}.`)
  }
  return { manifest, file }
}

export const softwareApi = {
  overview: async (): Promise<SoftwareOverview> => {
    const [drones, stations, devices, releases, running, recent] = await Promise.all([
      supabase.from('drones').select('drone_id, drone_serial_no, auto_update').order('drone_id'),
      supabase.from('base_stations').select('station_id, station_serial_no, display_name, auto_update').order('station_id'),
      supabase.from('devices')
        .select('drone_id, station_id, running_version, board, update_checked_at, update_answer').eq('status', 'active'),
      supabase.from('software_releases')
        .select('release_id, kind, board, version, size_bytes, notes, status, rollout_pct, created_at, published_at')
        .order('release_id', { ascending: false }),
      supabase.from('software_updates').select(UPDATE_COLUMNS).in('state', ACTIVE),
      supabase.from('software_updates').select(UPDATE_COLUMNS).order('update_id', { ascending: false }).limit(50),
    ])
    const releaseRows = check(releases) as Release[]
    const versions = new Map(releaseRows.map((r) => [r.release_id, r.version]))
    const withVersion = (rows: Omit<UpdateRow, 'version'>[]): UpdateRow[] =>
      rows.map((r) => ({ ...r, version: versions.get(r.release_id) ?? '?' }))
    const active = withVersion(check(running) as unknown as Omit<UpdateRow, 'version'>[])
    const deviceRows = check(devices)

    const unit = (kind: UnitKind, id: number, name: string, auto_update: boolean): Unit => {
      const key = kind === 'drone' ? 'drone_id' : 'station_id'
      const device = deviceRows.find((d) => d[key] === id)
      return {
        kind, id, name, auto_update,
        registered: !!device,
        running_version: device?.running_version ?? null,
        board: device?.board ?? null,
        checked_at: device?.update_checked_at ?? null,
        answer: device?.update_answer ?? null,
        active: active.find((u) => u[key] === id) ?? null,
      }
    }
    return {
      units: [
        ...check(drones).map((d) => unit('drone', d.drone_id, d.drone_serial_no, d.auto_update)),
        ...check(stations).map((s) => unit('station', s.station_id, s.display_name || s.station_serial_no, s.auto_update)),
      ],
      releases: releaseRows,
      history: withVersion(check(recent) as unknown as Omit<UpdateRow, 'version'>[]),
    }
  },

  /** Switch auto-update for one unit, or for every unit of a kind. */
  setAutoUpdate: async (kind: UnitKind, ids: number[], on: boolean): Promise<void> => {
    const [table, key] = kind === 'drone' ? ['drones', 'drone_id'] : ['base_stations', 'station_id']
    const rows = check(await supabase.from(table).update({ auto_update: on }).in(key, ids).select(key))
    // Row-level security answers a refused change with "no rows", not an error.
    if ((rows as unknown[]).length !== ids.length) throw new Error('The change was not accepted. Please sign in again.')
  },

  upload: async (manifest: Manifest, file: File, notes: string): Promise<void> => {
    const path = storagePath(manifest)
    const { error } = await supabase.storage.from('releases')
      .upload(path, file, { contentType: 'application/octet-stream', upsert: false })
    // Already there from an attempt that broke off: the checksum is in the name.
    const exists = error && /exists|duplicate/i.test(error.message)
    if (error && !exists) throw error
    check(await supabase.from('software_releases').insert({
      kind: manifest.kind, board: manifest.board, version: manifest.version, storage_path: path,
      size_bytes: manifest.size, sha256: manifest.sha256, signature: manifest.signature, notes: notes.trim(),
    }))
  },

  updateRelease: async (id: number, patch: { status?: ReleaseStatus; rollout_pct?: number }): Promise<void> => {
    check(await supabase.from('software_releases').update(patch).eq('release_id', id).select('release_id').single())
  },

  updateNow: async (releaseId: number, unit: Pick<Unit, 'kind' | 'id'>): Promise<void> => {
    check(await supabase.rpc('request_software_update', {
      p_release_id: releaseId,
      p_drone_id: unit.kind === 'drone' ? unit.id : null,
      p_station_id: unit.kind === 'station' ? unit.id : null,
    }))
  },

  cancel: async (updateId: number): Promise<void> => {
    check(await supabase.rpc('cancel_software_update', { p_update_id: updateId }))
  },
}
