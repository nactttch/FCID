import type { Candidate, ImageInput } from "../core/types.ts"
import { BROWSER_UA, EngineError, fetchWithTimeout, type SearchEngine } from "./engine.ts"

/**
 * TinEye exact-match reverse image search.
 *
 * TinEye answers a narrower question than Yandex — it finds copies of *this
 * image*, not other pictures of the same person — but it answers it extremely
 * well, with crawl dates and the original image URL for every hit. That makes
 * it the strongest possible evidence for "your photo has been reposted here".
 *
 * Its public JSON endpoint takes a direct multipart upload, so local files work
 * without any third-party host. No key or account is needed.
 *
 * Response shape (verified live):
 *   { num_matches, total_pages, matches: [
 *       { domain, score, width, height, format, image_url,
 *         backlinks: [{ url, backlink, crawl_date }] } ] }
 */

const ENDPOINT = "https://tineye.com/api/v1/result_json/"
/** TinEye caps anonymous results at 10 per page regardless of any `limit`. */
const PAGES = 3
const ATTEMPTS = 3

/**
 * Headers TinEye's own site sends. Note the deliberate omission of
 * `X-Is-API-Search`: sending that header at all — even as "false" — makes the
 * endpoint reject the request with a generic "Try Again" body. That one header
 * is the difference between 959 matches and a hard failure.
 */
function headers(): Record<string, string> {
  return {
    "User-Agent": BROWSER_UA,
    Referer: "https://tineye.com/",
    Origin: "https://tineye.com",
  }
}

interface TinEyeBacklink {
  url?: string
  backlink?: string
  crawl_date?: string
}

interface TinEyeMatch {
  domain?: string
  score?: number
  image_url?: string
  backlinks?: TinEyeBacklink[]
}

interface TinEyeResponse {
  num_matches?: number
  total_pages?: number
  query_hash?: string
  matches?: TinEyeMatch[]
  suggestions?: { key?: string; title?: string }
}

export class TinEyeEngine implements SearchEngine {
  readonly name = "tineye"

  supports(): boolean {
    // Accepts both a URL and raw bytes, so every input is searchable.
    return true
  }

  unsupportedReason(): string {
    return "TinEye could not accept this image."
  }

  async search(input: ImageInput, signal: AbortSignal): Promise<Candidate[]> {
    const first = await this.submit(input, signal)
    const out = this.toCandidates(first, 0)

    // Page one is only ten matches; walk a few more using the query handle.
    const hash = first.query_hash
    const pages = Math.min(PAGES, first.total_pages ?? 1)
    for (let page = 2; hash && page <= pages; page++) {
      if (signal.aborted) break
      try {
        const res = await fetchWithTimeout(
          `${ENDPOINT}${hash}?sort=score&order=desc&page=${page}`,
          { headers: headers() },
          signal,
          "TinEye page fetch",
        )
        if (!res.ok) break
        const body = (await res.json()) as TinEyeResponse
        out.push(...this.toCandidates(body, (page - 1) * 10))
      } catch {
        break // Partial results beat losing the pages we already have.
      }
    }

    return out
  }

  /** POST the image (or its URL) and return the first page of results. */
  private async submit(input: ImageInput, signal: AbortSignal): Promise<TinEyeResponse> {
    let last = "unknown error"

    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      if (signal.aborted) break

      const form = new FormData()
      if (input.publicUrl) {
        form.append("url", input.publicUrl)
      } else {
        form.append("image", new Blob([new Uint8Array(input.bytes)], { type: "image/jpeg" }), "image.jpg")
      }

      try {
        const res = await fetchWithTimeout(
          `${ENDPOINT}?sort=score&order=desc`,
          { method: "POST", body: form, headers: headers() },
          signal,
          "TinEye search",
          30_000,
        )

        const body = (await res.json().catch(() => ({}))) as TinEyeResponse
        if (res.ok && body.matches) return body

        // "Try Again" is TinEye's transient failure; anything else is real.
        last = body.suggestions?.key ?? `HTTP ${res.status}`
        if (last !== "Try Again" && res.status < 500) break
      } catch (err) {
        // Timeouts and connection resets are worth another attempt.
        last = err instanceof Error ? err.message : String(err)
      }

      await new Promise((r) => setTimeout(r, 900 * attempt))
    }

    throw new EngineError(`TinEye did not return results (${last}).`)
  }

  private toCandidates(body: TinEyeResponse, rankOffset: number): Candidate[] {
    const out: Candidate[] = []

    ;(body.matches ?? []).forEach((m, i) => {
      // One image can appear on several pages; each is a distinct finding.
      for (const link of m.backlinks ?? []) {
        const pageUrl = link.backlink
        if (!pageUrl) continue

        const crawled = link.crawl_date ? ` · crawled ${link.crawl_date}` : ""
        out.push({
          engine: this.name,
          imageUrl: link.url ?? m.image_url ?? "",
          pageUrl,
          domain: m.domain ?? hostOf(pageUrl),
          title: link.url ? fileNameOf(link.url) : (m.domain ?? "TinEye match"),
          description: `Exact image match${crawled}`,
          rank: rankOffset + i,
          firstSeen: isoDate(link.crawl_date),
        })
      }
    })

    return out
  }
}

function hostOf(u: string): string {
  try {
    return new URL(u).hostname.replace(/^www\./, "")
  } catch {
    return ""
  }
}

/**
 * TinEye's crawl dates arrive as "2019-04-11" or "2019-04-11 08:22:31 UTC".
 * Anything that will not parse is dropped rather than guessed at — a wrong date
 * would put a copy in the wrong place in the propagation timeline.
 */
function isoDate(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const t = Date.parse(raw.replace(" UTC", "Z").replace(" ", "T"))
  if (Number.isFinite(t)) return new Date(t).toISOString().slice(0, 10)
  const plain = Date.parse(raw)
  return Number.isFinite(plain) ? new Date(plain).toISOString().slice(0, 10) : undefined
}

/** TinEye gives no page titles, so the image's own filename is the best label. */
function fileNameOf(u: string): string {
  try {
    const name = decodeURIComponent(new URL(u).pathname.split("/").pop() ?? "")
    return name.replace(/\.[a-z0-9]+$/i, "").replace(/[-_]+/g, " ").trim() || hostOf(u)
  } catch {
    return hostOf(u)
  }
}
