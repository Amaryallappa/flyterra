/**
 * Find a place by name (village, town, landmark) with the free Esri World
 * Geocoder, the same provider as our map tiles. No key is needed for searching.
 * Results are only used to move the map; nothing is stored.
 */
export interface PlaceHit { label: string; lat: number; lng: number }

const URL_BASE = 'https://geocode.arcgis.com/arcgis/rest/services/World/GeocodeServer/findAddressCandidates'

/** "lat, lng" typed by hand, or null. */
export function parseLatLng(text: string): { lat: number; lng: number } | null {
  const m = text.trim().match(/^(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)$/)
  if (!m) return null
  const lat = Number(m[1]); const lng = Number(m[2])
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null
  return { lat, lng }
}

export async function searchPlaces(text: string, signal?: AbortSignal): Promise<PlaceHit[]> {
  const q = text.trim()
  if (q.length < 2) return []
  const url = `${URL_BASE}?SingleLine=${encodeURIComponent(q)}&countryCode=IND&maxLocations=5&f=json`
  const res = await fetch(url, { signal })
  if (!res.ok) throw new Error('Place search is not available right now.')
  const data = await res.json() as { candidates?: Array<{ address: string; location: { x: number; y: number } }> }
  const seen = new Set<string>()
  const hits: PlaceHit[] = []
  for (const c of data.candidates ?? []) {
    if (seen.has(c.address)) continue        // the same place is often returned twice
    seen.add(c.address)
    hits.push({ label: c.address, lat: c.location.y, lng: c.location.x })
  }
  return hits
}
