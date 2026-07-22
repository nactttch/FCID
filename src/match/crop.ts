import sharp from "sharp"
import type { Face } from "./detect.ts"

/**
 * Framing the search on the face.
 *
 * Reverse-image engines match on the *whole frame*. Hand them a full-length
 * photo and they answer with the sofa, the wallpaper and the shirt — the face is
 * a few percent of the pixels and gets averaged away. Crop in on the face first
 * and the same engines start returning people who look like that face, which is
 * the question actually being asked.
 *
 * This only fires when there is exactly one face. With two or more, cropping
 * would silently pick a subject on the user's behalf, and picking wrong is worse
 * than searching the whole frame.
 */

/**
 * How much of the crop the face itself should fill.
 *
 * Expressed as a target rather than a margin because the target is what
 * actually matters: whatever the face's size in the original, the detection box
 * should end up spanning roughly this fraction of the crop's edge. The
 * remainder is hair, jaw and a little background — enough context for the
 * engines without handing them a room to match on.
 *
 * Measured on a 2000x1400 frame with a small subject, this lifts the face from
 * 1.6% of the pixels to 25%, and the identity survives it: the embedding of the
 * crop sits at 0.99 cosine against the embedding of the original.
 */
const FACE_FILL = 0.62
/** Engines do poorly with tiny inputs; upscale a small crop to at least this. */
const MIN_SIDE = 512
/** No point sending more than this — it only costs upload time. */
const MAX_SIDE = 1400

export interface CropPlan {
  left: number
  top: number
  width: number
  height: number
}

/**
 * Square crop box around a face, expanded by `MARGIN` and clamped to the image.
 *
 * Pure and exported so the geometry can be tested without running a model or
 * touching a decoder.
 */
export function planCrop(face: Face, imageWidth: number, imageHeight: number): CropPlan {
  const [x1, y1, x2, y2] = face.box
  const cx = (x1 + x2) / 2
  const cy = (y1 + y2) / 2

  // A square box keeps the aspect ratio the recogniser was trained on and stops
  // a wide detection from swallowing the background either side of the head.
  const side = Math.max(x2 - x1, y2 - y1) / FACE_FILL

  // Clamp the *size* before the position, so a box larger than the image shrinks
  // to fit instead of being slid off one edge.
  const fitted = Math.min(side, imageWidth, imageHeight)
  const half = fitted / 2

  const left = Math.round(Math.min(Math.max(cx - half, 0), imageWidth - fitted))
  const top = Math.round(Math.min(Math.max(cy - half, 0), imageHeight - fitted))
  const size = Math.round(fitted)

  return { left, top, width: size, height: size }
}

/** Fraction of the frame the face occupies. Below this, cropping clearly helps. */
export function faceCoverage(face: Face, imageWidth: number, imageHeight: number): number {
  const [x1, y1, x2, y2] = face.box
  const area = Math.max(0, x2 - x1) * Math.max(0, y2 - y1)
  const frame = imageWidth * imageHeight
  return frame > 0 ? area / frame : 0
}

export interface FaceCrop {
  bytes: Buffer
  plan: CropPlan
  /** Side length actually sent, after any upscale or downscale. */
  side: number
}

/**
 * Produce a face-framed JPEG for searching, or `undefined` when the original is
 * already the better query.
 *
 * Returns undefined when there is not exactly one face, or when that one face
 * already fills most of the frame — re-cropping a headshot just throws away
 * context the engines can use.
 */
export async function cropToFace(bytes: Buffer, faces: Face[]): Promise<FaceCrop | undefined> {
  if (faces.length !== 1) return undefined
  const face = faces[0]!

  // Face boxes come from the *auto-oriented* image (detection decodes through
  // `.rotate()`), so the crop geometry must use those dimensions too. On a photo
  // shot in portrait with EXIF orientation 6, raw and oriented width/height are
  // swapped, and planning against the raw pair crops the wrong region entirely.
  const meta = await sharp(bytes).metadata()
  const width = meta.autoOrient?.width ?? meta.width ?? 0
  const height = meta.autoOrient?.height ?? meta.height ?? 0
  if (!width || !height) return undefined

  // Already a close portrait: the crop would be near-identical, so skip the work.
  if (faceCoverage(face, width, height) > 0.35) return undefined

  const plan = planCrop(face, width, height)
  if (plan.width < 32) return undefined

  const side = Math.round(Math.min(Math.max(plan.width, MIN_SIDE), MAX_SIDE))

  const out = await sharp(bytes)
    .rotate()
    .extract(plan)
    .resize(side, side, { fit: "fill" })
    .jpeg({ quality: 92 })
    .toBuffer()

  return { bytes: out, plan, side }
}
