import type { Candidate, EngineReport, Forensics, ImageInput, ReportRow, ScoredCandidate } from "./types.ts"
import { resolveInput } from "./input.ts"
import { analyze } from "../forensics/analyze.ts"
import { pHash } from "../forensics/hashes.ts"
import { dedupe, runEngines, BROWSER_UA, type SearchEngine } from "../search/engine.ts"
import { YandexEngine } from "../search/yandex.ts"
import { TinEyeEngine } from "../search/tineye.ts"
import { BingEngine } from "../search/bing.ts"
import { lensLink } from "../search/google.ts"
import { ensureModels, modelsReady, type DownloadProgress } from "../match/models.ts"
import { bestMatch, cosine, embedAll } from "../match/embed.ts"
import { cropToFace } from "../match/crop.ts"
import { describeAttributes, readAttributes } from "../match/attributes.ts"
import { describePose, estimatePose } from "../match/pose.ts"
import { attributesReady } from "../match/models.ts"
import { decodeRGB } from "../match/detect.ts"
import { readJpeg } from "../forensics/jpeg.ts"
import { analyseLineage } from "./lineage.ts"
import { FACE_SCORE_CEILING, faceConfidence, rankResults, scoreCandidate } from "../match/score.ts"
import { FaceIndex } from "../index/store.ts"
import { Crawler } from "../index/crawler.ts"

/** How many search hits we are willing to download and face-match. */
const MATCH_BUDGET = 36
/** Raised when both the face crop and the full frame were searched. */
const MATCH_BUDGET_TWO_PASS = 48
/** Parallel candidate downloads. Polite to the hosts, still fast. */
const CONCURRENCY = 6
const CANDIDATE_TIMEOUT_MS = 15_000

/** Below this cosine a crawled face is a different person; not worth reporting. */
const CRAWL_MATCH_FLOOR = 0.28
/** Pages to walk when the user points FCID at a site to search. */
const CRAWL_PAGES = 30
const CRAWL_DEPTH = 2

export interface PipelineEvents {
  onReportRow: (row: ReportRow) => void
  onStatus: (text: string) => void
  onEngineReports: (reports: EngineReport[]) => void
  onResult: (result: ScoredCandidate) => void
  onModelProgress: (p: DownloadProgress) => void
  onError: (message: string) => void
  /** An engine that can only hand back a link rather than parseable results. */
  onDeepLink?: (link: { engine: string; url: string }) => void
}

export interface RunOptions {
  /** A site to crawl and face-match against, in addition to the engines. */
  crawlSeed?: string
}

export interface PipelineOutcome {
  input: ImageInput
  forensics: Forensics
  results: ScoredCandidate[]
  reports: EngineReport[]
}

export function defaultEngines(): SearchEngine[] {
  // Three engines answering different questions: Yandex is the strongest at
  // "other photos of this person", Bing returns both exact-copy pages and
  // visually similar images as structured JSON, TinEye is exact copies only.
  return [new YandexEngine(), new BingEngine(), new TinEyeEngine()]
}

/**
 * The full FCID run: resolve → face framing → search → local matching → score.
 *
 * Forensics runs alongside all of it because it is independent and always
 * succeeds offline, so the report keeps filling even when the network half is
 * slow or blocked.
 */
