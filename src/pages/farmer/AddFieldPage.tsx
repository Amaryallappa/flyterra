import { useState, useEffect, useRef, useMemo, useCallback } from 'react'
import { useNavigate } from 'react-router-dom'
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import { MapContainer, useMap } from 'react-leaflet'
import { SatelliteTiles } from '@/components/SatelliteTiles'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import '@geoman-io/leaflet-geoman-free'
import '@geoman-io/leaflet-geoman-free/dist/leaflet-geoman.css'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { fieldsApi, Field } from '@/api/fields'
import {
  checkPoint, listStationCoverage,
  type CoverageCheck, type StationCoverage,
} from '@/api/coverage'
import toast from 'react-hot-toast'
import { parseLatLng, searchPlaces, type PlaceHit } from '@/utils/geocode'
import { apiErrorMsg } from '@/api/client'
import {
  ArrowLeft, Info, CheckCircle2, AlertTriangle, Loader2, Radio, Crosshair, MapPin,
  LocateFixed, LocateOff,
} from 'lucide-react'

const schema = z.object({
  field_name: z.string().min(2, 'Enter a field name'),
  crop_type:  z.string().min(2, 'Enter crop type'),
})
type Form = z.infer<typeof schema>

/** Geographic centre of India — where the map starts if we have nothing better. */
const INDIA_CENTRE: [number, number] = [20.5937, 78.9629]

/** Everything the farmer has typed or drawn, kept across a reload. The customer
 *  asked that gaining location permission "refresh page with holding any data" —
 *  we re-run the lookup in place rather than reloading, but a real reload (or a
 *  browser killing the tab on a phone) must not cost them a drawn boundary
 *  either. sessionStorage, so it dies with the tab and never leaks between
 *  farmers on a shared device. */
const DRAFT_KEY = 'hecterra:add-field-draft'

interface Draft {
  field_name?: string
  crop_type?: string
  boundary?: Array<[number, number]>
}

function readDraft(): Draft {
  try {
    const raw = sessionStorage.getItem(DRAFT_KEY)
    if (!raw) return {}
    const d = JSON.parse(raw) as Draft
    return d && typeof d === 'object' ? d : {}
  } catch { return {} }
}

function writeDraft(d: Draft) {
  try { sessionStorage.setItem(DRAFT_KEY, JSON.stringify(d)) } catch { /* private mode */ }
}

function clearDraft() {
  try { sessionStorage.removeItem(DRAFT_KEY) } catch { /* ignore */ }
}

/** Area of a drawn polygon in acres. Planar approximation: fine for a field,
 *  wrong for a county, and the drone rules cap a field long before that. */
function calculateArea(coords: Array<[number, number]>): number {
  if (coords.length < 3) return 0
  let area = 0
  const R = 6371000 // Earth radius in meters
  const toRad = Math.PI / 180

  for (let i = 0; i < coords.length; i++) {
    const p1 = coords[i]
    const p2 = coords[(i + 1) % coords.length]
    const x1 = p1[1] * toRad * Math.cos(p1[0] * toRad) * R
    const y1 = p1[0] * toRad * R
    const x2 = p2[1] * toRad * Math.cos(p2[0] * toRad) * R
    const y2 = p2[0] * toRad * R
    area += (x1 * y2 - x2 * y1)
  }
  return (Math.abs(area) / 2) / 4046.86
}

/** Mean of the drawn corners. The same thing `boundary_centroid()` computes in
 *  Postgres, so the coverage preview and the stored assignment agree. */
function centroidOf(coords: Array<[number, number]>): { lat: number; lng: number } | null {
  if (!coords.length) return null
  const lat = coords.reduce((s, c) => s + c[0], 0) / coords.length
  const lng = coords.reduce((s, c) => s + c[1], 0) / coords.length
  return { lat, lng }
}

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value)
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms)
    return () => clearTimeout(t)
  }, [value, ms])
  return v
}

// ── Geolocation ───────────────────────────────────────────────────────────────

type GeoStatus = 'idle' | 'locating' | 'granted' | 'denied' | 'unavailable' | 'error'

export interface UserPosition { lat: number; lng: number; accuracy: number }

