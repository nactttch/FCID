/**
 * Face alignment. ArcFace expects a 112x112 crop in which the five facial
 * landmarks sit at fixed canonical positions — feeding it a raw bounding-box
 * crop badly degrades the embedding, so this step is not optional.
 */

/** ArcFace's canonical 5-point template for a 112x112 crop. */
export const ARCFACE_TEMPLATE: Array<[number, number]> = [
  [38.2946, 51.6963], // left eye
  [73.5318, 51.5014], // right eye
  [56.0252, 71.7366], // nose tip
  [41.5493, 92.3655], // left mouth corner
  [70.7299, 92.2041], // right mouth corner
]

/** Similarity transform `[a, b, tx, ty]`: (x,y) -> (ax - by + tx, bx + ay + ty). */
export type Similarity = [number, number, number, number]

/** Solve `A p = y` for a small dense system by Gaussian elimination with partial pivoting. */
export function solveLinear(A: number[][], y: number[]): number[] {
  const n = y.length
  const m = A.map((row, i) => [...row, y[i]!])

  for (let col = 0; col < n; col++) {
    let piv = col
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(m[r]![col]!) > Math.abs(m[piv]![col]!)) piv = r
    }
    if (Math.abs(m[piv]![col]!) < 1e-12) throw new Error("Landmark geometry is degenerate.")
    ;[m[col], m[piv]] = [m[piv]!, m[col]!]

    const d = m[col]![col]!
    for (let c = col; c <= n; c++) m[col]![c]! /= d
    for (let r = 0; r < n; r++) {
      if (r === col) continue
      const f = m[r]![col]!
      if (!f) continue
      for (let c = col; c <= n; c++) m[r]![c]! -= f * m[col]![c]!
    }
  }
  return m.map((row) => row[n]!)
}

/**
 * Least-squares similarity transform mapping `src` onto `dst`.
 *
 * A similarity transform has four unknowns (rotation, uniform scale, and two
 * translations) and is linear in them, so this reduces to normal equations
 * rather than needing an SVD.
 */
export function estimateSimilarity(src: Array<[number, number]>, dst: Array<[number, number]>): Similarity {
  if (src.length !== dst.length || src.length < 2) throw new Error("Need matching landmark sets.")

  // Accumulate A^T A (4x4) and A^T y (4) directly; each point contributes two rows.
  const ATA = Array.from({ length: 4 }, () => new Array(4).fill(0))
  const ATy = new Array(4).fill(0)

  const addRow = (row: number[], target: number) => {
    for (let i = 0; i < 4; i++) {
      ATy[i]! += row[i]! * target
      for (let j = 0; j < 4; j++) ATA[i]![j]! += row[i]! * row[j]!
    }
  }

  for (let i = 0; i < src.length; i++) {
    const [x, y] = src[i]!
    const [u, v] = dst[i]!
    addRow([x, -y, 1, 0], u)
    addRow([y, x, 0, 1], v)
  }

  const [a, b, tx, ty] = solveLinear(ATA, ATy)
  return [a!, b!, tx!, ty!]
}

export interface RawImage {
  data: Uint8Array | Buffer
  width: number
  height: number
  channels: number
}

/**
 * Warp `img` into a `size` x `size` aligned crop using the inverse of `t`,
 * sampling bilinearly. Inverse mapping avoids the holes that forward mapping
 * would leave in the output.
 */
export function warpFace(img: RawImage, t: Similarity, size = 112): Uint8Array {
  const [a, b, tx, ty] = t
  const det = a * a + b * b
  if (Math.abs(det) < 1e-12) throw new Error("Degenerate alignment transform.")

  const out = new Uint8Array(size * size * 3)
  const { data, width, height, channels } = img

  for (let v = 0; v < size; v++) {
    for (let u = 0; u < size; u++) {
      const du = u - tx
      const dv = v - ty
      const x = (a * du + b * dv) / det
      const y = (-b * du + a * dv) / det

      const o = (v * size + u) * 3

      if (x < 0 || y < 0 || x > width - 1 || y > height - 1) {
        out[o] = 0
        out[o + 1] = 0
        out[o + 2] = 0
        continue
      }

      const x0 = Math.floor(x)
      const y0 = Math.floor(y)
      const x1 = Math.min(x0 + 1, width - 1)
      const y1 = Math.min(y0 + 1, height - 1)
      const fx = x - x0
      const fy = y - y0

      for (let c = 0; c < 3; c++) {
        const p00 = data[(y0 * width + x0) * channels + c]!
        const p10 = data[(y0 * width + x1) * channels + c]!
        const p01 = data[(y1 * width + x0) * channels + c]!
        const p11 = data[(y1 * width + x1) * channels + c]!
        const top = p00 + (p10 - p00) * fx
        const bot = p01 + (p11 - p01) * fx
        out[o + c] = Math.round(top + (bot - top) * fy)
      }
    }
  }

  return out
}