export async function run(
  raw: string,
  ev: PipelineEvents,
  signal: AbortSignal,
  options: RunOptions = {},
  engines = defaultEngines(),
): Promise<PipelineOutcome> {
  ev.onStatus("Resolving input…")
  const input = await resolveInput(raw)

  const forensicsTask = analyze(input, ev.onReportRow)

  // --- Reference face, and the framing decision that depends on it -----------

  let referenceFace: Float32Array | undefined
  let searchBytes = input.bytes
  let searchUrl = input.publicUrl
  let cropped = false

  if (await ensureFaceModels(ev, signal)) {
    ev.onStatus("Locating a face in the reference image…")
    try {
      const faces = await embedAll(input.bytes, 5)
      referenceFace = faces[0]?.vector

      await profileSubject(input.bytes, faces, ev)

      // One face means no ambiguity about who is being searched for, so frame
      // the query on it. Engines match on the whole frame — searching a
      // full-length photo returns the room, not the person.
      if (faces.length === 1) {
        const crop = await cropToFace(input.bytes, [faces[0]!.face])
        if (crop) {
          cropped = true
          searchBytes = crop.bytes
          // The crop exists nowhere online, so the original's URL no longer
          // describes what we are searching. Uploading is the only honest route.
          searchUrl = undefined
          ev.onReportRow({
            section: "SIGNALS",
            label: "Search framing",
            value: `cropped to the single face (${crop.plan.width}px box → ${crop.side}px)`,
            notable: true,
          })
        }
      } else if (faces.length > 1) {
        ev.onReportRow({
          section: "SIGNALS",
          label: "Search framing",
          value: `${faces.length} faces — searching the whole frame`,
        })
      }
    } catch (err) {
      ev.onError(`Face model failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const searchInput: ImageInput = { ...input, bytes: searchBytes, publicUrl: searchUrl }

  // --- External engines ------------------------------------------------------

  ev.onStatus(searchUrl ? "Querying reverse-image engines…" : "Uploading to search engines and querying…")

  // Cropping to the face is what finds *other* photos of the person — but it
  // also throws away every exact-copy match of the photo actually posted, since
  // no page online hosts our crop. So when a crop happened, the full frame is
  // searched too and the two result sets are merged. The passes run
  // concurrently, so this costs bandwidth rather than wall-clock time.
  const passes: ImageInput[] = cropped ? [searchInput, input] : [searchInput]

  const searchTask = runPasses(engines, passes, signal, ev)
  const lensTask = lensDeepLink(searchInput, ev, signal)

  const [forensics, search] = await Promise.all([forensicsTask, searchTask, lensTask])
  ev.onEngineReports(search.reports)

  const referencePHash = forensics.hashes.pHash
  const index = openIndex(ev)
  const scored: ScoredCandidate[] = []

  // --- FCID's own index: instant, offline, no third party --------------------

  if (index && referenceFace) {
    try {
      for (const hit of index.search(referenceFace, 25)) {
        ev.onResult({
          engine: "fcid-index",
          imageUrl: hit.imageUrl,
          pageUrl: hit.pageUrl,
          domain: hit.domain,
          title: hit.title,
          rank: 0,
          score: Math.min(FACE_SCORE_CEILING, faceConfidence(hit.cosine)),
          breakdown: { faceCosine: hit.cosine, rankWeight: 1 },
          reason: `Face similarity ${hit.cosine.toFixed(3)} cosine — from FCID's own index.`,
        })
      }
    } catch (err) {
      ev.onError(`Local index query failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  // --- Scoring engine hits, and crawling a site, at the same time ------------

  const shortlist = search.candidates.slice(0, cropped ? MATCH_BUDGET_TWO_PASS : MATCH_BUDGET)

  const scoreTask = async (): Promise<void> => {
    if (!shortlist.length) return
    ev.onStatus(
      referenceFace
        ? `Comparing ${shortlist.length} of ${search.candidates.length} hits against your face…`
        : `Comparing ${shortlist.length} of ${search.candidates.length} hits by image similarity…`,
    )
    await mapLimit(shortlist, CONCURRENCY, async (candidate) => {
      if (signal.aborted) return
      const result = await scoreOne(candidate, {
        referencePHash,
        referenceFace,
        total: shortlist.length,
        signal,
      })
      scored.push(result)
      ev.onResult(result)
    })
  }

  const crawlTask = async (): Promise<void> => {
    if (!options.crawlSeed || !index) return
    if (!referenceFace) {
      ev.onError("Crawling needs a face in the reference image — none was detected.")
      return
    }
    try {
      await crawlForMatches(options.crawlSeed, referenceFace, index, ev, signal)
    } catch (err) {
      ev.onError(`Crawl failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  await Promise.all([scoreTask(), crawlTask()])

  // Propagation: what the copies say collectively, which no single one can.
  try {
    for (const row of analyseLineage(scored, readJpeg(input.bytes)).rows) ev.onReportRow(row)
  } catch (err) {
    ev.onError(`Propagation analysis failed: ${err instanceof Error ? err.message : String(err)}`)
  }

  // Everything downloaded and embedded is kept, so the index compounds with use.
  if (index) {
    try {
      const learned = await harvest(index, scored, signal)
      if (learned) ev.onStatus(`Learned ${learned} new face${learned === 1 ? "" : "s"} into FCID's index.`)
    } catch {
      // Indexing is a bonus; never let it fail a search.
    }
    index.close()
  }

  return { input, forensics, results: rankResults(scored), reports: search.reports }
}

/**
 * Apparent age, gender and head pose for the detected faces.
 *
 * Best-effort throughout: an older install may predate the attribute model, and
 * a face at the very edge of the frame can produce a degenerate pose fit. Either
 * way the search must carry on, so nothing here is allowed to throw upward.
 */
async function profileSubject(
  bytes: Buffer,
  faces: Array<{ face: { box: [number, number, number, number]; landmarks: Array<[number, number]>; score: number } }>,
  ev: PipelineEvents,
): Promise<void> {
  if (!faces.length) return

  try {
    const pose = estimatePose(faces[0]!.face.landmarks)
    ev.onReportRow({ section: "SUBJECT", label: "Head pose", value: describePose(pose) })
  } catch {
    // Degenerate landmarks; the rest of the section is still worth reporting.
  }

  if (!(await attributesReady())) return

  try {
    const img = await decodeRGB(bytes)
    for (const [i, f] of faces.slice(0, 3).entries()) {
      const attrs = await readAttributes(img, f.face)
      ev.onReportRow({
        section: "SUBJECT",
        label: faces.length > 1 ? `Face ${i + 1}` : "Estimate",
        value: describeAttributes(attrs),
        notable: true,
      })
    }
  } catch {
    // The attribute model is a bonus; never let it cost us the search.
  }
}

/**
 * Run every engine over every framing of the image, and merge what comes back.
 *
 * Each engine reports once, with its counts summed across passes — two lines
 * saying `bing` would be worse than useless in a status bar. A pass that fails
 * only downgrades the engine's status if no other pass succeeded, so one
 * throttled request cannot make a working engine look broken.
 */
async function runPasses(
  engines: SearchEngine[],
  passes: ImageInput[],
  signal: AbortSignal,
  ev: PipelineEvents,
): Promise<{ candidates: Candidate[]; reports: EngineReport[] }> {
  const merged = new Map<string, EngineReport>()

  const absorb = (r: EngineReport): void => {
    const existing = merged.get(r.engine)
    if (!existing) {
      merged.set(r.engine, { ...r })
    } else {
      existing.count += r.count
      // "ok" from any pass wins; a later failure must not erase a success.
      if (existing.status !== "ok") {
        existing.status = r.status === "ok" || existing.status === "blocked" ? r.status : existing.status
        existing.message = r.status === "ok" ? undefined : (existing.message ?? r.message)
      }
      if (existing.count > 0) existing.status = "ok"
    }
    ev.onEngineReports([merged.get(r.engine)!])
  }

  const results = await Promise.all(passes.map((input) => runEngines(engines, input, signal, absorb)))

  return {
    candidates: dedupe(results.flatMap((r) => r.candidates)),
    reports: [...merged.values()],
  }
}

/**
 * Google Lens: upload works, results do not.
 *
 * Google renders Lens results entirely in JavaScript, so there is nothing to
 * parse. Rather than pretend otherwise, FCID uploads the photo and reports the
 * ready-made results URL as a link the user can open in one click.
 */
async function lensDeepLink(input: ImageInput, ev: PipelineEvents, signal: AbortSignal): Promise<void> {
  try {
    const { url } = await lensLink(input.bytes, input.publicUrl, signal)
    ev.onDeepLink?.({ engine: "google-lens", url })
    ev.onEngineReports([
      {
        engine: "google-lens",
        status: "link",
        count: 0,
        message: "Google renders Lens results in JavaScript — open the link to view them.",
      },
    ])
  } catch (err) {
    ev.onEngineReports([
      {
        engine: "google-lens",
        status: "blocked",
        count: 0,
        message: err instanceof Error ? err.message : String(err),
      },
    ])
  }
}

/**
 * Walk a site the user named, face-matching every image as it is found.
 *
 * This is FCID acting as its own engine rather than a front-end to someone
 * else's: the pages are fetched here, the faces embedded here, and the
 * comparison made here. robots.txt is obeyed on every request.
 */
async function crawlForMatches(
  seed: string,
  referenceFace: Float32Array,
  index: FaceIndex,
  ev: PipelineEvents,
  signal: AbortSignal,
): Promise<void> {
  const crawler = new Crawler(index)
  let matches = 0
  let seenFaces = 0
  const reported = new Set<string>()

  const onFace = (f: {
    pageUrl: string
    imageUrl: string
    domain: string
    title: string
    vector: Float32Array
    bytes: Buffer
  }): void => {
    seenFaces++
    const score = cosine(referenceFace, f.vector)
    if (score < CRAWL_MATCH_FLOOR) return
    // One image can hold several faces; report the page once, on its best face.
    if (reported.has(f.imageUrl)) return
    reported.add(f.imageUrl)
    matches++
    ev.onResult({
      engine: "crawl",
      imageUrl: f.imageUrl,
      pageUrl: f.pageUrl,
      domain: f.domain,
      title: f.title,
      rank: 0,
      score: Math.min(FACE_SCORE_CEILING, faceConfidence(score)),
      breakdown: { faceCosine: score, rankWeight: 1 },
      reason: `Face similarity ${score.toFixed(3)} cosine — found by crawling ${f.domain}.`,
      thumbnail: f.bytes,
    })
  }

  for await (const p of crawler.crawl(
    [seed],
    { maxPages: CRAWL_PAGES, maxDepth: CRAWL_DEPTH, onFace },
    signal,
  )) {
    ev.onStatus(
      `Crawling ${seed} — ${p.pagesVisited} pages, ${p.imagesSeen} images, ${seenFaces} faces, ${matches} match${
        matches === 1 ? "" : "es"
      }${p.skipped ? ` [${p.skipped}]` : ""}`,
    )
  }

  ev.onStatus(
    matches
      ? `Crawl of ${seed} finished — ${matches} face match${matches === 1 ? "" : "es"} from ${seenFaces} faces.`
      : `Crawl of ${seed} finished — ${seenFaces} faces seen, none matched.`,
  )
}

/** Opening the index must never be fatal — a corrupt cache just disables it. */
function openIndex(ev: PipelineEvents): FaceIndex | null {
  try {
    return new FaceIndex()
  } catch (err) {
    ev.onError(`Local index unavailable: ${err instanceof Error ? err.message : String(err)}`)
    return null
  }
}

/** Store every face from the candidate images this run already fetched. */
async function harvest(index: FaceIndex, scored: ScoredCandidate[], signal: AbortSignal): Promise<number> {
  let learned = 0
  for (const c of scored) {
    if (signal.aborted) break
    if (!c.thumbnail || c.engine === "fcid-index" || c.engine === "crawl") continue
    try {
      const faces = await embedAll(c.thumbnail, 8)
      if (!faces.length) continue
      const hash = await pHash(c.thumbnail).catch(() => "")
      faces.forEach((f, ordinal) => {
        if (
          index.add({
            pageUrl: c.pageUrl,
            imageUrl: c.imageUrl,
            domain: c.domain,
            title: c.title,
            vector: f.vector,
            pHash: hash,
            faceOrdinal: ordinal,
          })
        ) {
          learned++
        }
      })
    } catch {
      // A single undecodable candidate must not stop the harvest.
    }
  }
  return learned
}

async function ensureFaceModels(ev: PipelineEvents, signal: AbortSignal): Promise<boolean> {
  if (await modelsReady()) return true
  try {
    ev.onStatus("First run: downloading face-recognition models (~170 MB, once)…")
    await ensureModels(ev.onModelProgress)
    return true
  } catch (err) {
    if (signal.aborted) return false
    ev.onError(`Could not fetch face models — falling back to image similarity. ${String(err)}`)
    return false
  }
}

interface ScoreContext {
  referencePHash: string
  referenceFace?: Float32Array
  total: number
  signal: AbortSignal
}

async function scoreOne(candidate: Candidate, ctx: ScoreContext): Promise<ScoredCandidate> {
  let bytes: Buffer | undefined
  let candidatePHash: string | undefined
  let faceCosine: number | undefined
  let profile: ReturnType<typeof readJpeg>

  try {
    const res = await fetch(candidate.imageUrl, {
      headers: { "User-Agent": BROWSER_UA, Accept: "image/*", Referer: "https://yandex.com/" },
      signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(CANDIDATE_TIMEOUT_MS)]),
      redirect: "follow",
    })
    if (res.ok) {
      const b = Buffer.from(await res.arrayBuffer())
      if (b.length > 128) bytes = b
    }
  } catch {
    // Dead links and hotlink blocks are routine; the candidate is still listed.
  }

  if (bytes) {
    try {
      candidatePHash = await pHash(bytes)
    } catch {
      /* undecodable image */
    }
    // Read the copy's own quantization tables. This is what makes propagation
    // analysis possible, and the bytes are already here.
    profile = readJpeg(bytes)
    if (ctx.referenceFace) {
      try {
        faceCosine = await bestMatch(ctx.referenceFace, bytes)
      } catch {
        /* no face, or model hiccup on this image */
      }
    }
  }

  const scored = scoreCandidate({
    candidate,
    candidatePHash,
    referencePHash: ctx.referencePHash,
    faceCosine,
    referenceHasFace: Boolean(ctx.referenceFace),
    totalCandidates: ctx.total,
  })

  return { ...scored, thumbnail: bytes, jpegSignature: profile?.signature, jpegQuality: profile?.quality }
}

/** Run `fn` over `items` with bounded concurrency, preserving completion order. */
async function mapLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let cursor = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const i = cursor++
      if (i >= items.length) return
      await fn(items[i]!)
    }
  })
  await Promise.all(workers)
}