/** How long we keep waiting for a farmer to change their mind in Settings
 *  before giving up. Long enough to leave the tab, flip the switch and come
 *  back; short enough not to poll a phone's GPS stack forever. */
const WATCH_FOR_MS = 3 * 60_000
const POLL_EVERY_MS = 5_000

/**
 * The farmer's own position, and a polite retry loop if they say no.
 *
 * Denying location is not the end: the customer asked us to keep checking and
 * pick the pin up the moment it is granted. We listen on the Permissions API
 * where it exists and fall back to a gentle poll where it does not (Safari has
 * never shipped `permissions.query({name:'geolocation'})`). Both stop on
 * success, on unmount, and after WATCH_FOR_MS so a denied phone is not kept
 * awake indefinitely.
 */
function useUserLocation() {
  const [position, setPosition] = useState<UserPosition | null>(null)
  const [status, setStatus] = useState<GeoStatus>('idle')

  // No "is it still mounted?" guard here on purpose. React 18 ignores a setState
  // on an unmounted component, and a guard built on a ref is actively wrong
  // under StrictMode: the simulated unmount flips the ref before the browser
  // delivers the position, and the fix is then never applied at all.
  const accept = useCallback((pos: GeolocationPosition) => {
    setPosition({
      lat: pos.coords.latitude,
      lng: pos.coords.longitude,
      accuracy: Math.max(1, Math.round(pos.coords.accuracy || 0)),
    })
    setStatus('granted')
  }, [])

  /** Ask now, and report the outcome. Safe to call again at any time. */
  const locate = useCallback(() => {
    if (!('geolocation' in navigator)) { setStatus('unavailable'); return }
    setStatus((s) => (s === 'granted' ? s : 'locating'))
    navigator.geolocation.getCurrentPosition(
      accept,
      (err) => setStatus(err.code === err.PERMISSION_DENIED ? 'denied' : 'error'),
      { enableHighAccuracy: true, timeout: 10_000, maximumAge: 30_000 },
    )
  }, [accept])

  // first attempt, once
  const asked = useRef(false)
  useEffect(() => {
    if (asked.current) return
    asked.current = true
    locate()
  }, [locate])

  // keep watching while we have no fix
  useEffect(() => {
    if (status !== 'denied' && status !== 'error' && status !== 'unavailable') return
    if (!('geolocation' in navigator)) return

    let cancelled = false
    let perm: PermissionStatus | null = null
    const onPermChange = () => { if (perm?.state === 'granted') locate() }

    navigator.permissions?.query({ name: 'geolocation' as PermissionName })
      .then((p) => {
        if (cancelled) return
        perm = p
        if (p.state === 'granted') locate()
        p.addEventListener('change', onPermChange)
      })
      .catch(() => { /* no Permissions API — the poll below covers us */ })

    const deadline = Date.now() + WATCH_FOR_MS
    const timer = window.setInterval(() => {
      if (Date.now() > deadline) { window.clearInterval(timer); return }
      // A quiet re-ask: while permission is denied this fails without prompting,
      // and the error handler deliberately does nothing so we do not thrash
      // state (which would tear this watcher down and build a new one).
      navigator.geolocation.getCurrentPosition(
        accept,
        () => { /* still no */ },
        { timeout: 4_000, maximumAge: 0 },
      )
    }, POLL_EVERY_MS)

    return () => {
      cancelled = true
      window.clearInterval(timer)
      perm?.removeEventListener('change', onPermChange)
    }
  }, [status, locate, accept])

  return { position, status, locate }
}

// ── Map layers ────────────────────────────────────────────────────────────────

/** "You are here": a pin at the farmer's own position plus the circle their
 *  device says it is accurate to. A phone fix standing in a field is routinely
 *  tens of metres out, and seeing that is what stops someone trusting the dot
 *  over their own eyes when they place the boundary. */
