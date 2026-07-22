import type { Candidate, EngineReport, ImageInput } from "../core/types.ts"

export const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

/**
 * A reverse-image-search backend.
 *
 * Every adapter here works by parsing a public search page — there is no free
 * API-key-less service that does this properly. That means adapters *will* break
 * when the upstream site changes its markup. They therefore report health
 * explicitly (`blocked` / `empty` / `ok`) so a broken scraper is visible in the
 * UI rather than silently returning nothing and looking like "no matches".
 */
export interface SearchEngine {
  readonly name: string
  /** Whether this engine can run given the input we have. */
  supports(input: ImageInput): boolean
  /** Why it cannot run, shown to the user when `supports` is false. */
  unsupportedReason(input: ImageInput): string
  search(input: ImageInput, signal: AbortSignal): Promise<Candidate[]>
}

export class EngineError extends Error {}

/** No single engine request may hang the run. */
export const REQUEST_TIMEOUT_MS = 20_000

/**
 * Fetch with a hard timeout, honouring the caller's abort signal too.
 *
 * Search engines throttle repeat traffic by stalling the TCP/TLS handshake
 * rather than returning an error, so a request without its own deadline can
 * hang indefinitely. `errorLabel` turns that into a message worth reading.
 */
export async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  signal: AbortSignal,
  errorLabel: string,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<Response> {
  try {
    return await fetch(url, {
      ...init,
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
    })
  } catch (err) {
    if (signal.aborted) throw new EngineError(`${errorLabel} cancelled.`)
    const name = err instanceof Error ? err.name : ""
    if (name === "TimeoutError" || name === "AbortError") {
      throw new EngineError(`${errorLabel} timed out after ${Math.round(timeoutMs / 1000)}s — likely rate limited.`)
    }
    throw new EngineError(`${errorLabel} failed: ${err instanceof Error ? err.message : String(err)}`)
  }
}

/** Retry transient network failures with linear backoff. */
export async function withRetry<T>(attempts: number, fn: (attempt: number) => Promise<T>): Promise<T> {
  let last: unknown
  for (let i = 1; i <= attempts; i++) {
    try {
      return await fn(i)
    } catch (err) {
      last = err
      if (i < attempts) await new Promise((r) => setTimeout(r, 700 * i))
    }
  }
  throw last instanceof Error ? last : new EngineError(String(last))
}

/**
 * Run every engine concurrently. One engine failing must never take down the
 * others, so each result is captured independently.
 */
export async function runEngines(
  engines: SearchEngine[],
  input: ImageInput,
  signal: AbortSignal,
  onReport?: (r: EngineReport) => void,
): Promise<{ candidates: Candidate[]; reports: EngineReport[] }> {
  const reports: EngineReport[] = []

  const results = await Promise.all(
    engines.map(async (e): Promise<Candidate[]> => {
      if (!e.supports(input)) {
        const r: EngineReport = { engine: e.name, status: "blocked", message: e.unsupportedReason(input), count: 0 }
        reports.push(r)
        onReport?.(r)
        return []
      }

      onReport?.({ engine: e.name, status: "running", count: 0 })
      try {
        const found = await e.search(input, signal)
        const r: EngineReport = {
          engine: e.name,
          status: found.length ? "ok" : "empty",
          count: found.length,
          message: found.length ? undefined : "Engine responded but returned no matches.",
        }
        reports.push(r)
        onReport?.(r)
        return found
      } catch (err) {
        const r: EngineReport = {
          engine: e.name,
          status: "blocked",
          message: err instanceof Error ? err.message : String(err),
          count: 0,
        }
        reports.push(r)
        onReport?.(r)
        return []
      }
    }),
  )

  return { candidates: dedupe(results.flat()), reports }
}

/**
 * Collapse hits that point at the same page. Engines return the same site many
 * times over (one row per image on the page), which would otherwise flood the
 * results list and waste a face-embedding pass on each duplicate.
 */
export function dedupe(list: Candidate[]): Candidate[] {
  const seen = new Map<string, Candidate>()
  for (const c of list) {
    const key = normaliseUrl(c.pageUrl)
    const existing = seen.get(key)
    if (!existing || c.rank < existing.rank) seen.set(key, c)
  }
  return [...seen.values()].sort((a, b) => a.rank - b.rank)
}

/** Strip tracking params and trailing slashes so the same page compares equal. */
export function normaliseUrl(u: string): string {
  try {
    const url = new URL(u)
    for (const k of [...url.searchParams.keys()]) {
      if (/^(utm_|fbclid|gclid|ref|referrer|source)/i.test(k)) url.searchParams.delete(k)
    }
    url.hash = ""
    let s = url.toString()
    if (s.endsWith("/")) s = s.slice(0, -1)
    return s.toLowerCase()
  } catch {
    return u.toLowerCase()
  }
}

/** Protocol-relative URLs are everywhere in scraped markup. */
export function absolutise(u: string, base = "https:"): string {
  if (u.startsWith("//")) return base + u
  return u
}
