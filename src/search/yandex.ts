import type { Candidate, ImageInput } from "../core/types.ts"
import { absolutise, BROWSER_UA, EngineError, fetchWithTimeout, withRetry, type SearchEngine } from "./engine.ts"

/**
 * Yandex content-based image retrieval.
 *
 * Yandex is the strongest freely-available reverse image engine for faces and it
 * needs no key or account. Its results page embeds the full result set as
 * HTML-escaped JSON inside `data-state="..."` attributes; we pull the blob whose
 * `initialState` carries the CBIR keys and read the structured data straight out
 * of it. That is far more stable than scraping the rendered DOM.
 *
 * Local files are uploaded straight to Yandex — never to a third-party image
 * host — via the same endpoint the website's own uploader uses. Yandex stores
 * the image on its CDN and hands back a `cbirId`, which then drives the normal
 * search flow.
 *
 * Shape (verified against live responses):
 *   initialState.cbirSites.sites[]   -> { title, description, url, domain, thumb, originalImage }
 *   initialState.cbirSimilar.thumbs[] -> { imageUrl, title, linkUrl, width, height }
 *   initialState.cbirPreview.isCbirEmpty -> true when Yandex could not read the image
 */

/**
 * Yandex mirrors, tried in order.
 *
 * Yandex rate-limits per host and per client IP, and it does so by stalling the
 * TLS handshake rather than returning an error. When one mirror goes quiet the
 * others are usually still healthy and serve identical CBIR data, so failing
 * over between them recovers a run that would otherwise just time out.
 */
const HOSTS = ["https://yandex.ru", "https://yandex.com", "https://yandex.com.tr"] as const

/** Mirror that last answered; tried first next time so we stop paying for retries. */
let preferredHost = 0

const HOST = HOSTS[0]

/** Asks only for the block that carries the uploaded image's CBIR identifier. */
const UPLOAD_REQUEST = JSON.stringify({ blocks: [{ block: "b-page_type_search-by-image__link" }] })

/**
 * Run `attempt` against each mirror until one answers, starting from whichever
 * mirror last worked. A stalled mirror costs one timeout, not the whole run.
 */
