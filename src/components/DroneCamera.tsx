import { useEffect, useState } from 'react'
import { Loader2, Video, VideoOff } from 'lucide-react'
import { supabase } from '@/api/supabase'

/** The drone stops sending 30 s after the last ask. */
const ASK_EVERY_MS = 10_000
/** After this long without a picture, the old one is taken away. */
const STALE_MS = 6_000

/**
 * The drone's camera. The drone sends pictures through Supabase Realtime, on a
 * private channel that only operators and admins can open, and only while this
 * is on the screen. There is no address to set up.
 */
export function DroneCamera({ droneId, serial }: { droneId: number; serial: string }) {
  const [frame, setFrame] = useState<{ src: string; simulated: boolean } | null>(null)
  const [state, setState] = useState<'waiting' | 'live' | 'quiet' | 'refused'>('waiting')

  useEffect(() => {
    setFrame(null)
    setState('waiting')
    let live = true
    let quiet: ReturnType<typeof setTimeout> | undefined
    let refused = false

    const expectPicture = (ms: number) => {
      clearTimeout(quiet)
      quiet = setTimeout(() => {
        if (refused) return
        setFrame(null)
        setState('quiet')
      }, ms)
    }
    const ask = () => {
      if (document.hidden) return
      void supabase.rpc('watch_drone_video', { p_drone_id: droneId }).then(({ error }) => {
        if (error && live) console.warn('camera request failed', error.message)
      })
    }

    const channel = supabase
      .channel(`drone-video:${droneId}`, { config: { private: true } })
      .on('broadcast', { event: 'frame' }, ({ payload }) => {
        if (typeof payload?.jpeg !== 'string') return
        setFrame({ src: `data:image/jpeg;base64,${payload.jpeg}`, simulated: !!payload.simulated })
        setState('live')
        expectPicture(STALE_MS)
      })
    // The private channel is checked with the signed-in person's own token.
    void supabase.realtime.setAuth().then(() => {
      if (!live) return
      channel.subscribe((status) => {
        if (!live) return
        refused = status === 'CHANNEL_ERROR'
        if (refused) setState('refused')
      })
    })

    ask()
    expectPicture(15_000)
    const timer = setInterval(ask, ASK_EVERY_MS)
    document.addEventListener('visibilitychange', ask)
    return () => {
      live = false
      clearInterval(timer)
      clearTimeout(quiet)
      document.removeEventListener('visibilitychange', ask)
      void supabase.removeChannel(channel)
    }
  }, [droneId])

  if (frame) {
    return (
      <div className="relative h-full min-h-[180px] rounded-xl overflow-hidden bg-neutral-900">
        <img src={frame.src} alt={`Camera of ${serial}`} className="w-full h-full object-contain" />
        <span className="absolute bottom-2 left-2 text-[10px] font-medium text-white bg-black/60 px-2 py-0.5
                         rounded-full flex items-center gap-1">
          <Video size={10} aria-hidden /> {frame.simulated ? 'Simulated camera' : 'Live camera'}
        </span>
      </div>
    )
  }

  return (
    <div className="h-full min-h-[180px] rounded-xl border border-dashed border-neutral-300 bg-neutral-50
                    flex flex-col items-center justify-center text-center p-4">
      {state === 'waiting'
        ? <Loader2 size={20} className="text-neutral-400 animate-spin" aria-hidden />
        : <VideoOff size={20} className="text-neutral-400" aria-hidden />}
      <p className="text-sm font-medium text-neutral-600 mt-2">
        {state === 'waiting' ? 'Connecting to the camera…'
          : state === 'refused' ? 'The camera connection was refused' : 'No picture from the drone'}
      </p>
      {state !== 'waiting' && (
        <p className="text-xs text-neutral-500 mt-1">
          {state === 'refused' ? 'Sign out and in again, then reopen this page.'
            : `${serial} is switched off or has no camera. The picture appears here by itself.`}
        </p>
      )}
    </div>
  )
}
