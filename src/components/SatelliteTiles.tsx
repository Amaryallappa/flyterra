import { useEffect } from 'react'
import { LayersControl, TileLayer, useMap } from 'react-leaflet'
import type { TileErrorEvent } from 'leaflet'

/**
 * The background map, for every map in the app.
 *
 * One component on purpose: the imagery provider, its attribution (which has to
 * stay visible) and the zoom limits are set here and nowhere else.
 *
 * Esri has imagery up to level 19 in towns, but in most of rural India it stops
 * at 18. Beyond what exists, the closest picture we do have is enlarged, so a
 * farmer can still zoom in far enough to put a corner exactly on a field edge.
 */
const ESRI = 'https://server.arcgisonline.com/ArcGIS/rest/services'
const IMAGERY_CREDIT = 'Powered by Esri &middot; Maxar, Earthstar Geographics'
const MAP_CREDIT = 'Powered by Esri and its data providers'

export const MAX_ZOOM = 22
const MAX_NATIVE_ZOOM = 19

/** How many levels up to look before giving up and leaving the tile empty. */
const MAX_STEPS_UP = 5

// `blankTile=false` makes a missing tile an error instead of a grey picture
// reading "Map data not yet available", which is what lets us replace it.
const tileUrl = (service: string, z: number | string, y: number | string, x: number | string) =>
  `${ESRI}/${service}/MapServer/tile/${z}/${y}/${x}?blankTile=false`

/**
 * A tile that does not exist is replaced by the matching piece of the tile one
 * level up. If that one is missing too, this runs again and goes up once more.
 */
function showParentTile(service: string, { coords, tile }: TileErrorEvent) {
  const img = tile as HTMLImageElement
  const up = Number(img.dataset.up ?? 0) + 1
  if (up > MAX_STEPS_UP || coords.z - up < 0) return
  const size = Number(img.dataset.size ?? (parseFloat(img.style.width) || 256))
  img.dataset.up = String(up)
  img.dataset.size = String(size)

  const n = 2 ** up
  const col = ((coords.x % n) + n) % n
  const row = ((coords.y % n) + n) % n
  const pct = (part: number) => `${(part / n) * 100}%`
  img.style.width = img.style.height = `${size * n}px`
  img.style.marginLeft = `${-col * size}px`
  img.style.marginTop = `${-row * size}px`
  img.style.clipPath = `inset(${pct(row)} ${pct(n - 1 - col)} ${pct(n - 1 - row)} ${pct(col)})`
  img.src = tileUrl(service, coords.z - up, Math.floor(coords.y / n), Math.floor(coords.x / n))
}

/** Lets the map itself zoom as far as the enlarged tiles go. */
function ZoomLimit() {
  const map = useMap()
  useEffect(() => { map.setMaxZoom(MAX_ZOOM) }, [map])
  return null
}

function Layer({ service, credit }: { service: string; credit: string }) {
  return (
    <TileLayer
      url={tileUrl(service, '{z}', '{y}', '{x}')}
      attribution={credit}
      maxNativeZoom={MAX_NATIVE_ZOOM}
      maxZoom={MAX_ZOOM}
      eventHandlers={{ tileerror: (e) => showParentTile(service, e) }}
    />
  )
}

/** Satellite background. Put it first inside a `<MapContainer>`. */
export function SatelliteTiles() {
  return (
    <>
      <ZoomLimit />
      <Layer service="World_Imagery" credit={IMAGERY_CREDIT} />
    </>
  )
}

/** Satellite by default, with a switch for streets, terrain and place names. */
export function SwitchableTiles() {
  return (
    <>
      <ZoomLimit />
      <LayersControl position="topright">
        <LayersControl.BaseLayer checked name="Satellite">
          <Layer service="World_Imagery" credit={IMAGERY_CREDIT} />
        </LayersControl.BaseLayer>
        <LayersControl.BaseLayer name="Terrain">
          <Layer service="World_Topo_Map" credit={MAP_CREDIT} />
        </LayersControl.BaseLayer>
        <LayersControl.BaseLayer name="Streets">
          <Layer service="World_Street_Map" credit={MAP_CREDIT} />
        </LayersControl.BaseLayer>
        <LayersControl.Overlay name="Place names">
          <Layer service="Reference/World_Boundaries_and_Places" credit={MAP_CREDIT} />
        </LayersControl.Overlay>
      </LayersControl>
    </>
  )
}
