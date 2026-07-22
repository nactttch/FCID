/**
 * JPEG structure and quantization-table fingerprinting.
 *
 * Every JPEG carries the quantization tables it was encoded with, in the file,
 * always — they are needed to decode it. That makes them the one fingerprint
 * nobody can strip: `exiftool -all=` removes the metadata and leaves this
 * untouched.
 *
 * Two things fall out of them:
 *
 *   1. **Who encoded it.** Most software scales the JPEG standard's Annex K
 *      tables by a quality factor, so matching against those recovers both "this
 *      is a libjpeg-family encoder" and the quality setting used. Cameras, Adobe
 *      and the big platforms ship their *own* tables instead, which do not match
 *      Annex K at any quality — that mismatch is itself the signal.
 *
 *   2. **Which copies share a pipeline.** Two images with byte-identical tables
 *      came out of the same encoder at the same setting. Across a set of copies
 *      found online, that groups them by the route they travelled.
 */

import { createHash } from "node:crypto"

/** JPEG Annex K luminance table, in natural (raster) order. */
const STD_LUMA = [
  16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55, 14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22, 29,
  51, 87, 80, 62, 18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92, 49, 64, 78, 87, 103, 121,
  120, 101, 72, 92, 95, 98, 112, 100, 103, 99,
]

/** JPEG Annex K chrominance table, in natural (raster) order. */
const STD_CHROMA = [
  17, 18, 24, 47, 99, 99, 99, 99, 18, 21, 26, 66, 99, 99, 99, 99, 24, 26, 56, 99, 99, 99, 99, 99, 47, 66, 99, 99,
  99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99,
  99, 99, 99, 99, 99, 99, 99, 99,
]

/** Zigzag position -> natural index. DQT values are stored zigzagged. */
const ZIGZAG = [
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14,
  21, 28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60,
  61, 54, 47, 55, 62, 63,
]

export interface QuantTable {
  id: number
  /** 64 coefficients in natural order. */
  values: number[]
}

export interface JpegProfile {
  /** Quantization tables, in the order the file declares them. */
  tables: QuantTable[]
  /**
   * Stable short hash of every table. Two files sharing this were encoded by the
   * same software at the same quality setting.
   */
  signature: string
  /** Best-fit libjpeg quality, 1-100, when the tables are Annex K scaled. */
  quality?: number
  /** How far the tables sit from the closest Annex K scaling. 0 is exact. */
  standardDeviation: number
  /** Chroma subsampling, e.g. "4:4:4", "4:2:0". */
  subsampling?: string
  progressive: boolean
  /** APP14 Adobe marker — written by Photoshop, Lightroom and friends. */
  adobe: boolean
  /** APP0 JFIF marker — the libjpeg-family default. */
  jfif: boolean
  width?: number
  height?: number
  /** Bytes after the end-of-image marker. Non-zero means something was appended. */
  trailingBytes: number
}

/** Rebuild a table from zigzag order into raster order. */
function dezigzag(zig: number[]): number[] {
  const out = new Array<number>(64).fill(0)
  for (let i = 0; i < 64; i++) out[ZIGZAG[i]!] = zig[i] ?? 0
  return out
}

/**
 * libjpeg's quality scaling, exactly as `jpeg_set_quality` implements it.
 * Reproducing it is what lets us run it backwards.
 */
function scaleStandard(standard: number[], quality: number): number[] {
  const q = Math.min(100, Math.max(1, quality))
  const factor = q < 50 ? 5000 / q : 200 - q * 2
  return standard.map((v) => Math.min(255, Math.max(1, Math.floor((v * factor + 50) / 100))))
}

/** Mean absolute difference between a table and a scaled standard one. */
function distance(table: number[], standard: number[], quality: number): number {
  const scaled = scaleStandard(standard, quality)
  let sum = 0
  for (let i = 0; i < 64; i++) sum += Math.abs(table[i]! - scaled[i]!)
  return sum / 64
}

/**
 * Find the libjpeg quality that best explains these tables.
 *
 * Returns the deviation as well as the quality, because the deviation is the
 * interesting half: near zero means a standard encoder and a known setting,
 * while a large value means the encoder brought its own tables and the "quality"
 * is meaningless.
 */
export function estimateQuality(tables: QuantTable[]): { quality: number; deviation: number } {
  let best = { quality: 0, deviation: Number.POSITIVE_INFINITY }

  for (let q = 1; q <= 100; q++) {
    let total = 0
    let counted = 0
    for (const t of tables) {
      // Table 0 is luminance by convention; anything after it is chrominance.
      total += distance(t.values, t.id === 0 ? STD_LUMA : STD_CHROMA, q)
      counted++
    }
    const deviation = counted ? total / counted : Number.POSITIVE_INFINITY
    if (deviation < best.deviation) best = { quality: q, deviation }
  }

  return best
}

/** A JPEG marker that carries no length field and no payload. */
function isStandalone(marker: number): boolean {
  return marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01
}

export function isJpeg(buf: Buffer): boolean {
  return buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8
}

