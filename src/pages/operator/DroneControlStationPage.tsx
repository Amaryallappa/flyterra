import { useEffect, useMemo } from 'react'
import { Link, useParams } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { ArrowLeft } from 'lucide-react'
import { supabase } from '@/api/supabase'
import { EmptyState, ErrorState, PageLoader } from '@/components/ui'
import { useAuth } from '@/contexts/AuthContext'
import { companionHttpUrl } from '@/utils/companionUrl'
import stationHtml from './droneGcs.html?raw'

interface DroneRow {
  drone_id: number
  drone_serial_no: string
  drone_companion_url: string | null
}

/**
 * The full-screen ground control station for one drone.
 *
 * It used to be a public file that took the drone's address from the link, so
 * anyone could open it and a crafted link could point it anywhere. Now it sits
 * behind the operator sign-in, the link carries only a drone number, and the
 * address is read from that drone's row, subject to the same database rules as
 * every other page.
 */
export default function DroneControlStationPage() {
  const droneId = Number(useParams<{ id: string }>().id)
  const { user } = useAuth()
  const validId = Number.isInteger(droneId) && droneId > 0

  const { data: drone, isLoading, error, refetch } = useQuery({
    queryKey: ['drone-control-station', droneId],
    enabled: validId,
    // A reconnect must not reload the station in the middle of a flight.
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    staleTime: Infinity,
    gcTime: 0,
    queryFn: async (): Promise<DroneRow | null> => {
      const { data, error } = await supabase.from('drones')
        .select('drone_id, drone_serial_no, drone_companion_url')
        .eq('drone_id', droneId).maybeSingle()
      if (error) throw error
      return data
    },
  })

  const url = companionHttpUrl(drone?.drone_companion_url)

  const html = useMemo(() => {
    if (!url) return null
    // `<` is escaped so no value can close the script tag it is written into.
    const config = JSON.stringify({ url }).replace(/</g, '\\u003c')
    return stationHtml.replace('/*__GCS_CONFIG__*/', () => `window.GCS_CONFIG = ${config};`)
  }, [url])

  const serial = drone?.drone_serial_no
  useEffect(() => {
    if (!serial) return
    const before = document.title
    document.title = `${serial} control station`
    return () => { document.title = before }
  }, [serial])

  return (
    <div className="h-screen flex flex-col bg-neutral-950">
      <header className="h-11 shrink-0 flex items-center gap-3 px-3 sm:px-4 text-sm text-white border-b border-white/10">
        <Link to="/operator/drones" className="flex items-center gap-1.5 text-neutral-300 hover:text-white whitespace-nowrap">
          <ArrowLeft size={15} aria-hidden /> Drones
        </Link>
        <h1 className="!text-white font-semibold truncate">{serial ? `${serial} control station` : 'Control station'}</h1>
        <span className="hidden sm:inline ml-auto text-xs text-neutral-400 truncate">
          Commands sent here act on the real aircraft
        </span>
      </header>

      {html ? (
        <iframe
          title={`Ground control station for ${serial}`}
          srcDoc={html}
          allow="autoplay; fullscreen"
          className="flex-1 w-full border-0"
        />
      ) : (
        <main className="flex-1 flex items-center justify-center bg-[#F8F9FA] p-4">
          {isLoading ? <PageLoader /> : error ? (
            <ErrorState title="We could not load this drone" error={error} onRetry={() => refetch()} />
          ) : !drone ? (
            <EmptyState title="Drone not found" description="It may have been removed, or it is not one you can control." />
          ) : (
            <EmptyState
              title={`${serial} has no usable control address`}
              description={user?.role === 'Admin'
                ? 'Edit the drone under Admin, Drones and enter its companion address, starting with https://.'
                : "Ask an admin to enter this drone's companion address under Drones."}
            />
          )}
        </main>
      )}
    </div>
  )
}
