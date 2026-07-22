import { FaceIndex } from "./store.ts"
import { RobotsCache, crawlerUA } from "./robots.ts"
import { embedAll } from "../match/embed.ts"
import { pHash } from "../forensics/hashes.ts"
import { looksLikeImage } from "../core/input.ts"

/**
 * The crawler that fills FCID's own index.
 *
 * It walks public pages, pulls out images, detects and embeds every face it
 * finds, and stores those embeddings. That is the same shape as any face-search
 * engine's ingestion pipeline — the difference is that this one is yours, runs
 * locally, and obeys robots.txt on every request.
 */

export interface CrawlOptions {
  /** How many pages to fetch before stopping. */
  maxPages?: number
  /** How many links deep to follow from each seed. */
  maxDepth?: number
  /** Cap on images processed per page. */
  maxImagesPerPage?: number
  /** Stay on the seed's host. Following links off-site is opt-in. */
  sameHostOnly?: boolean
  requestTimeoutMs?: number
  /** Pages fetched in parallel. Per-host crawl-delay is still enforced. */
  concurrency?: number
  /** Images embedded in parallel within a page. */
  imageConcurrency?: number
  /**
   * Called for every face found, as it is found.
   *
   * The crawler's job is to fill the index, but a caller that is hunting for one
   * specific person wants to know the moment a match turns up rather than after
   * the whole crawl finishes. Handing the embedding straight over costs nothing
   * — it has already been computed.
   */
  onFace?: (face: FoundFace) => void
}

/** One face the crawler just embedded, with the page it came from. */
export interface FoundFace {
  pageUrl: string
  imageUrl: string
  domain: string
  title: string
  vector: Float32Array
  /** The downloaded image bytes, so a caller can show a thumbnail. */
  bytes: Buffer
}

export interface CrawlProgress {
  pagesVisited: number
  pagesQueued: number
  imagesSeen: number
  facesIndexed: number
  currentUrl: string
  skipped?: string
}

const DEFAULTS: Required<CrawlOptions> = {
  maxPages: 40,
  maxDepth: 2,
  maxImagesPerPage: 25,
  sameHostOnly: true,
  requestTimeoutMs: 15_000,
  concurrency: 8,
  imageConcurrency: 4,
  onFace: () => {},
}

/** Images too small to hold a usable face are not worth fetching. */
const MIN_IMAGE_BYTES = 4_000

export class Crawler {
  private robots = new RobotsCache()

  constructor(private index: FaceIndex) {}

  /**
   * Crawl from `seeds`, indexing every face found.
   * Yields progress so the UI can report as it goes.
   */
  async *crawl(
    seeds: string[],
    options: CrawlOptions,
    signal: AbortSignal,
  ): AsyncGenerator<CrawlProgress> {
    const opts = { ...DEFAULTS, ...options }
    const queue: Array<{ url: string; depth: number }> = []
    const queued = new Set<string>()

    for (const s of seeds) {
      const n = normalise(s)
      if (n && !queued.has(n)) {
        queue.push({ url: n, depth: 0 })
        queued.add(n)
      }
    }

    const seedHosts = new Set(
      seeds.map((s) => {
        try {
          return new URL(normalise(s) ?? s).hostname
        } catch {
          return ""
        }
      }),
    )

    let pagesVisited = 0
    let imagesSeen = 0
    let facesIndexed = 0
    let started = 0

    // Workers pull from the shared queue so a slow host never blocks a fast one.
    // Progress is funnelled back through this buffer because a generator cannot
    // yield from inside a worker.
    const pending: CrawlProgress[] = []
    let wake: (() => void) | null = null
    const emit = (p: CrawlProgress) => {
      pending.push(p)
      wake?.()
      wake = null
    }

    const worker = async (): Promise<void> => {
      for (;;) {
        if (signal.aborted || started >= opts.maxPages) return
        const next = queue.shift()
        if (!next) return
        const { url, depth } = next

        if (this.index.hasVisited(url)) continue
        started++

        if (!(await this.robots.isAllowed(url, opts.requestTimeoutMs))) {
          emit({ pagesVisited, pagesQueued: queue.length, imagesSeen, facesIndexed, currentUrl: url, skipped: "robots.txt" })
          continue
        }

        await this.robots.throttle(url)
        if (signal.aborted) return

        let html: string
        try {
          const res = await fetch(url, {
            headers: { "User-Agent": crawlerUA(), Accept: "text/html,application/xhtml+xml" },
            redirect: "follow",
            signal: AbortSignal.any([signal, AbortSignal.timeout(opts.requestTimeoutMs)]),
          })
          if (!res.ok || !(res.headers.get("content-type") ?? "").includes("html")) {
            this.index.markVisited(url, 0)
            continue
          }
          html = await res.text()
        } catch {
          this.index.markVisited(url, 0)
          continue
        }

        pagesVisited++
        const title = pageTitle(html) ?? hostOf(url)
        const imageUrls = extractImages(html, url).slice(0, opts.maxImagesPerPage)

        // Queue links before processing images so other workers stay fed.
        if (depth < opts.maxDepth) {
          for (const link of extractLinks(html, url)) {
            if (queued.has(link) || queued.size > opts.maxPages * 6) continue
            if (opts.sameHostOnly && !seedHosts.has(hostOf(link))) continue
            queue.push({ url: link, depth: depth + 1 })
            queued.add(link)
          }
        }

        let pageFaces = 0
        await mapLimit(imageUrls, opts.imageConcurrency, async (imageUrl) => {
          if (signal.aborted) return
          imagesSeen++
          const found = await this.indexImage(imageUrl, url, title, opts, signal)
          pageFaces += found
          facesIndexed += found
        })

        this.index.markVisited(url, pageFaces)
        emit({ pagesVisited, pagesQueued: queue.length, imagesSeen, facesIndexed, currentUrl: url })
      }
    }

    const crew = Array.from({ length: Math.max(1, opts.concurrency) }, () => worker())
    const all = Promise.all(crew).then(() => {
      wake?.()
      wake = null
    })

    let done = false
    void all.then(() => {
      done = true
    })

    while (!done || pending.length) {
      if (pending.length) {
        yield pending.shift()!
        continue
      }
      if (signal.aborted) break
      await new Promise<void>((resolve) => {
        wake = resolve
        setTimeout(resolve, 120)
      })
    }

    await all
  }

