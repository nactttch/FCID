import exifr from "exifr"
import sharp from "sharp"
import { hamming, pHash } from "./hashes.ts"
import { readJpeg } from "./jpeg.ts"

/**
 * The stale-thumbnail check.
 *
 * Cameras embed a small JPEG preview inside EXIF. A great many editors — and
 * essentially every "quick crop" tool — rewrite the pixels and leave that
 * preview alone. When they disagree, the thumbnail is a snapshot of the image
 * *as the camera saw it*, before whatever happened next.
 *
 * The comparison has to be careful about what it claims. Two different
 * measurements are taken and reported separately:
 *
 *   - **Aspect ratio.** A crop changes the shape of the frame. This is
 *     geometric and hard to argue with.
 *   - **Perceptual hash distance.** Catches content changes that preserved the
 *     shape — an object painted out, a face swapped, a heavy re-tone.
 *
 * A thumbnail is only ~160x120, so its hash is noisy against a full-size image.
 * The threshold below is set where re-encoding alone stops explaining the
 * distance, not at the first sign of difference.
 */

/** Below this, the difference is compression noise between sizes, not an edit. */
const NOISE_FLOOR = 14
/** Aspect ratios differing by more than this are a different frame shape. */
const ASPECT_TOLERANCE = 0.04

export interface EmbeddedPreview {
  bytes: Buffer
  width?: number
  height?: number
  /** Quantization signature of the thumbnail itself. */
  signature?: string
}

export interface PreviewComparison {
  preview: EmbeddedPreview
  /** Perceptual hash distance between preview and main image, 0-64. */
  distance: number
  previewAspect?: number
  mainAspect?: number
  /** The frame shape changed — the strongest single indicator of a crop. */
  cropped: boolean
  /** Content differs beyond what re-encoding explains. */
  altered: boolean
  /**
   * The preview and the main image have different quantization signatures.
   *
   * Kept because it is useful downstream, but deliberately *not* reported as a
   * finding on its own: cameras routinely write the preview at a different
   * quality from the full image, so a mismatch here is the normal case, not
   * evidence of anything. Measured on an untouched camera original, this is
   * true — which is exactly why it must not speak.
   */
  encoderMismatch: boolean
  /** Plain-language finding, or undefined when preview and image agree. */
  finding?: string
}

/** Pull the EXIF preview out, if there is one. */
export async function readPreview(buf: Buffer): Promise<EmbeddedPreview | undefined> {
  let raw: Uint8Array | undefined
  try {
    raw = (await exifr.thumbnail(buf)) as Uint8Array | undefined
  } catch {
    return undefined
  }
  if (!raw || raw.length < 128) return undefined

  const bytes = Buffer.from(raw)
  let width: number | undefined
  let height: number | undefined
  try {
    const meta = await sharp(bytes).metadata()
    width = meta.width
    height = meta.height
  } catch {
    return undefined
  }

  return { bytes, width, height, signature: readJpeg(bytes)?.signature }
}

/**
 * Compare the embedded preview against the image it is supposed to preview.
 * Returns undefined when there is no preview to compare.
 */
export async function comparePreview(buf: Buffer): Promise<PreviewComparison | undefined> {
  const preview = await readPreview(buf)
  if (!preview) return undefined

  let mainWidth: number | undefined
  let mainHeight: number | undefined
  try {
    const meta = await sharp(buf).metadata()
    mainWidth = meta.autoOrient?.width ?? meta.width
    mainHeight = meta.autoOrient?.height ?? meta.height
  } catch {
    return undefined
  }

  let distance = 0
  try {
    const [a, b] = await Promise.all([pHash(buf), pHash(preview.bytes)])
    distance = hamming(a, b)
  } catch {
    return undefined
  }

  const previewAspect = preview.width && preview.height ? preview.width / preview.height : undefined
  const mainAspect = mainWidth && mainHeight ? mainWidth / mainHeight : undefined

  const cropped =
    previewAspect !== undefined &&
    mainAspect !== undefined &&
    Math.abs(previewAspect - mainAspect) / Math.max(previewAspect, mainAspect) > ASPECT_TOLERANCE

  const altered = distance > NOISE_FLOOR

  const mainSignature = readJpeg(buf)?.signature
  const encoderMismatch = Boolean(
    preview.signature && mainSignature && preview.signature !== mainSignature,
  )

  return {
    preview,
    distance,
    previewAspect,
    mainAspect,
    cropped,
    altered,
    encoderMismatch,
    finding: describe({ cropped, altered, distance, previewAspect, mainAspect }),
  }
}

function describe(f: {
  cropped: boolean
  altered: boolean
  distance: number
  previewAspect?: number
  mainAspect?: number
}): string | undefined {
  const ratio = (v?: number) => (v ? v.toFixed(2) : "?")

  if (f.cropped && f.altered) {
    return `preview shows a different frame (${ratio(f.previewAspect)} vs ${ratio(
      f.mainAspect,
    )}) and different content — the image was cropped and edited after capture`
  }
  if (f.cropped) {
    return `preview aspect ${ratio(f.previewAspect)} vs image ${ratio(
      f.mainAspect,
    )} — cropped after capture; the preview still shows the original framing`
  }
  if (f.altered) {
    return `preview and image differ by ${f.distance} bits — content changed after capture, preview never regenerated`
  }
  return undefined
}
