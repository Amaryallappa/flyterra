import { useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Circle, Film, Loader2, Pause, Play, Square } from 'lucide-react'
import { supabase } from '@/api/supabase'
import { cn } from '@/utils/cn'

/**
 * Admin only. The drone records its camera on its own computer, 24/7, until the
 * admin switches recording off here. Supabase keeps only the list of files.
 * Pressing Play asks the drone to play the file from its own disk; the pictures
 * come back on the private channel drone-playback:<id>, which only admins open.
 */

interface Recording {
  recording_id: number
  file_name: string
  started_at: string
  duration_s: number
  size_bytes: number
  recording: boolean
  /** set for the one-file video of a whole booking */
  booking_id: number | null
}

const KEEP_ALIVE_MS = 10_000

function mins(s: number) {
  const m = Math.floor(s / 60)
  return `${m}:${String(Math.floor(s % 60)).padStart(2, '0')}`
}
function mb(b: number) {
  return `${(b / 1e6).toFixed(1)} MB`
}
function when(iso: string) {
  return new Date(iso).toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit',
  })
}

function RecordingSwitch({ droneId }: { droneId: number }) {
  const qc = useQueryClient()
  const q = useQuery({
    queryKey: ['drone-recording-enabled', droneId],
    queryFn: async () => {
      const { data, error } = await supabase.from('drones')
        .select('video_recording_enabled,video_recording_mode').eq('drone_id', droneId).single()
      if (error) throw error
      return {
        on: !!data.video_recording_enabled,
        mode: (data.video_recording_mode === 'bookings' ? 'bookings' : 'all') as 'all' | 'bookings',
      }
    },
  })
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState('')
  const on = q.data?.on ?? false
  const mode = q.data?.mode ?? 'all'

  const save = async (patch: Record<string, unknown>) => {
    setSaving(true); setErr('')
    const { error } = await supabase.from('drones').update(patch).eq('drone_id', droneId)
    setSaving(false)
    if (error) setErr(error.message)
    void qc.invalidateQueries({ queryKey: ['drone-recording-enabled', droneId] })
  }
  const toggle = () => save({ video_recording_enabled: !on })


  return (
    <div className="space-y-2">
    <div className="flex items-center justify-between gap-3">
      <div>
        <p className="text-sm font-medium text-neutral-800 flex items-center gap-1.5">
          <Circle size={10} className={on ? 'fill-red-500 text-red-500' : 'text-neutral-400'} aria-hidden />
          {!on ? 'Recording off' : mode === 'all' ? 'Recording on (24/7)' : 'Recording on (bookings only)'}
        </p>
        <p className="text-xs text-neutral-500">
          Saved on the drone computer only. The drone starts or stops within 10 seconds.
        </p>
        {err && <p className="text-xs text-red-600 mt-1">{err}</p>}
      </div>
      <button type="button" role="switch" aria-checked={on} aria-label="Recording"
        disabled={q.isLoading || saving} onClick={toggle}
        className={cn('relative inline-flex h-6 w-11 shrink-0 rounded-full transition-colors disabled:opacity-50',
          on ? 'bg-red-500' : 'bg-neutral-300')}>
        <span className={cn('inline-block h-5 w-5 rounded-full bg-white shadow transform transition mt-0.5',
          on ? 'translate-x-5' : 'translate-x-0.5')} />
      </button>
    </div>
    <div className={cn('flex items-center justify-between gap-3 rounded-lg border border-neutral-200 px-3 py-2', !on && 'opacity-60')}>
      <div>
        <p className="text-sm font-medium text-neutral-800">
          {mode === 'all' ? 'Record all the time' : 'Record bookings only'}
        </p>
        <p className="text-[11px] text-neutral-500">
          {mode === 'all'
            ? 'One full file per booking, half-hour files in between.'
            : 'Only one full file per booking, from start to end.'}
        </p>
      </div>
      <button type="button" role="switch" aria-checked={mode === 'all'} aria-label="Record all the time"
        disabled={q.isLoading || saving}
        onClick={() => save({ video_recording_mode: mode === 'all' ? 'bookings' : 'all' })}
        className={cn('relative inline-flex h-6 w-11 shrink-0 rounded-full transition-colors disabled:opacity-50',
          mode === 'all' ? 'bg-red-500' : 'bg-neutral-300')}>
        <span className={cn('inline-block h-5 w-5 rounded-full bg-white shadow transform transition mt-0.5',
          mode === 'all' ? 'translate-x-5' : 'translate-x-0.5')} />
      </button>
    </div>
    </div>
  )
}