function UserLocationPin({ position }: { position: UserPosition | null }) {
  const map = useMap()
  const layers = useRef<L.Layer[]>([])

  useEffect(() => {
    layers.current.forEach((l) => map.removeLayer(l))
    layers.current = []
    if (!position) return

    const accuracy = L.circle([position.lat, position.lng], {
      radius: position.accuracy,
      color: '#2563eb',
      weight: 1,
      opacity: 0.6,
      fillColor: '#3b82f6',
      fillOpacity: 0.12,
      interactive: false,
      pmIgnore: true,
    }).addTo(map)

    const pin = L.marker([position.lat, position.lng], {
      icon: L.divIcon({
        className: '',
        // A blue dot with a white ring, plus a label — deliberately nothing like
        // the drawn field polygon or the station markers.
        html: `<div data-testid="user-location-pin" style="transform:translate(-50%,-50%);text-align:center">
                 <div style="width:16px;height:16px;border-radius:50%;background:#2563eb;
                      border:3px solid #fff;box-shadow:0 0 0 1px #2563eb,0 1px 4px rgba(0,0,0,.5);margin:0 auto"></div>
                 <div style="margin-top:3px;white-space:nowrap;font:600 10px/1 system-ui;background:#2563eb;
                      color:#fff;padding:3px 6px;border-radius:5px;box-shadow:0 1px 3px rgba(0,0,0,.4)">You are here</div>
               </div>`,
      }),
      interactive: false,
      keyboard: false,
      zIndexOffset: 1000,
      pmIgnore: true,
    }).addTo(map)

    layers.current = [accuracy, pin]
    return () => {
      layers.current.forEach((l) => map.removeLayer(l))
      layers.current = []
    }
  }, [map, position])

  return null
}

/** Paint every base station's service area, so the farmer can see where we fly
 *  before they draw anything. The station that would take this field is drawn
 *  solid; the rest are faint. */
function StationCircles({
  stations, highlightStationId,
}: { stations: StationCoverage[]; highlightStationId: number | null }) {
  const map = useMap()
  const layersRef = useRef<L.Layer[]>([])
  const [zoom, setZoom] = useState(() => map.getZoom())

  useEffect(() => {
    const onZoom = () => setZoom(map.getZoom())
    map.on('zoomend', onZoom)
    return () => { map.off('zoomend', onZoom) }
  }, [map])

  // Far out, names overlap: show a dot only, with the name on hover.
  const showLabels = zoom >= 12

  useEffect(() => {
    layersRef.current.forEach((l) => map.removeLayer(l))
    layersRef.current = []

    stations.forEach((s) => {
      if (s.last_known_lat == null || s.last_known_lng == null || !s.radius_m) return
      const active = s.station_id === highlightStationId
      const colour = active ? '#16a34a' : '#64748b'
      const name = s.display_name || s.station_serial_no

      // pmIgnore: the farmer's edit tool must never be able to change a
      // station's service area.
      const circle = L.circle([s.last_known_lat, s.last_known_lng], {
        radius: Number(s.radius_m),
        color: colour,
        weight: active ? 3 : 1,
        opacity: active ? 0.95 : 0.45,
        fillColor: colour,
        fillOpacity: active ? 0.12 : 0.04,
        interactive: false,
        pmIgnore: true,
      }).addTo(map)

      const dot = `<div style="width:10px;height:10px;border-radius:50%;background:${colour};
                   border:2px solid #fff;box-shadow:0 1px 3px rgba(0,0,0,.5)"></div>`
      const label = showLabels
        ? `<div style="position:absolute;left:9px;top:-8px;white-space:nowrap;font:600 11px/1 system-ui;
             background:${active ? '#16a34a' : '#334155'};color:#fff;padding:3px 6px;border-radius:5px;
             box-shadow:0 1px 3px rgba(0,0,0,.4)">${escapeHtml(name)}</div>`
        : ''
      const marker = L.marker([s.last_known_lat, s.last_known_lng], {
        icon: L.divIcon({
          className: '',
          iconSize: [10, 10],
          iconAnchor: [5, 5],
          html: `<div style="position:relative" data-testid="station-marker">${dot}${label}</div>`,
        }),
        title: `${name} base station`,
        keyboard: false,
        pmIgnore: true,
      }).addTo(map)

      layersRef.current.push(circle, marker)
    })

    return () => {
      layersRef.current.forEach((l) => map.removeLayer(l))
      layersRef.current = []
    }
  }, [map, stations, highlightStationId, showLabels])

  return null
}

function escapeHtml(t: string): string {
  return t.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!))
}

