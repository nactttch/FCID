import type { Candidate, ScoredCandidate } from "../core/types.ts"
import { hamming } from "../forensics/hashes.ts"

/**
 * Turning raw signals into the number the user sees.
 *
 * FCID reports two genuinely different findings and refuses to blur them:
 *
 *   1. "This is the same photo."      — perceptual hash distance is tiny.
 *   2. "This looks like the same person." — ArcFace cosine similarity is high.
 *
 * The first is near-certain; the second is a measurement with real error bars.
 * Every score carries the breakdown that produced it, so the percentage is
 * never a black box.
 */

/** pHash distance at or below this means the same image, merely re-encoded. */
const SAME_IMAGE_DISTANCE = 8
/** Above this, the images are unrelated as far as hashing can tell. */
const HASH_NOISE_FLOOR = 22

/**
 * ArcFace cosine at which a match is a coin flip. Below ~0.28 the pair is almost
 * certainly different people; above ~0.6 it is almost certainly the same one.
 */
const FACE_MIDPOINT = 0.35
const FACE_STEEPNESS = 9
/**
 * A face match never scores above this, so that a confirmed identical image
 * (which starts at 0.90) always sorts above the best possible face-only result.
 */
export const FACE_SCORE_CEILING = 0.89

function sigmoid(x: number): number {
  return 1 / (1 + Math.exp(-x))
}

/** Map an ArcFace cosine similarity to a 0..1 confidence. */
export function faceConfidence(cosine: number): number {
  return sigmoid((cosine - FACE_MIDPOINT) * FACE_STEEPNESS)
}

export interface ScoreInputs {
  candidate: Candidate
  /** pHash of the candidate image, when it downloaded successfully. */
  candidatePHash?: string
  referencePHash: string
  /** Best cosine against any face in the candidate; undefined if no face found. */
  faceCosine?: number
  /** Whether the reference image itself contained a detectable face. */
  referenceHasFace: boolean
  totalCandidates: number
}

export function scoreCandidate(inp: ScoreInputs): ScoredCandidate {
  const { candidate, candidatePHash, referencePHash, faceCosine, referenceHasFace } = inp

  const pHashDistance = candidatePHash ? hamming(referencePHash, candidatePHash) : undefined

  // Engine rank is a weak prior — it nudges ties, never drives the result.
  const rankWeight = 1 - Math.min(1, candidate.rank / Math.max(20, inp.totalCandidates))

  let score: number
  let reason: string

  if (pHashDistance !== undefined && pHashDistance <= SAME_IMAGE_DISTANCE) {
    // Identical imagery is the strongest evidence available and must outrank a
    // face match, which is why this band tops out above the face ceiling below.
    score = 0.99 - (pHashDistance / SAME_IMAGE_DISTANCE) * 0.09
    reason = `Same photo (perceptual hash distance ${pHashDistance}/64) — this is your image, reposted.`
  } else if (faceCosine !== undefined) {
    const conf = faceConfidence(faceCosine)
    // A near-duplicate hash on top of a face match reinforces it slightly.
    const hashBoost =
      pHashDistance !== undefined && pHashDistance < HASH_NOISE_FLOOR
        ? (HASH_NOISE_FLOOR - pHashDistance) / HASH_NOISE_FLOOR * 0.08
        : 0
    score = Math.min(FACE_SCORE_CEILING, conf + hashBoost)
    reason =
      `Face similarity ${faceCosine.toFixed(3)} cosine` +
      (faceCosine >= 0.6
        ? " — very likely the same person."
        : faceCosine >= 0.4
          ? " — plausibly the same person."
          : faceCosine >= 0.28
            ? " — weak resemblance, treat with caution."
            : " — probably a different person.")
  } else if (referenceHasFace) {
    score = 0.1 * rankWeight
    reason = "No detectable face in this result — matched on page context only."
  } else {
    // No face anywhere in the pipeline: fall back to visual similarity alone.
    score =
      pHashDistance !== undefined
        ? Math.max(0, 1 - pHashDistance / 64) * 0.7
        : 0.15 * rankWeight
    reason =
      pHashDistance !== undefined
        ? `Visual similarity only (hash distance ${pHashDistance}/64); no face to compare.`
        : "Listed by the search engine; image could not be downloaded for comparison."
  }

  return {
    ...candidate,
    score: Math.max(0, Math.min(1, score)),
    breakdown: { faceCosine, pHashDistance, rankWeight },
    reason,
  }
}

/** Highest confidence first; ties broken by the engine's own ranking. */
export function rankResults(list: ScoredCandidate[]): ScoredCandidate[] {
  return [...list].sort((a, b) => b.score - a.score || a.rank - b.rank)
}
