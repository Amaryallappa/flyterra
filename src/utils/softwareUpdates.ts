/**
 * The rules of the Software updates page that are not about drawing it:
 * reading a release's .json file, comparing versions, and putting the state of
 * a unit into words. The server decides everything that matters; this only
 * shows it and catches wrong files before they are uploaded.
 */

export type UnitKind = 'drone' | 'station'
export type ReleaseStatus = 'draft' | 'published' | 'paused' | 'withdrawn'
export type UpdateState =
  'requested' | 'downloading' | 'installing' | 'succeeded' | 'failed' | 'rolled_back' | 'cancelled'

export interface Manifest {
  kind: UnitKind
  board: string
  version: string
  file: string
  size: number
  sha256: string
  signature: string
}

const VERSION = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/

/** The .json that tools/release.py writes beside an update. Throws with a
 *  sentence for the person who picked the file. */
export function readManifest(text: string): Manifest {
  let m: Record<string, unknown>
  try {
    m = JSON.parse(text)
  } catch {
    throw new Error('The .json file cannot be read.')
  }
  if (m?.format !== 'hecterra-release-v1') {
    throw new Error('That .json file does not belong to an update made with tools/release.py.')
  }
  const ok = (m.kind === 'drone' || m.kind === 'station')
    && typeof m.board === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(m.board)
    && typeof m.version === 'string' && VERSION.test(m.version)
    && typeof m.file === 'string' && m.file !== ''
    && typeof m.size === 'number' && Number.isInteger(m.size) && m.size > 0
    && typeof m.sha256 === 'string' && /^[0-9a-f]{64}$/.test(m.sha256)
    && typeof m.signature === 'string' && m.signature !== ''
  if (!ok) throw new Error('The .json file is incomplete. Make the update again with tools/release.py.')
  return m as unknown as Manifest
}

/** Where the file goes in storage. The checksum is in the name, so two builds
 *  of one version never overwrite each other. */
export function storagePath(m: Manifest): string {
  return `${m.kind}/${m.board}/${m.version}-${m.sha256.slice(0, 12)}${m.kind === 'drone' ? '.tar.gz' : '.bin'}`
}

/** Below 0 when `a` is older than `b`. 2027.10.0 is newer than 2027.9.0. */
export function compareVersions(a: string, b: string): number {
  const x = a.split('.').map(Number)
  const y = b.split('.').map(Number)
  for (let i = 0; i < 3; i++) {
    if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0)
  }
  return 0
}

export const isRunning = (s: UpdateState) => s === 'requested' || s === 'downloading' || s === 'installing'

export interface UnitView {
  /** Null: no approved device behind this drone or station. */
  registered: boolean
  running_version: string | null
  checked_at: string | null
  answer: string | null
  active: { state: UpdateState; version: string; progress_pct: number; updated_at: string } | null
}

export interface UnitLine {
  tone: 'neutral' | 'green' | 'amber' | 'red' | 'blue'
  label: string
  detail?: string
}

const QUIET_MS = 30 * 60_000

/** One line for the "State" column. */
export function describeUnit(u: UnitView, now: number): UnitLine {
  if (!u.registered) {
    return { tone: 'neutral', label: 'Not registered', detail: 'It has not registered itself as a device yet.' }
  }
  if (!u.running_version || !u.checked_at) {
    return {
      tone: 'neutral', label: 'No version yet',
      detail: 'Install software with the update feature on it once by hand.',
    }
  }
  const silent = now - Date.parse(u.checked_at) > QUIET_MS
  if (u.active) {
    const { state, version } = u.active
    if (state === 'requested') {
      if (silent) return { tone: 'amber', label: `${version} is waiting`, detail: 'The unit is offline. It installs when it is back.' }
      const why = u.answer?.startsWith('waiting: ') ? u.answer.slice(9) : null
      return {
        tone: 'amber', label: `${version} is waiting`,
        detail: why ? `Waiting because ${why}.` : 'It asks for updates every 10 minutes.',
      }
    }
    if (now - Date.parse(u.active.updated_at) > QUIET_MS) {
      return { tone: 'amber', label: `${version}: no word`, detail: 'It stopped reporting half way. It tries again when it is back.' }
    }
    return state === 'downloading'
      ? { tone: 'blue', label: `Downloading ${version}`, detail: `${u.active.progress_pct}%` }
      : { tone: 'blue', label: `Installing ${version}`, detail: 'It restarts and proves itself; this takes a few minutes.' }
  }
  if (silent) return { tone: 'neutral', label: 'Offline', detail: u.answer ?? undefined }
  if (u.answer === 'up to date') return { tone: 'green', label: 'Up to date' }
  return { tone: 'neutral', label: 'No update due', detail: u.answer ?? undefined }
}

export const STATE_WORDS: Record<UpdateState, string> = {
  requested: 'Waiting',
  downloading: 'Downloading',
  installing: 'Installing',
  succeeded: 'Installed',
  failed: 'Failed',
  rolled_back: 'Undone',
  cancelled: 'Cancelled',
}