/** Geoman polygon drawing. Only one field polygon survives at a time, and a
 *  boundary restored from the draft is re-created as a real, editable layer. */
function PolygonDrawer({
  onCoords, initial,
}: { onCoords: (coords: Array<[number, number]>) => void; initial?: Array<[number, number]> }) {
  const map = useMap()
  const restored = useRef(false)

  useEffect(() => {
    map.pm.addControls({
      position: 'topleft',
      drawMarker: false,
      drawCircle: false,
      drawCircleMarker: false,
      drawPolyline: false,
      drawText: false,
      drawRectangle: true,
      editMode: true,
      dragMode: false,
      cutPolygon: false,
      rotateMode: false,
    })

    const updateCoords = (layer: L.Polygon) => {
      const latlngs = layer.getLatLngs()
      const coords = (Array.isArray(latlngs[0]) ? latlngs[0] : latlngs) as L.LatLng[]
      onCoords(coords.map((ll): [number, number] => [ll.lat, ll.lng]))
    }

    const wire = (layer: L.Polygon) => {
      layer.on('pm:edit', () => updateCoords(layer))
      layer.on('pm:dragend', () => updateCoords(layer))
      // Dragging a single vertex fires markerdragend, not pm:edit, on some
      // Geoman builds — without this the coverage preview goes stale.
      layer.on('pm:markerdragend', () => updateCoords(layer))
    }

    const onCreate = (e: { layer: L.Layer }) => {
      const layer = e.layer as L.Polygon
      // Remove any previous field polygon, but leave the station circles and the
      // "you are here" pin alone (L.Circle is not an L.Polygon, so both survive).
      map.eachLayer((l) => {
        if (l instanceof L.Polygon && l !== layer) map.removeLayer(l)
      })
      updateCoords(layer)
      wire(layer)
    }

    map.on('pm:create', onCreate)
    map.on('pm:remove', () => onCoords([]))

    // Put a saved boundary back on the map, once.
    if (!restored.current && initial && initial.length >= 3) {
      restored.current = true
      const layer = L.polygon(initial).addTo(map)
      wire(layer)
      map.fitBounds(layer.getBounds(), { padding: [40, 40] })
    }

    return () => {
      map.off('pm:create', onCreate)
      map.pm.removeControls()
    }
  }, [map, onCoords, initial])

  return null
}

/** Imperative "fly to" handle for the search / station shortcuts. */
function MapJumper({ target }: { target: { lat: number; lng: number; zoom: number } | null }) {
  const map = useMap()
  useEffect(() => {
    if (target) map.setView([target.lat, target.lng], target.zoom)
  }, [map, target])
  return null
}

// ── Page ──────────────────────────────────────────────────────────────────────

