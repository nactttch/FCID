import type { Candidate, ImageInput } from "../core/types.ts"
import { BROWSER_UA, EngineError, fetchWithTimeout, type SearchEngine } from "./engine.ts"

/**
 * Bing Visual Search.
 *
 * Bing is the one major engine that still hands back clean, structured JSON for
 * an uploaded image with no key and no account. The flow is two hops:
 *
 *   1. POST the raw image to the `sbiupload` endpoint. Bing stores it and 302s
 *      to a results page whose query string carries an `insightsToken`
 *      (`bcid_…`) — the handle for the image it just ingested.
 *   2. POST that token to the internal `knowledge` API, naming the skills we
 *      want. It answers with JSON, no scraping involved.
 *
 * Three of its result blocks carry image hits, and they answer different
 * questions:
 *   PagesIncluding       — pages hosting *this exact image*. Strongest evidence.
 *   VisualSearch         — visually similar images elsewhere. This is where a
 *                          different photo of the same person turns up.
 *   PrismConsumptionFeed — a second similarity feed with an identical item
 *                          shape. It is often populated when VisualSearch is
 *                          not, so ignoring it throws away real matches.
 *
 * As with Yandex, the bytes go to the search engine itself and to no one else.
 */

const UPLOAD_URL = "https://www.bing.com/images/search?view=detailv2&iss=sbiupload&FORM=SBIHMP"

const KNOWLEDGE_URL =
  "https://www.bing.com/images/api/custom/knowledge" +
  "?rshighlight=true&textDecorations=true&internalFeatures=share&nbl=1" +
  "&FORM=SBIHMP&safeSearch=off&mkt=en-us&setLang=en-us&IID=idpins&SFX=1"

/**
 * Action blocks worth reading, best evidence first.
 *
 * Bing returns ~17 blocks; the rest are ads, shopping and related-query
 * suggestions with no image URLs in them. Naming the ones we want here — rather
 * than restricting the request with `invokedSkills` — means a block that only
 * *sometimes* has hits still gets picked up when it does.
 */
const RESULT_BLOCKS = ["PagesIncluding", "VisualSearch", "PrismConsumptionFeed"] as const

export interface BingImage {
  name?: string
  contentUrl?: string
  cDNContentUrl?: string
  thumbnailUrl?: string
  hostPageUrl?: string
  hostPageDisplayUrl?: string
  text?: string
  datePublished?: string
  hostPageDiscoveredDate?: string
}

export interface BingAction {
  actionType?: string
  data?: { value?: BingImage[] }
}

export interface BingUpload {
  insightsToken: string
  /** Session cookies Bing set during upload; the knowledge call wants them back. */
  cookies: string
}

/**
 * Push image bytes to Bing and return the handle it assigns them.
 * Exported so the upload can be verified independently of result parsing.
 */
