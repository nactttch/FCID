/**
 * Reverse geocoding via OpenStreetMap's Nominatim: free, no key, no account.
 * Their usage policy requires an identifying User-Agent and at most 1 req/s,
 * and FCID honours both — we are guests on donated infrastructure.
 */

import { clientUA } from "../core/identity.ts"

const ENDPOINT = "https://nominatim.openstreetmap.org/reverse"
const UA = clientUA()

let lastCall = 0
const MIN_INTERVAL_MS = 1100

async function throttle() {
  const wait = lastCall + MIN_INTERVAL_MS - Date.now()
  if (wait > 0) await new Promise((r) => setTimeout(r, wait))
  lastCall = Date.now()
}

/**
 * Resolve coordinates to a human-readable place. Returns undefined rather than
 * throwing — a missing place name must never take down the whole report.
 */
export async function reverseGeocode(lat: number, lon: number, timeoutMs = 8000): Promise<string | undefined> {
  try {
    await throttle()
    const url = `${ENDPOINT}?format=jsonv2&lat=${lat}&lon=${lon}&zoom=16&addressdetails=1`
    const res = await fetch(url, {
      headers: { "User-Agent": UA, Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) return undefined
    const j = (await res.json()) as { display_name?: string; address?: Record<string, string> }
    if (!j.display_name) return undefined

    // display_name is exhaustive to the point of uselessness; keep the parts a
    // human would actually say out loud.
    const a = j.address ?? {}
    const parts = [
      a.road ?? a.pedestrian ?? a.neighbourhood,
      a.suburb ?? a.city_district,
      a.city ?? a.town ?? a.village ?? a.municipality,
      a.state,
      a.country,
    ].filter((p): p is string => Boolean(p))

    return parts.length ? Array.from(new Set(parts)).join(", ") : j.display_name
  } catch {
    return undefined
  }
}

/** Decimal degrees to the DMS form people expect to see on a map. */
export function toDMS(lat: number, lon: number): string {
  const fmt = (v: number, pos: string, neg: string) => {
    const hemi = v >= 0 ? pos : neg
    const abs = Math.abs(v)
    const d = Math.floor(abs)
    const m = Math.floor((abs - d) * 60)
    const s = ((abs - d - m / 60) * 3600).toFixed(1)
    return `${d}°${String(m).padStart(2, "0")}'${s.padStart(4, "0")}"${hemi}`
  }
  return `${fmt(lat, "N", "S")} ${fmt(lon, "E", "W")}`
}

/** A map link the user can click straight out of the terminal. */
export function mapUrl(lat: number, lon: number): string {
  return `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}#map=17/${lat}/${lon}`
}
