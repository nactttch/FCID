import { ARCFACE_TEMPLATE, solveLinear } from "./align.ts"

/**
 * Head pose from the five landmarks the detector already gives us.
 *
 * Where the head was pointing tells you where the camera was standing, which is
 * a scene fact rather than a face fact — useful when reasoning about how a photo
 * was taken. It also explains a weak match honestly: ArcFace degrades on extreme
 * yaw, so "0.31 cosine at 58° yaw" and "0.31 cosine head-on" mean very different
 * things, and only one of them is evidence of a different person.
 *
 * The method is weak-perspective pose recovery. A canonical 3-D face is fitted
 * to the observed 2-D points by least squares, giving two rows of a rotation
 * matrix directly; the third is their cross product. Orthonormalising the result
 * and reading off Euler angles finishes it.
 *
 * No extra model is loaded for this. InsightFace ships a 106-landmark network
 * that would fit more tightly, but a tighter fit needs a verified 3-D reference
 * for that topology, and inventing one would be precision theatre — five points
 * with a known correspondence beat a hundred with a guessed one.
 */

/**
 * Depth of each landmark behind the nose tip, in ArcFace template units.
 */
const DEPTH = { eyes: 22, nose: 0, mouth: 16 }

/**
 * Where the detector actually puts the nose, as a fraction of the eye-to-mouth
 * span. Measured, not assumed — and the measurement mattered.
 *
 * The obvious move is to take all five model points from `ARCFACE_TEMPLATE`,
 * which is the mean frontal face. That was the second attempt here and it read
 * +26° of pitch on a head-on portrait. The reason: SCRFD's nose keypoint and
 * ArcFace's template nose are *not the same anatomical point* — the template
 * puts it at 0.495, dead between the eye and mouth lines, while the detector
 * lands at a measured mean of 0.609 across real faces. Alignment never notices,
 * because a similarity transform cannot change a shape ratio and the difference
 * disappears into the fitting residual. Pose notices immediately, because pitch
 * is almost entirely determined by this one number.
 *
 * Sampled over eight unconstrained portraits: mean 0.609, median 0.585, range
 * 0.54 to 0.71. The median is used, since the high end of that range is faces
 * that genuinely are chin-up.
 */
const NOSE_RATIO = 0.585

/**
 * Spread of `NOSE_RATIO` between individuals, expressed as pitch.
 *
 * This is the honest limit of the method: with five points, an individual's nose
 * geometry and their actual head pitch are confounded, and no amount of
 * arithmetic separates them. Pitch below this is not reported as a direction.
 */
const PITCH_UNCERTAINTY = 18

/**
 * Canonical 3-D face, in the landmark order the detector emits:
 * left eye, right eye, nose tip, left mouth, right mouth.
 *
 * Axes follow the computer-vision convention: x right, y down, z into the scene,
 * so the nose tip — nearest the camera — sits at z = 0.
 */
export const FACE_MODEL: Array<[number, number, number]> = (() => {
  const eyeY = (ARCFACE_TEMPLATE[0]![1] + ARCFACE_TEMPLATE[1]![1]) / 2
  const mouthY = (ARCFACE_TEMPLATE[3]![1] + ARCFACE_TEMPLATE[4]![1]) / 2

  // Everything but the nose comes straight from the template; the nose is moved
  // to where the detector actually reports it.
  const points = ARCFACE_TEMPLATE.map(([x, y], i) =>
    i === 2 ? ([x, eyeY + NOSE_RATIO * (mouthY - eyeY)] as [number, number]) : ([x, y] as [number, number]),
  )

  const cx = points.reduce((s, p) => s + p[0], 0) / points.length
  const cy = points.reduce((s, p) => s + p[1], 0) / points.length
  const z = [DEPTH.eyes, DEPTH.eyes, DEPTH.nose, DEPTH.mouth, DEPTH.mouth]
  return points.map(([x, y], i) => [x - cx, y - cy, z[i]!] as [number, number, number])
})()

export interface HeadPose {
  /** Degrees. Positive turns the face to the image's right. */
  yaw: number
  /** Degrees. Positive tilts the chin up. */
  pitch: number
  /** Degrees. Positive rolls the head clockwise in the image. */
  roll: number
  /** Residual of the fit, in landmark units. High means the fit is unreliable. */
  residual: number
}

/**
 * Fit `axis · P + t = observed` over the model points.
 * Four unknowns, five equations, solved through normal equations.
 */