export default function AddFieldPage() {
  const navigate = useNavigate()
  const qc = useQueryClient()

  // Restored once, synchronously, so the very first render already has whatever
  // the farmer had before a reload.
  const [draft] = useState<Draft>(() => readDraft())
  const [boundary, setBoundary] = useState<Array<[number, number]>>(draft.boundary ?? [])
  const [jump, setJump] = useState<{ lat: number; lng: number; zoom: number } | null>(null)
  const [latLngInput, setLatLngInput] = useState('')

  const { register, handleSubmit, watch, formState: { errors, isSubmitting } } = useForm<Form>({
    resolver: zodResolver(schema),
    defaultValues: { field_name: draft.field_name ?? '', crop_type: draft.crop_type ?? '' },
  })

  // Keep the draft current. Cheap, and it is what makes a reload — whether the
  // browser's or ours — harmless.
  const watched = watch()
  useEffect(() => {
    writeDraft({ field_name: watched.field_name, crop_type: watched.crop_type, boundary })
  }, [watched.field_name, watched.crop_type, boundary])

  const { position: userPosition, status: geoStatus, locate } = useUserLocation()

  // Where we operate. Read once — it also gives us the coordinates we need to
  // draw the covering station's circle, which the coverage RPC does not return.
  const { data: allStations = [] } = useQuery({
    queryKey: ['station-coverage'],
    queryFn: listStationCoverage,
    staleTime: 5 * 60_000,
  })
  // Farmers see only working stations that have a real location.
  const stations = useMemo(
    () => allStations.filter((s) => s.status === 'Active' && s.last_known_lat != null && s.last_known_lng != null),
    [allStations])

  const areaAcres = useMemo(() => calculateArea(boundary), [boundary])
  const centroid  = useMemo(() => centroidOf(boundary), [boundary])

  // ── Live coverage preview ───────────────────────────────────────────────
  // Rounded so nudging a vertex by a few centimetres does not re-fire the RPC,
  // then debounced on top of that.
  const probe = useDebounced(
    centroid && boundary.length >= 3
      ? {
          lat: Math.round(centroid.lat * 1e5) / 1e5,
          lng: Math.round(centroid.lng * 1e5) / 1e5,
          acres: Math.round(areaAcres * 100) / 100,
        }
      : null,
    500,
  )

  const {
    data: coverage,
    isFetching: checkingCoverage,
    isError: coverageFailed,
  } = useQuery<CoverageCheck>({
    queryKey: ['coverage-probe', probe?.lat, probe?.lng, probe?.acres],
    queryFn: () => checkPoint(probe!.lat, probe!.lng, probe!.acres),
    enabled: !!probe,
    staleTime: 60_000,
  })

  const highlightStationId = coverage?.covered ? coverage.station_id : null

  const movedByUser = useRef(false)
  const goTo = useCallback((t: { lat: number; lng: number; zoom: number }) => {
    movedByUser.current = true
    setJump(t)
  }, [])

  // Centre on the farmer as soon as we have a fix — including a fix that only
  // arrives minutes later, after they changed their mind about permission. If
  // they have already navigated somewhere themselves, or have a boundary on the
  // map, we leave the view alone and just drop the pin.
  const centredOnUser = useRef(false)
  useEffect(() => {
    if (!userPosition || centredOnUser.current) return
    centredOnUser.current = true
    if (movedByUser.current || boundary.length >= 3) return
    setJump({ lat: userPosition.lat, lng: userPosition.lng, zoom: 17 })
  }, [userPosition, boundary.length])

  // No fix (yet): fall back to a base station we actually fly from, so the map
  // opens on land we serve rather than on the whole subcontinent.
  const didFallbackCentre = useRef(false)
  useEffect(() => {
    if (didFallbackCentre.current || movedByUser.current) return
    if (userPosition || geoStatus === 'idle' || geoStatus === 'locating') return
    if (boundary.length >= 3) return
    const firstStation = stations.find((s) => s.last_known_lat != null && s.last_known_lng != null)
    didFallbackCentre.current = true
    setJump(firstStation
      ? { lat: Number(firstStation.last_known_lat), lng: Number(firstStation.last_known_lng), zoom: 14 }
      : { lat: INDIA_CENTRE[0], lng: INDIA_CENTRE[1], zoom: 6 })
  }, [stations, userPosition, geoStatus, boundary.length])

  const create = useMutation({
    mutationFn: (payload: Parameters<typeof fieldsApi.create>[0]) => fieldsApi.create(payload),
    onSuccess: (field: Field) => {
      clearDraft()
      qc.invalidateQueries({ queryKey: ['fields'] })
      qc.invalidateQueries({ queryKey: ['fields-verified'] })
      qc.invalidateQueries({ queryKey: ['station-coverage'] })

      // The trigger on `fields` does the real assignment — trust what came back,
      // not what the preview said a moment ago.
      if (field.coverage_status === 'Covered') {
        toast.success('Field saved. Our operator will verify it, then you can book a spray.')
      } else if (field.coverage_status === 'Outside_Coverage') {
        toast(
          'Field saved. We do not fly in your area yet — our team has been notified and will contact you.',
          { icon: '📍', duration: 9000 },
        )
      } else {
        toast.success('Field saved.')
      }
      navigate('/farmer/fields')
    },
    onError: (err: unknown) => {
      toast.error(apiErrorMsg(err, 'Failed to add field'))
    },
  })

  const onSubmit = (data: Form) => {
    if (boundary.length < 3) {
      toast.error('Please draw your field boundary on the map (minimum 3 points)')
      return
    }
    // Saving is deliberately allowed for an uncovered field: the customer wants
    // the area on record and the admin notified, which the insert triggers do.
    create.mutate({
      ...data,
      boundary_coordinates: boundary.map(([lat, lng]) => ({ lat, lng })),
      area_acres: areaAcres,
    })
  }

  const [hits, setHits] = useState<PlaceHit[]>([])
  const [searching, setSearching] = useState(false)

  const jumpToLatLng = useCallback(async () => {
    const text = latLngInput.trim()
    if (!text) return
    const ll = parseLatLng(text)
    if (ll) { setHits([]); goTo({ ...ll, zoom: 17 }); return }
    setSearching(true)
    try {
      const found = await searchPlaces(text)
      if (!found.length) { toast.error(`No place called "${text}" was found. Try a nearby village or town.`); setHits([]); return }
      if (found.length === 1) { setHits([]); goTo({ lat: found[0].lat, lng: found[0].lng, zoom: 16 }); return }
      setHits(found)
    } catch (e) {
      toast.error(apiErrorMsg(e, 'Place search is not available right now.'))
    } finally {
      setSearching(false)
    }
  }, [latLngInput, goTo])

  const geoBlocked = geoStatus === 'denied' || geoStatus === 'unavailable' || geoStatus === 'error'

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <button onClick={() => navigate(-1)} className="text-gray-400 hover:text-gray-600">
          <ArrowLeft size={20} />
        </button>
        <div>
          <h1 className="text-2xl font-bold text-gray-900">Add New Field</h1>
          <p className="text-gray-500 text-sm">Draw your field boundary on the map, then fill in the details.</p>
        </div>
      </div>

      <div className="grid lg:grid-cols-2 gap-6">
        {/* Map */}
        <div className="card p-0 overflow-hidden">
          <div className="p-4 border-b border-gray-100 flex items-center gap-2 text-sm text-gray-600">
            <Info size={14} className="text-brand-500 flex-shrink-0" />
            Click "Draw Polygon" (pentagon icon) → click to mark field corners → close to finish
          </div>

          {/* Where am I */}
          <div className="px-4 py-3 border-b border-gray-100 space-y-2">
            {geoStatus === 'locating' && (
              <p data-testid="geo-locating" className="text-xs text-gray-500 flex items-center gap-1.5">
                <Loader2 size={12} className="animate-spin" /> Finding your location…
              </p>
            )}

            {geoStatus === 'granted' && userPosition && (
              <div data-testid="geo-granted" className="flex flex-wrap items-center gap-2">
                <p className="text-xs text-blue-700 flex items-center gap-1.5">
                  <LocateFixed size={12} />
                  Pinned at your location — accurate to about {userPosition.accuracy} m
                </p>
                <button type="button"
                  onClick={() => goTo({ lat: userPosition.lat, lng: userPosition.lng, zoom: 17 })}
                  className="text-[11px] px-2 py-0.5 rounded-full bg-blue-50 hover:bg-blue-100 text-blue-700 transition-colors">
                  Centre on me
                </button>
              </div>
            )}

            {geoBlocked && (
              <div data-testid="geo-blocked"
                className="text-xs rounded-lg bg-amber-50 border border-amber-200 px-3 py-2 text-amber-800">
                <p className="font-semibold flex items-center gap-1.5">
                  <LocateOff size={12} />
                  {geoStatus === 'unavailable'
                    ? 'This device cannot share its location'
                    : geoStatus === 'denied'
                      ? 'Location access is turned off'
                      : 'We could not get your location'}
                </p>
                <p className="mt-1 text-amber-700">
                  {geoStatus === 'denied'
                    ? 'Allow location for this site in your browser, and we will drop the pin on your position automatically — nothing you have typed or drawn will be lost.'
                    : 'You can still add your field: pan the map to it, or type its coordinates below.'}
                </p>
                <button type="button" onClick={locate}
                  data-testid="geo-retry"
                  className="mt-2 text-[11px] px-2 py-1 rounded-md bg-amber-100 hover:bg-amber-200 text-amber-900 font-medium transition-colors">
                  <Crosshair size={10} className="inline -mt-0.5 mr-1" />Try my location again
                </button>
              </div>
            )}

            <div className="relative">
              <div className="flex gap-2">
                <input
                  value={latLngInput}
                  onChange={(e) => { setLatLngInput(e.target.value); setHits([]) }}
                  onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void jumpToLatLng() } }}
                  placeholder="Search village or place, or enter coordinates"
                  aria-label="Search village or place, or enter coordinates"
                  className="input flex-1 text-sm min-w-0" />
                <button type="button" onClick={() => void jumpToLatLng()} disabled={searching}
                  className="btn-secondary text-sm px-3 whitespace-nowrap">
                  {searching
                    ? <Loader2 size={14} className="inline -mt-0.5 mr-1 animate-spin" />
                    : <Crosshair size={14} className="inline -mt-0.5 mr-1" />}Go
                </button>
              </div>
              {hits.length > 0 && (
                <ul role="listbox" aria-label="Places found"
                  className="absolute z-[1000] mt-1 w-full rounded-lg border border-gray-200 bg-white shadow-lg overflow-hidden">
                  {hits.map((h) => (
                    <li key={`${h.label}-${h.lat}`}>
                      <button type="button" role="option" aria-selected={false}
                        onClick={() => { setHits([]); setLatLngInput(h.label); goTo({ lat: h.lat, lng: h.lng, zoom: 16 }) }}
                        className="w-full text-left px-3 py-2 text-sm hover:bg-gray-50 flex items-center gap-2">
                        <MapPin size={13} className="text-gray-400 shrink-0" />{h.label}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            {stations.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[11px] text-gray-400">We fly from:</span>
                {stations
                  .filter((s) => s.last_known_lat != null && s.last_known_lng != null)
                  .map((s) => (
                    <button key={s.station_id} type="button"
                      onClick={() => goTo({ lat: Number(s.last_known_lat), lng: Number(s.last_known_lng), zoom: 14 })}
                      className="text-[11px] px-2 py-0.5 rounded-full bg-gray-100 hover:bg-brand-100 text-gray-600 hover:text-brand-700 transition-colors">
                      <Radio size={9} className="inline -mt-0.5 mr-1" />{s.display_name || s.station_serial_no}
                    </button>
                  ))}
              </div>
            )}
          </div>

          <div style={{ height: 420 }}>
            <MapContainer
              center={INDIA_CENTRE}
              zoom={6}
              style={{ height: '100%', width: '100%' }}>
              <SatelliteTiles />
              <StationCircles stations={stations} highlightStationId={highlightStationId} />
              <UserLocationPin position={userPosition} />
              <PolygonDrawer onCoords={setBoundary} initial={draft.boundary} />
              <MapJumper target={jump} />
            </MapContainer>
          </div>

          {boundary.length > 0 && (
            <div className="p-3 bg-green-50 text-green-700 text-sm font-medium text-center">
              ✓ Boundary drawn — {boundary.length} points
            </div>
          )}
        </div>

        {/* Form */}
        <div className="card">
          <h2 className="font-semibold text-gray-900 mb-6">Field Details</h2>
          <form onSubmit={handleSubmit(onSubmit)} className="space-y-5">
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">Field Name</label>
              <input {...register('field_name')} className="input" placeholder="e.g. North Farm Block A" />
              {errors.field_name && <p className="text-red-500 text-xs mt-1">{errors.field_name.message}</p>}
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">Crop Type</label>
              <input {...register('crop_type')} className="input" placeholder="e.g. Rice, Wheat, Cotton" />
              {errors.crop_type && <p className="text-red-500 text-xs mt-1">{errors.crop_type.message}</p>}
            </div>

            {boundary.length >= 3 && (
              <div className="p-4 bg-brand-50 rounded-xl border border-brand-100">
                <div className="flex justify-between items-center text-brand-900">
                  <span className="text-sm font-medium">Calculated Area:</span>
                  <span className="text-lg font-bold">{areaAcres.toFixed(2)} Acres</span>
                </div>
              </div>
            )}

            {/* ── Live coverage panel ──────────────────────────────────── */}
            {boundary.length >= 3 && (
              <div data-testid="coverage-panel">
                {checkingCoverage && !coverage ? (
                  <div className="p-4 rounded-xl border border-gray-200 bg-gray-50 flex items-center gap-2 text-sm text-gray-500">
                    <Loader2 size={14} className="animate-spin" />
                    Checking which base station serves this location…
                  </div>
                ) : coverageFailed ? (
                  <div className="p-4 rounded-xl border border-gray-200 bg-gray-50 text-sm text-gray-500">
                    We could not check coverage just now. You can still save the field — we will work it out and let you know.
                  </div>
                ) : coverage?.covered ? (
                  <div data-testid="coverage-covered"
                    className="p-4 rounded-xl border-2 border-green-200 bg-green-50">
                    <div className="flex items-start gap-2">
                      <CheckCircle2 size={18} className="text-green-600 flex-shrink-0 mt-0.5" />
                      <div className="text-sm">
                        <p className="font-semibold text-green-900">We serve this area</p>
                        <p className="text-green-700 mt-1">
                          Base station <span className="font-semibold">{coverage.station_serial_no}</span> covers your
                          field — {(coverage.distance_m / 1000).toFixed(2)} km away.
                        </p>
                        <p className="text-green-600 text-xs mt-2">
                          {coverage.remaining_acres.toFixed(1)} of {coverage.capacity_acres} acres still free at this
                          station, so there is room for your {areaAcres.toFixed(2)} acres.
                        </p>
                      </div>
                    </div>
                  </div>
                ) : coverage ? (
                  <div data-testid="coverage-uncovered"
                    className="p-4 rounded-xl border-2 border-amber-200 bg-amber-50">
                    <div className="flex items-start gap-2">
                      <AlertTriangle size={18} className="text-amber-600 flex-shrink-0 mt-0.5" />
                      <div className="text-sm">
                        <p className="font-semibold text-amber-900">
                          {coverage.reason === 'station_at_capacity'
                            ? 'This base station is full'
                            : coverage.reason === 'station_closed_to_new_fields'
                              ? 'This base station is not taking new fields'
                              : 'We do not serve this area yet'}
                        </p>

                        {coverage.reason === 'station_at_capacity' ? (
                          <p className="text-amber-700 mt-1">
                            Base station {coverage.station_serial_no} reaches your field but is already committed to
                            its {coverage.capacity_acres} acre limit.
                          </p>
                        ) : coverage.reason === 'no_active_station' ? (
                          <p className="text-amber-700 mt-1">No base station is operating right now.</p>
                        ) : (
                          <p className="text-amber-700 mt-1">
                            Our nearest base station{coverage.station_serial_no ? ` (${coverage.station_serial_no})` : ''} is{' '}
                            <span className="font-semibold">
                              {coverage.distance_m != null ? (coverage.distance_m / 1000).toFixed(1) : '?'} km
                            </span>{' '}
                            away — about {coverage.km_outside ?? '?'} km beyond the area it can fly.
                          </p>
                        )}

                        <p className="text-amber-800 text-xs mt-2 font-medium">
                          You can still save this field. We will record the location, notify our team, and get in touch
                          as soon as a base station reaches you. Spray scheduling stays closed until then.
                        </p>
                      </div>
                    </div>
                  </div>
                ) : null}
              </div>
            )}

            <div className="bg-amber-50 rounded-lg p-4 text-sm text-amber-700">
              <p className="font-medium mb-1">Next steps after submission:</p>
              <ol className="list-decimal list-inside space-y-1 text-amber-600">
                <li>We check which base station serves your field</li>
                <li>Our operator will visit and verify it</li>
                <li>They'll upload the precise flight mission file</li>
                <li>You'll be notified when verified — then you can book</li>
              </ol>
            </div>

            <div className="flex gap-3 pt-2">
              <button type="button" onClick={() => navigate('/farmer/fields')} className="btn-secondary flex-1">
                Cancel
              </button>
              <button
                type="submit"
                disabled={isSubmitting || create.isPending || boundary.length < 3}
                className="btn-primary flex-1">
                {create.isPending ? 'Submitting…' : 'Submit Field'}
              </button>
            </div>
          </form>

          {stations.length === 0 && (
            <p className="text-xs text-gray-400 mt-4 flex items-center gap-1">
              <MapPin size={11} /> Service areas could not be loaded, so the map shows no coverage circles.
            </p>
          )}
        </div>
      </div>
    </div>
  )
}