async function acrossHosts(
  signal: AbortSignal,
  label: string,
  attempt: (host: string) => Promise<Response>,
): Promise<{ response: Response; host: string }> {
  const errors: string[] = []

  for (let i = 0; i < HOSTS.length; i++) {
    const idx = (preferredHost + i) % HOSTS.length
    const host = HOSTS[idx]!
    try {
      const response = await attempt(host)
      // Redirects between mirrors show up as 3xx with no body worth reading.
      if (response.status >= 300 && response.status < 400) {
        errors.push(`${hostLabel(host)}: redirected (${response.status})`)
        continue
      }
      preferredHost = idx
      return { response, host }
    } catch (err) {
      errors.push(`${hostLabel(host)}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  throw new EngineError(`${label} failed on every Yandex mirror — ${errors.join("; ")}`)
}

function hostLabel(host: string): string {
  return host.replace("https://", "")
}

export interface YandexUpload {
  cbirId: string
  /** Public Yandex CDN URL for the image we just uploaded. */
  originalImageUrl: string
}

/**
 * Upload raw image bytes to Yandex and return the handle it assigns them.
 * This is what makes searching a local file possible without involving any
 * third party: the bytes go to the search engine itself and nowhere else.
 */
export async function uploadToYandex(bytes: Buffer, signal: AbortSignal): Promise<YandexUpload> {
  const { response: res } = await acrossHosts(signal, "Yandex upload", (host) => {
    // FormData is rebuilt per attempt; a consumed body cannot be replayed.
    const form = new FormData()
    form.append("upfile", new Blob([new Uint8Array(bytes)], { type: "image/jpeg" }), "blob")
    return fetchWithTimeout(
      `${host}/images/search?rpt=imageview&format=json&request=${encodeURIComponent(UPLOAD_REQUEST)}`,
      {
        method: "POST",
        body: form,
        headers: {
          "User-Agent": BROWSER_UA,
          Referer: `${host}/images/`,
          "Accept-Language": "en-US,en;q=0.9",
        },
      },
      signal,
      "Yandex upload",
      25_000,
    )
  })

  if (!res.ok) throw new EngineError(`Yandex rejected the upload (HTTP ${res.status}).`)

  const body = (await res.json()) as {
    blocks?: Array<{ params?: { cbirId?: string; originalImageUrl?: string } }>
  }
  const params = body.blocks?.[0]?.params

  if (!params?.cbirId || !params.originalImageUrl) {
    throw new EngineError("Yandex accepted the upload but returned no image id — the upload API changed.")
  }

  return { cbirId: params.cbirId, originalImageUrl: params.originalImageUrl }
}

interface YandexSite {
  title?: string
  description?: string
  url?: string
  domain?: string
  thumb?: { url?: string }
  originalImage?: { url?: string }
}

interface YandexThumb {
  imageUrl?: string
  title?: string
  linkUrl?: string
}

/** Pull and JSON-parse every `data-state` blob on the page. */
function extractStates(html: string): Record<string, any>[] {
  const out: Record<string, any>[] = []
  for (const m of html.matchAll(/data-state="(.*?)"/gs)) {
    const raw = m[1]
    if (!raw) continue
    try {
      out.push(JSON.parse(unescapeHtml(raw)))
    } catch {
      // Not every data-state blob is the one we want; skipping is expected.
    }
  }
  return out
}

function unescapeHtml(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
}

function hostOf(u: string): string {
  try {
    return new URL(u).hostname.replace(/^www\./, "")
  } catch {
    return ""
  }
}

export class YandexEngine implements SearchEngine {
  readonly name = "yandex"

  supports(): boolean {
    // Both local files and URLs work: files are uploaded to Yandex directly.
    return true
  }

  unsupportedReason(): string {
    return "Yandex could not accept this image."
  }

  async search(input: ImageInput, signal: AbortSignal): Promise<Candidate[]> {
    // A public URL can be searched as-is; anything else is uploaded first.
    let target = input.publicUrl
    let cbirId: string | undefined

    if (!target) {
      const uploaded = await uploadToYandex(input.bytes, signal)
      target = uploaded.originalImageUrl
      cbirId = uploaded.cbirId
    }

    const query =
      `/images/search?rpt=imageview&cbir_page=sites` +
      (cbirId ? `&cbir_id=${encodeURIComponent(cbirId)}` : "") +
      `&url=${encodeURIComponent(target)}`

    const { response: res } = await acrossHosts(signal, "Yandex search", (host) =>
      fetchWithTimeout(
        host + query,
        {
          headers: {
            "User-Agent": BROWSER_UA,
            "Accept-Language": "en-US,en;q=0.9",
            Accept: "text/html,application/xhtml+xml",
          },
        },
        signal,
        "Yandex search",
        15_000,
      ),
    )

    if (!res.ok) throw new EngineError(`Yandex returned HTTP ${res.status}.`)
    const html = await res.text()

    if (/showcaptcha|SmartCaptcha/i.test(html)) {
      throw new EngineError("Yandex is showing a CAPTCHA — rate limited. Wait a few minutes.")
    }

    const state = extractStates(html)
      .map((s) => s.initialState)
      .find((s) => s && (s.cbirSites || s.cbirSimilar))

    if (!state) throw new EngineError("Yandex page layout changed — could not locate result data.")

    if (state.cbirPreview?.isCbirEmpty === true) {
      throw new EngineError("Yandex could not read that image — check the URL is publicly reachable.")
    }

    const out: Candidate[] = []

    const sites: YandexSite[] = state.cbirSites?.sites ?? state.cbirSitesList?.sites ?? []
    sites.forEach((s, i) => {
      const pageUrl = s.url
      if (!pageUrl) return
      const imageUrl = s.originalImage?.url ?? absolutise(s.thumb?.url ?? "")
      if (!imageUrl) return
      out.push({
        engine: this.name,
        imageUrl,
        pageUrl,
        domain: s.domain || hostOf(pageUrl),
        title: (s.title ?? "").trim() || hostOf(pageUrl),
        description: (s.description ?? "").trim() || undefined,
        rank: i,
      })
    })

    // "Visually similar" images are the ones that surface a *different* photo of
    // the same person, which is the whole point of a face search.
    const thumbs: YandexThumb[] = state.cbirSimilar?.thumbs ?? []
    thumbs.forEach((t, i) => {
      if (!t.imageUrl) return
      const imageUrl = absolutise(t.imageUrl)
      // linkUrl points back into Yandex; keep it so the user can open the context.
      const pageUrl = t.linkUrl ? (t.linkUrl.startsWith("http") ? t.linkUrl : HOST + t.linkUrl) : imageUrl
      out.push({
        engine: this.name,
        imageUrl,
        pageUrl,
        domain: hostOf(pageUrl) || "yandex.com",
        title: (t.title ?? "").trim() || "Visually similar image",
        rank: sites.length + i,
      })
    })

    return out
  }
}