export async function uploadToBing(bytes: Buffer, signal: AbortSignal): Promise<BingUpload> {
  const form = new FormData()
  // `imgurl` empty + `cbir=sbi` is what the site's own uploader sends; the image
  // itself rides along base64-encoded rather than as a file part.
  form.append("imgurl", "")
  form.append("cbir", "sbi")
  form.append("imageBin", bytes.toString("base64"))

  const res = await fetchWithTimeout(
    UPLOAD_URL,
    {
      method: "POST",
      body: form,
      // The 302 *is* the payload — following it would throw the token away.
      redirect: "manual",
      headers: {
        "User-Agent": BROWSER_UA,
        "Accept-Language": "en-US,en;q=0.9",
        Referer: "https://www.bing.com/",
      },
    },
    signal,
    "Bing upload",
    25_000,
  )

  const location = res.headers.get("location")
  if (!location) {
    throw new EngineError(`Bing did not return an upload handle (HTTP ${res.status}).`)
  }

  const token = new URL(location, "https://www.bing.com").searchParams.get("insightsToken")
  if (!token) {
    throw new EngineError("Bing accepted the image but returned no insights token — the upload API changed.")
  }

  const cookies = (res.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ")
  return { insightsToken: token, cookies }
}

function hostOf(u: string): string {
  try {
    return new URL(u).hostname.replace(/^www\./, "")
  } catch {
    return ""
  }
}

/**
 * Turn one knowledge-API action block into candidates.
 * Exported for tests: the JSON shape is the thing most likely to drift.
 */
export function candidatesFrom(actions: BingAction[], startRank: number): Candidate[] {
  const out: Candidate[] = []
  let rank = startRank

  // Ordered by evidence strength: an exact-copy hit outranks a similar one.
  const rank_of = (a: BingAction): number => {
    const i = RESULT_BLOCKS.indexOf((a.actionType ?? "") as (typeof RESULT_BLOCKS)[number])
    return i === -1 ? RESULT_BLOCKS.length : i
  }
  const sorted = [...actions].sort((a, b) => rank_of(a) - rank_of(b))

  for (const action of sorted) {
    const kind = action.actionType
    if (!RESULT_BLOCKS.includes(kind as (typeof RESULT_BLOCKS)[number])) continue

    for (const item of action.data?.value ?? []) {
      const imageUrl = item.contentUrl || item.cDNContentUrl || item.thumbnailUrl
      const pageUrl = item.hostPageUrl || imageUrl
      if (!imageUrl || !pageUrl) continue

      out.push({
        engine: "bing",
        imageUrl,
        pageUrl,
        domain: hostOf(pageUrl) || hostOf(item.hostPageDisplayUrl ?? ""),
        title: (item.name ?? "").trim() || hostOf(pageUrl),
        description:
          kind === "PagesIncluding" ? "Page hosts this exact image." : (item.text ?? "").trim() || undefined,
        rank: rank++,
        // Bing gives both; the discovery date is when *Bing* first saw the page,
        // which is a firmer lower bound than a publisher-supplied date.
        firstSeen: isoDate(item.hostPageDiscoveredDate) ?? isoDate(item.datePublished),
      })
    }
  }

  return out
}

function isoDate(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const t = Date.parse(raw)
  return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : undefined
}

export class BingEngine implements SearchEngine {
  readonly name = "bing"

  supports(): boolean {
    // Everything is uploaded, so a local file works exactly like a URL.
    return true
  }

  unsupportedReason(): string {
    return "Bing could not accept this image."
  }

  async search(input: ImageInput, signal: AbortSignal): Promise<Candidate[]> {
    const { insightsToken, cookies } = await uploadToBing(input.bytes, signal)

    const form = new FormData()
    // No `invokedSkills`: asking for everything and filtering here costs a
    // slightly larger response and gains every block Bing decided to populate.
    form.append(
      "knowledgeRequest",
      JSON.stringify({
        imageInfo: { imageInsightsToken: insightsToken },
        knowledgeRequest: {},
      }),
    )

    const res = await fetchWithTimeout(
      KNOWLEDGE_URL,
      {
        method: "POST",
        body: form,
        headers: {
          "User-Agent": BROWSER_UA,
          "Accept-Language": "en-US,en;q=0.9",
          Referer: `https://www.bing.com/images/search?view=detailV2&insightsToken=${insightsToken}`,
          ...(cookies ? { Cookie: cookies } : {}),
        },
      },
      signal,
      "Bing visual search",
      20_000,
    )

    if (!res.ok) throw new EngineError(`Bing returned HTTP ${res.status}.`)

    const body = (await res.json()) as {
      tags?: Array<{ actions?: BingAction[] }>
      errors?: Array<{ message?: string }>
    }

    if (body.errors?.length) {
      throw new EngineError(`Bing rejected the query: ${body.errors[0]?.message ?? "unknown error"}`)
    }

    const actions = (body.tags ?? []).flatMap((t) => t.actions ?? [])
    if (!actions.length) throw new EngineError("Bing returned no result blocks — the knowledge API changed.")

    const found = candidatesFrom(actions, 0)

    // An empty answer is a real outcome, but "Bing sent blocks we cannot read"
    // is a bug. Name the blocks it did send so the two are told apart.
    if (!found.length) {
      const populated = actions
        .filter((a) => (a.data?.value?.length ?? 0) > 0)
        .map((a) => a.actionType ?? "?")
      if (populated.length && !populated.some((k) => RESULT_BLOCKS.includes(k as never))) {
        throw new EngineError(`Bing returned only unreadable blocks (${populated.join(", ")}).`)
      }
    }

    return found
  }
}
