import type { ReportRow, ScoredCandidate } from "./types.ts"
import type { JpegProfile } from "../forensics/jpeg.ts"

/**
 * Propagation analysis: how this image spread, and where your copy sits in it.
 *
 * This is the one thing here that is not a reimplementation of an existing
 * technique. Every piece it uses is ordinary — quantization tables, perceptual
 * hashes, engine crawl dates — but the pieces are normally used on *one* image
 * at a time. FCID already downloads every copy it finds in order to face-match
 * it, so the tables of thirty copies of the same photo are sitting in memory
 * with nobody reading them.
 *
 * Read them, and two things fall out that no single-image tool can see:
 *
 *   **Pipelines.** Copies with byte-identical quantization tables came out of
 *   the same encoder at the same setting. That groups a scatter of URLs into
 *   the routes the image actually travelled — one cluster is a platform's
 *   re-encoder, another is everyone who re-hosted the original file untouched.
 *
 *   **Where your file sits.** If the user's own file shares a signature with a
 *   cluster, their copy came through that same route. That is a genuinely
 *   different question from "does this image appear online", and it is the one
 *   people actually mean when they ask where a photo came from.
 *
 * What this deliberately does *not* do is draw arrows. It is tempting to order
 * copies by quality and call it a derivation tree, but re-encoding does not
 * monotonically decrease the quality *setting* — platforms routinely re-encode a
 * low-quality source at q90 — so those arrows would be fiction. Grouping and
 * dating are supportable; a family tree is not.
 */

/** pHash distance within which a candidate is a copy of this image, not a lookalike. */
const COPY_DISTANCE = 12
/** Clusters smaller than this are noise rather than a route. */
const MIN_PIPELINE = 2

export interface Pipeline {
  signature: string
  /** libjpeg quality, when the tables are Annex K scaled. */
  quality?: number
  domains: string[]
  count: number
  /** Earliest date any copy in this cluster was seen. */
  earliest?: string
  /** This cluster encoded the user's own file too. */
  matchesQuery: boolean
}

export interface Lineage {
  /** Copies of this exact image, dated where the engine said so. */
  copies: ScoredCandidate[]
  pipelines: Pipeline[]
  /** Earliest dated copy — the best available lower bound on first appearance. */
  earliest?: ScoredCandidate
  /** How many copies came back with no date at all. */
  undated: number
  rows: ReportRow[]
}

/**
 * Build the propagation picture from scored candidates.
 *
 * `queryProfile` is the user's own file, so its signature can be located among
 * the clusters.
 */
export function analyseLineage(
  scored: ScoredCandidate[],
  queryProfile: JpegProfile | undefined,
): Lineage {
  // Only actual copies. A different photo of the same person tells you nothing
  // about how *this* image travelled, and including it would make the counts lie.
  const copies = scored
    .filter((c) => c.breakdown.pHashDistance !== undefined && c.breakdown.pHashDistance <= COPY_DISTANCE)
    .sort((a, b) => compareDates(a.firstSeen, b.firstSeen))

  const dated = copies.filter((c) => c.firstSeen)
  const undated = copies.length - dated.length

  const groups = new Map<string, ScoredCandidate[]>()
  for (const c of copies) {
    if (!c.jpegSignature) continue
    const list = groups.get(c.jpegSignature) ?? []
    list.push(c)
    groups.set(c.jpegSignature, list)
  }

  const pipelines: Pipeline[] = [...groups.entries()]
    .map(([signature, members]) => ({
      signature,
      quality: members.find((m) => m.jpegQuality !== undefined)?.jpegQuality,
      domains: [...new Set(members.map((m) => m.domain).filter(Boolean))],
      count: members.length,
      earliest: members.map((m) => m.firstSeen).filter(Boolean).sort()[0],
      matchesQuery: Boolean(queryProfile && queryProfile.signature === signature),
    }))
    .filter((p) => p.count >= MIN_PIPELINE || p.matchesQuery)
    .sort((a, b) => b.count - a.count)

  const lineage: Lineage = {
    copies,
    pipelines,
    earliest: dated[0],
    undated,
    rows: [],
  }
  lineage.rows = describe(lineage, queryProfile)
  return lineage
}

/** Undated copies sort last; a missing date is not an early one. */
function compareDates(a: string | undefined, b: string | undefined): number {
  if (a && b) return a < b ? -1 : a > b ? 1 : 0
  if (a) return -1
  if (b) return 1
  return 0
}

function describe(l: Lineage, queryProfile: JpegProfile | undefined): ReportRow[] {
  const rows: ReportRow[] = []
  const section = "PROPAGATION"

  if (!l.copies.length) {
    return [
      {
        section,
        label: "Copies",
        value: "no exact copies of this image were found — nothing to trace",
      },
    ]
  }

  const domains = new Set(l.copies.map((c) => c.domain).filter(Boolean))
  rows.push({
    section,
    label: "Copies traced",
    value: `${l.copies.length} across ${domains.size} domain${domains.size === 1 ? "" : "s"}`,
  })

  if (l.earliest) {
    rows.push({
      section,
      label: "First appearance",
      value: `${l.earliest.firstSeen} · ${l.earliest.domain}`,
      notable: true,
    })
    rows.push({ section, label: "", value: l.earliest.pageUrl })
  }

  if (l.undated) {
    rows.push({
      section,
      label: "Undated copies",
      value: `${l.undated} — the engine that found them reports no date`,
    })
  }

  const mine = l.pipelines.find((p) => p.matchesQuery)
  if (mine) {
    rows.push({
      section,
      label: "Your copy's route",
      value: `${mine.count} cop${mine.count === 1 ? "y" : "ies"} online share${
        mine.count === 1 ? "s" : ""
      } your file's exact encoder — ${mine.domains
        .slice(0, 3)
        .join(", ")}`,
      notable: true,
    })
  } else if (queryProfile) {
    rows.push({
      section,
      label: "Your copy's route",
      value: `encoder ${queryProfile.signature} matches none of the copies — yours was re-encoded separately`,
      notable: true,
    })
  }

  for (const p of l.pipelines.slice(0, 4)) {
    const q = p.quality !== undefined ? ` q${p.quality}` : ""
    const seen = p.earliest ? ` from ${p.earliest}` : ""
    rows.push({
      section,
      label: `Pipeline ${p.signature.slice(0, 6)}`,
      value:
        `${p.count} cop${p.count === 1 ? "y" : "ies"}${q}${seen} · ${p.domains.slice(0, 3).join(", ")}` +
        (p.matchesQuery ? "   ← yours" : ""),
      notable: p.matchesQuery,
    })
  }

  return rows
}