/**
 * Walk a JPEG's segments and pull out everything structural.
 * Returns undefined for anything that is not a JPEG.
 */
export function readJpeg(buf: Buffer): JpegProfile | undefined {
  if (!isJpeg(buf)) return undefined

  const tables: QuantTable[] = []
  let subsampling: string | undefined
  let progressive = false
  let adobe = false
  let jfif = false
  let width: number | undefined
  let height: number | undefined
  let trailingBytes = 0

  let i = 2
  while (i < buf.length - 1) {
    if (buf[i] !== 0xff) {
      i++
      continue
    }
    // Runs of 0xFF are legal padding before a marker.
    let marker = buf[i + 1]!
    while (marker === 0xff && i + 2 < buf.length) {
      i++
      marker = buf[i + 1]!
    }
    if (marker === 0x00) {
      i += 2
      continue
    }

    if (isStandalone(marker)) {
      i += 2
      continue
    }

    const length = (buf[i + 2]! << 8) | buf[i + 3]!
    const start = i + 4
    const end = i + 2 + length
    if (length < 2 || end > buf.length) break

    if (marker === 0xdb) {
      // DQT. One segment may hold several tables back to back.
      let p = start
      while (p < end) {
        const spec = buf[p]!
        const precision = spec >> 4
        const id = spec & 0x0f
        p++
        const zig: number[] = []
        for (let k = 0; k < 64; k++) {
          if (precision === 1) {
            zig.push((buf[p]! << 8) | buf[p + 1]!)
            p += 2
          } else {
            zig.push(buf[p]!)
            p++
          }
        }
        tables.push({ id, values: dezigzag(zig) })
      }
    } else if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      // SOF. 0xC2 is progressive; the rest here are baseline or arithmetic.
      progressive = marker === 0xc2 || marker === 0xc6 || marker === 0xca || marker === 0xce
      height = (buf[start + 1]! << 8) | buf[start + 2]!
      width = (buf[start + 3]! << 8) | buf[start + 4]!
      const components = buf[start + 5]!
      const factors: Array<[number, number]> = []
      for (let c = 0; c < components; c++) {
        const s = buf[start + 6 + c * 3 + 1]!
        factors.push([s >> 4, s & 0x0f])
      }
      subsampling = describeSubsampling(factors)
    } else if (marker === 0xee) {
      adobe = buf.slice(start, start + 5).toString("latin1") === "Adobe"
    } else if (marker === 0xe0) {
      jfif = buf.slice(start, start + 4).toString("latin1") === "JFIF"
    } else if (marker === 0xda) {
      // Start of scan: entropy-coded data follows and is not segment-structured.
      // Everything after the closing EOI is appended, so find it from the end.
      const eoi = lastEoi(buf)
      trailingBytes = eoi === -1 ? 0 : buf.length - (eoi + 2)
      break
    }

    i = end
  }

  if (!tables.length) return undefined

  const { quality, deviation } = estimateQuality(tables)
  const signature = createHash("sha256")
    .update(tables.map((t) => `${t.id}:${t.values.join(",")}`).join("|"))
    .digest("hex")
    .slice(0, 12)

  return {
    tables,
    signature,
    // A wildly non-standard table set has no meaningful "quality" to report.
    quality: deviation <= 12 ? quality : undefined,
    standardDeviation: deviation,
    subsampling,
    progressive,
    adobe,
    jfif,
    width,
    height,
    trailingBytes,
  }
}

function lastEoi(buf: Buffer): number {
  for (let i = buf.length - 2; i >= 0; i--) {
    if (buf[i] === 0xff && buf[i + 1] === 0xd9) return i
  }
  return -1
}

function describeSubsampling(factors: Array<[number, number]>): string | undefined {
  if (factors.length === 1) return "greyscale"
  const [h, v] = factors[0] ?? [1, 1]
  if (h === 1 && v === 1) return "4:4:4"
  if (h === 2 && v === 1) return "4:2:2"
  if (h === 2 && v === 2) return "4:2:0"
  if (h === 1 && v === 2) return "4:4:0"
  return `${h}x${v}`
}

/**
 * A sentence about who encoded this, from the structure alone.
 *
 * Deliberately hedged where the evidence is circumstantial. The Adobe marker is
 * definitive; "custom tables" narrows the field to cameras and platform
 * re-encoders without naming one, because naming one would be a guess.
 */
export function describeEncoder(p: JpegProfile): string {
  if (p.adobe) {
    return p.quality
      ? `Adobe (APP14 marker), quality ≈ ${p.quality}`
      : "Adobe (APP14 marker), with its own quantization tables"
  }
  if (p.standardDeviation <= 1) {
    return `standard JPEG tables at quality ${p.quality} — libjpeg-family encoder${
      p.progressive ? ", progressive" : ""
    }`
  }
  if (p.standardDeviation <= 12) {
    return `near-standard tables, quality ≈ ${p.quality} (deviation ${p.standardDeviation.toFixed(1)})`
  }
  return `custom quantization tables — a camera or a platform re-encoder, not stock libjpeg`
}