function Player({ droneId, rec, onClose }: { droneId: number; rec: Recording; onClose: () => void }) {
  const [src, setSrc] = useState<string | null>(null)
  const [t, setT] = useState(0)
  const [state, setState] = useState<'asking' | 'playing' | 'paused' | 'ended' | 'error'>('asking')
  const [msg, setMsg] = useState('')
  const session = useRef<string | null>(null)
  const duration = Number(rec.duration_s) || 0

  const start = async (from: number) => {
    setState('asking'); setMsg('')
    const { data, error } = await supabase.rpc('play_drone_recording',
      { p_recording_id: rec.recording_id, p_start_s: Math.max(0, Math.floor(from)) })
    if (error) { setState('error'); setMsg(error.message); return }
    session.current = data as string
  }
  const stop = async () => {
    const s = session.current
    session.current = null
    if (s) await supabase.rpc('keep_drone_playback', { p_session_id: s, p_stop: true })
  }

  useEffect(() => {
    let live = true
    const channel = supabase
      .channel(`drone-playback:${droneId}`, { config: { private: true } })
      .on('broadcast', { event: 'frame' }, ({ payload }) => {
        if (!live || !payload || payload.session !== session.current) return
        if (payload.error) { setState('error'); setMsg(String(payload.error)); return }
        if (typeof payload.t_s === 'number') setT(payload.t_s)
        if (payload.ended) { setState('ended'); session.current = null; return }
        if (typeof payload.jpeg === 'string') {
          setSrc(`data:image/jpeg;base64,${payload.jpeg}`)
          setState('playing')
        }
      })
    void supabase.realtime.setAuth().then(() => {
      if (!live) return
      channel.subscribe((status) => {
        if (status === 'SUBSCRIBED') void start(0)
        if (status === 'CHANNEL_ERROR' && live) { setState('error'); setMsg('Only an admin can watch recordings.') }
      })
    })
    const keep = setInterval(() => {
      if (session.current) void supabase.rpc('keep_drone_playback', { p_session_id: session.current })
    }, KEEP_ALIVE_MS)
    const quiet = setInterval(() => {
      // no answer from the drone after asking: it is probably switched off
      setState((s) => {
        if (s === 'asking') setMsg('Waiting for the drone… it must be switched on to play its recordings.')
        return s
      })
    }, 12_000)
    return () => {
      live = false
      clearInterval(keep); clearInterval(quiet)
      void stop()
      void supabase.removeChannel(channel)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [droneId, rec.recording_id])

  return (
    <div className="rounded-xl border border-neutral-200 p-3 space-y-2">
      <div className="flex items-center justify-between">
        <p className="text-sm font-medium text-neutral-800">{when(rec.started_at)} · {mins(duration)}</p>
        <button type="button" onClick={onClose} className="text-xs text-neutral-500 hover:text-neutral-800">Close</button>
      </div>
      <div className="relative h-56 rounded-lg bg-neutral-900 overflow-hidden flex items-center justify-center">
        {src
          ? <img src={src} alt="Recording" className="w-full h-full object-contain" />
          : state !== 'error' && <Loader2 className="animate-spin text-neutral-500" size={20} aria-hidden />}
        {state === 'error' && <p className="text-sm text-red-300 px-4 text-center">{msg}</p>}
        {state === 'ended' && (
          <span className="absolute bottom-2 left-2 text-[10px] text-white bg-black/60 px-2 py-0.5 rounded-full">End of file</span>
        )}
      </div>
      {msg && state === 'asking' && <p className="text-xs text-neutral-500">{msg}</p>}
      <div className="flex items-center gap-2">
        {state === 'playing' ? (
          <button type="button" aria-label="Pause" className="btn-secondary px-2 py-1"
            onClick={() => { void stop(); setState('paused') }}><Pause size={14} /></button>
        ) : (
          <button type="button" aria-label="Play" className="btn-secondary px-2 py-1"
            onClick={() => void start(state === 'ended' ? 0 : t)}><Play size={14} /></button>
        )}
        <button type="button" aria-label="Stop" className="btn-secondary px-2 py-1"
          onClick={() => { void stop(); setState('paused'); setT(0); setSrc(null) }}><Square size={14} /></button>
        <input type="range" min={0} max={Math.max(1, Math.floor(duration))} step={1} value={Math.floor(t)}
          aria-label="Position" className="flex-1"
          onChange={(e) => setT(Number(e.target.value))}
          onMouseUp={() => void start(t)} onTouchEnd={() => void start(t)}
          onKeyUp={() => void start(t)} />
        <span className="text-xs tabular-nums text-neutral-500 w-20 text-right">{mins(t)} / {mins(duration)}</span>
      </div>
    </div>
  )
}

export function DroneRecordings({ droneId }: { droneId: number }) {
  const [open, setOpen] = useState<Recording | null>(null)
  const q = useQuery({
    queryKey: ['drone-recordings', droneId],
    refetchInterval: 30_000,
    queryFn: async () => {
      const { data, error } = await supabase.from('drone_recordings')
        .select('recording_id,file_name,started_at,duration_s,size_bytes,recording,booking_id')
        .eq('drone_id', droneId).is('deleted_at', null)
        .order('started_at', { ascending: false }).limit(200)
      if (error) throw error
      return (data ?? []) as Recording[]
    },
  })
  const list = q.data ?? []
  const total = list.reduce((a, r) => a + Number(r.size_bytes || 0), 0)

  return (
    <div className="space-y-3">
      <RecordingSwitch droneId={droneId} />
      {open && <Player key={open.recording_id} droneId={droneId} rec={open} onClose={() => setOpen(null)} />}
      <div>
        <p className="text-[11px] font-bold uppercase tracking-wide text-neutral-400 flex items-center gap-1.5">
          <Film size={12} aria-hidden /> Old recordings {list.length > 0 && `· ${list.length} files · ${mb(total)}`}
        </p>
        {q.isLoading ? (
          <div className="py-4 flex justify-center"><Loader2 className="animate-spin text-neutral-300" size={16} /></div>
        ) : list.length === 0 ? (
          <p className="text-sm text-neutral-400 py-3">No recordings yet. They appear here when the drone is switched on with recording on.</p>
        ) : (
          <ul className="mt-2 max-h-64 overflow-y-auto divide-y divide-neutral-100 rounded-lg border border-neutral-200">
            {list.map((r) => (
              <li key={r.recording_id} className="flex items-center justify-between px-3 py-2 text-sm">
                <span className="text-neutral-700">
                  {r.booking_id != null && (
                    <span className="mr-2 inline-block rounded bg-brand-50 px-1.5 py-0.5 text-[11px] font-semibold text-brand-700">
                      Booking #{r.booking_id} · full job
                    </span>
                  )}
                  {when(r.started_at)} <span className="text-neutral-400">· {mins(Number(r.duration_s))} · {mb(Number(r.size_bytes))}</span>
                  {r.recording && <span className="ml-2 text-[10px] text-red-600 font-medium">recording now</span>}
                </span>
                <button type="button" className="btn-secondary px-2 py-1 text-xs flex items-center gap-1"
                  onClick={() => setOpen(r)}>
                  <Play size={12} aria-hidden /> Play
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}
