import { createHash } from "node:crypto"
import sharp from "sharp"

/**
 * Perceptual hashing. These are what let FCID say "this is the same photo,
 * re-encoded" as opposed to "this is a different photo of the same person" —
 * a distinction the UI reports separately rather than blurring together.
 */

/** Pack an array of 64 booleans into a 16-char hex string. */
function packBits(bits: boolean[]): string {
  let hex = ""
  for (let i = 0; i < 64; i += 4) {
    let nib = 0
    for (let j = 0; j < 4; j++) if (bits[i + j]) nib |= 1 << (3 - j)
    hex += nib.toString(16)
  }
  return hex
}

/** Grayscale pixel matrix at the requested size, ignoring aspect ratio. */
async function gray(buf: Buffer, size: number): Promise<number[]> {
  const { data } = await sharp(buf)
    .greyscale()
    .resize(size, size, { fit: "fill" })
    .raw()
    .toBuffer({ resolveWithObject: true })
  return Array.from(data)
}

/** Average hash: each pixel brighter than the mean becomes a 1. */
export async function aHash(buf: Buffer): Promise<string> {
  const px = await gray(buf, 8)
  const mean = px.reduce((a, b) => a + b, 0) / px.length
  return packBits(px.map((v) => v > mean))
}

/** Difference hash: compares each pixel to its right-hand neighbour. */
export async function dHash(buf: Buffer): Promise<string> {
  const px = await gray(buf, 9) // 9 wide so we get 8 comparisons per row
  const bits: boolean[] = []
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      bits.push(px[y * 9 + x]! > px[y * 9 + x + 1]!)
    }
  }
  return packBits(bits)
}

/** 1-D DCT-II coefficient table, cached per size. */
const dctCache = new Map<number, number[][]>()
function dctMatrix(n: number): number[][] {
  const hit = dctCache.get(n)
  if (hit) return hit
  const m: number[][] = []
  for (let u = 0; u < n; u++) {
    const row: number[] = []
    const cu = u === 0 ? Math.SQRT1_2 : 1
    for (let x = 0; x < n; x++) {
      row.push(cu * Math.cos(((2 * x + 1) * u * Math.PI) / (2 * n)))
    }
    m.push(row)
  }
  dctCache.set(n, m)
  return m
}

/**
 * pHash: 32x32 grayscale → 2-D DCT → keep the low-frequency 8x8 corner →
 * threshold against its median. Robust to resizing, re-encoding and mild
 * colour shifts, which is exactly what reposting does to an image.
 */
export async function pHash(buf: Buffer): Promise<string> {
  const N = 32
  const px = await gray(buf, N)
  const m = dctMatrix(N)

  // Rows first, then columns — separable DCT is O(N^3) instead of O(N^4).
  const rows: number[][] = []
  for (let y = 0; y < N; y++) {
    const out: number[] = []
    for (let u = 0; u < 8; u++) {
      let s = 0
      for (let x = 0; x < N; x++) s += px[y * N + x]! * m[u]![x]!
      out.push(s)
    }
    rows.push(out)
  }

  const coeffs: number[] = []
  for (let v = 0; v < 8; v++) {
    for (let u = 0; u < 8; u++) {
      let s = 0
      for (let y = 0; y < N; y++) s += rows[y]![u]! * m[v]![y]!
      coeffs.push(s)
    }
  }

  // Drop the DC term before taking the median; it dwarfs everything else.
  const ac = coeffs.slice(1)
  const sorted = [...ac].sort((a, b) => a - b)
  const median = sorted[Math.floor(sorted.length / 2)]!
  return packBits(coeffs.map((c, i) => (i === 0 ? false : c > median)))
}

/** Hamming distance between two hex hashes. Returns 64 (max) on length mismatch. */
export function hamming(a: string, b: string): number {
  if (a.length !== b.length) return 64
  let d = 0
  for (let i = 0; i < a.length; i++) {
    let x = parseInt(a[i]!, 16) ^ parseInt(b[i]!, 16)
    while (x) {
      d += x & 1
      x >>= 1
    }
  }
  return d
}

export function md5(buf: Buffer): string {
  return createHash("md5").update(buf).digest("hex")
}

export function sha256(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex")
}

export async function allHashes(buf: Buffer) {
  const [a, d, p] = await Promise.all([aHash(buf), dHash(buf), pHash(buf)])
  return { md5: md5(buf), sha256: sha256(buf), aHash: a, dHash: d, pHash: p }
}