function fitAxis(observed: number[]): (points: Array<[number, number, number]>) => number[] {
  return (points) => {
    const ATA = Array.from({ length: 4 }, () => new Array(4).fill(0))
    const ATy = new Array(4).fill(0)

    points.forEach((p, i) => {
      const row = [p[0], p[1], p[2], 1]
      for (let a = 0; a < 4; a++) {
        ATy[a]! += row[a]! * observed[i]!
        for (let b = 0; b < 4; b++) ATA[a]![b]! += row[a]! * row[b]!
      }
    })

    return solveLinear(ATA, ATy)
  }
}

function norm(v: number[]): number {
  return Math.hypot(v[0]!, v[1]!, v[2]!)
}

function cross(a: number[], b: number[]): number[] {
  return [
    a[1]! * b[2]! - a[2]! * b[1]!,
    a[2]! * b[0]! - a[0]! * b[2]!,
    a[0]! * b[1]! - a[1]! * b[0]!,
  ]
}

const DEG = 180 / Math.PI

/**
 * Recover yaw, pitch and roll from five image landmarks.
 * Throws when the points are degenerate, matching `estimateSimilarity`.
 */
export function estimatePose(landmarks: Array<[number, number]>): HeadPose {
  if (landmarks.length < 5) throw new Error("Head pose needs five landmarks.")

  const fit = fitAxis
  const solveU = fit(landmarks.map((l) => l[0]))(FACE_MODEL)
  const solveV = fit(landmarks.map((l) => l[1]))(FACE_MODEL)

  const a = solveU.slice(0, 3)
  const b = solveV.slice(0, 3)
  const scale = (norm(a) + norm(b)) / 2
  if (!Number.isFinite(scale) || scale < 1e-9) throw new Error("Landmark geometry is degenerate.")

  // Gram-Schmidt: the two fitted rows are only approximately orthogonal, and a
  // non-orthogonal matrix yields Euler angles that are quietly wrong.
  const r1 = a.map((v) => v / norm(a))
  const dot = r1[0]! * b[0]! + r1[1]! * b[1]! + r1[2]! * b[2]!
  const b2 = b.map((v, i) => v - dot * r1[i]!)
  const r2 = b2.map((v) => v / (norm(b2) || 1))
  const r3 = cross(r1, r2)

  const R = [r1, r2, r3]

  // Standard ZYX extraction. `sy` guards the gimbal-locked case where the face
  // points straight along the camera axis and yaw and roll stop being separable.
  const sy = Math.hypot(R[0]![0]!, R[1]![0]!)
  const gimbalLocked = sy < 1e-6

  const roll = gimbalLocked ? 0 : Math.atan2(R[1]![0]!, R[0]![0]!) * DEG
  const yaw = Math.atan2(-R[2]![0]!, sy) * DEG
  const pitch = gimbalLocked
    ? Math.atan2(-R[1]![2]!, R[1]![1]!) * DEG
    : Math.atan2(R[2]![1]!, R[2]![2]!) * DEG

  // Reprojection residual: how well the recovered pose explains the landmarks.
  let residual = 0
  landmarks.forEach((l, i) => {
    const p = FACE_MODEL[i]!
    const u = solveU[0]! * p[0] + solveU[1]! * p[1] + solveU[2]! * p[2] + solveU[3]!
    const v = solveV[0]! * p[0] + solveV[1]! * p[1] + solveV[2]! * p[2] + solveV[3]!
    residual += Math.hypot(u - l[0], v - l[1])
  })

  return { yaw, pitch, roll, residual: residual / landmarks.length / scale }
}

/**
 * Plain-language pose.
 *
 * Yaw and roll get an 8-degree deadband, which is about their measurement noise.
 * Pitch gets `PITCH_UNCERTAINTY`, because below that it cannot be told apart
 * from the shape of the individual's face — reporting "4 degrees up" there would
 * be reporting their nose, not their head.
 */
export function describePose(p: HeadPose): string {
  const dir = (v: number, band: number, pos: string, neg: string, flat: string) =>
    Math.abs(v) < band ? flat : `${Math.abs(Math.round(v))}° ${v > 0 ? pos : neg}`

  const parts = [
    `yaw ${dir(p.yaw, 8, "right", "left", "head-on")}`,
    `pitch ${dir(p.pitch, PITCH_UNCERTAINTY, "up", "down", "level")}`,
    `roll ${dir(p.roll, 8, "clockwise", "anticlockwise", "upright")}`,
  ]

  const hard = Math.abs(p.yaw) > 45 || Math.abs(p.pitch) > 45
  return parts.join(", ") + (hard ? " — steep angle, expect weaker face matches" : "")
}