  /** Fetch one image, embed every face in it, and store them. Returns face count. */
  private async indexImage(
    imageUrl: string,
    pageUrl: string,
    title: string,
    opts: Required<CrawlOptions>,
    signal: AbortSignal,
  ): Promise<number> {
    const timeoutMs = opts.requestTimeoutMs
    let bytes: Buffer
    try {
      if (!(await this.robots.isAllowed(imageUrl, timeoutMs))) return 0
      const res = await fetch(imageUrl, {
        headers: { "User-Agent": crawlerUA(), Accept: "image/*", Referer: pageUrl },
        redirect: "follow",
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
      })
      if (!res.ok) return 0
      bytes = Buffer.from(await res.arrayBuffer())
    } catch {
      return 0
    }

    if (bytes.length < MIN_IMAGE_BYTES || !looksLikeImage(bytes)) return 0

    try {
      const faces = await embedAll(bytes, 8)
      if (!faces.length) return 0

      const hash = await pHash(bytes).catch(() => "")
      const domain = hostOf(pageUrl)
      let stored = 0
      faces.forEach((f, ordinal) => {
        // Report before storing: a caller hunting one person wants the hit now,
        // and `add` returning false (already indexed) must not hide it.
        opts.onFace({ pageUrl, imageUrl, domain, title, vector: f.vector, bytes })
        const isNew = this.index.add({
          pageUrl,
          imageUrl,
          domain,
          title,
          vector: f.vector,
          pHash: hash,
          faceOrdinal: ordinal,
        })
        if (isNew) stored++
      })
      return stored
    } catch {
      return 0
    }
  }
}

/** Run `fn` over `items` with bounded concurrency. */
async function mapLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let cursor = 0
  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    for (;;) {
      const i = cursor++
      if (i >= items.length) return
      await fn(items[i]!)
    }
  })
  await Promise.all(workers)
}

// --- HTML extraction -------------------------------------------------------

/** Absolute, deduplicated image URLs referenced by a page. */
export function extractImages(html: string, baseUrl: string): string[] {
  const out = new Set<string>()

  const push = (raw: string | undefined) => {
    if (!raw) return
    const abs = absolute(raw.trim(), baseUrl)
    if (abs && /\.(jpe?g|png|webp|bmp)(\?|#|$)/i.test(abs)) out.add(abs)
  }

  for (const m of html.matchAll(/<img[^>]+>/gi)) {
    const tag = m[0]
    push(attr(tag, "src"))
    push(attr(tag, "data-src"))
    push(attr(tag, "data-original"))
    // srcset holds "url size, url size"; take each URL.
    const srcset = attr(tag, "srcset")
    if (srcset) for (const part of srcset.split(",")) push(part.trim().split(/\s+/)[0])
  }

  for (const m of html.matchAll(/<meta[^>]+property=["']og:image["'][^>]+>/gi)) {
    push(attr(m[0], "content"))
  }

  return [...out]
}

/** Absolute, deduplicated http(s) page links. */
export function extractLinks(html: string, baseUrl: string): string[] {
  const out = new Set<string>()
  for (const m of html.matchAll(/<a[^>]+href=["']([^"']+)["']/gi)) {
    const abs = absolute(m[1]!.trim(), baseUrl)
    if (!abs) continue
    if (/\.(jpe?g|png|webp|gif|pdf|zip|mp4|mp3|css|js)(\?|#|$)/i.test(abs)) continue
    const n = normalise(abs)
    if (n) out.add(n)
  }
  return [...out]
}

export function pageTitle(html: string): string | undefined {
  const m = html.match(/<title[^>]*>([\s\S]{0,300}?)<\/title>/i)
  return m?.[1]?.replace(/\s+/g, " ").trim() || undefined
}

function attr(tag: string, name: string): string | undefined {
  const m = tag.match(new RegExp(`${name}\\s*=\\s*["']([^"']+)["']`, "i"))
  return m?.[1]
}

function absolute(href: string, base: string): string | undefined {
  if (!href || href.startsWith("data:") || href.startsWith("javascript:")) return undefined
  try {
    return new URL(href, base).toString()
  } catch {
    return undefined
  }
}

/** Drop the fragment and trailing slash so the same page queues once. */
function normalise(u: string): string | undefined {
  try {
    const url = new URL(u.startsWith("http") ? u : `https://${u}`)
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined
    url.hash = ""
    let s = url.toString()
    if (s.endsWith("/") && url.pathname !== "/") s = s.slice(0, -1)
    return s
  } catch {
    return undefined
  }
}

function hostOf(u: string): string {
  try {
    return new URL(u).hostname.replace(/^www\./, "")
  } catch {
    return ""
  }
}
