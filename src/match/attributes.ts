import * as ort from "onnxruntime-node"
import { ATTRIBUTES } from "./models.ts"
import { warpFace, type RawImage } from "./align.ts"
import type { Face } from "./detect.ts"

/**
 * Apparent age and gender, from InsightFace's `genderage` model.
 *
 * This model ships inside the same `buffalo_l` archive FCID already downloads
 * for detection and recognition — it was being extracted and discarded. It is
 * 1.3 MB against the recogniser's 174 MB, so the whole feature costs nothing
 * but the code.
 *
 * What it reports is *apparent* age: what the face looks like, not what the
 * person is. Measured here on one subject, the same face read 51 at full
 * resolution and 44 when downscaled, so the estimate is reported with a band
 * around it rather than as a number that implies precision it does not have.
 */

const SIZE = 96
/**
 * The model's own framing: a square of 1.5x the detection box, centred on it.
 * This is not the ArcFace template — feeding it an ArcFace crop reads as a
 * different, tighter face and shifts the age.
 */
const BOX_SCALE = 1.5
/** Spread observed between resolutions of the same face. */
export const AGE_UNCERTAINTY = 8

let session: ort.InferenceSession | null = null

async function getSession(): Promise<ort.InferenceSession> {
  if (!session) {
    session = await ort.InferenceSession.create(ATTRIBUTES, {
      graphOptimizationLevel: "all",
      executionProviders: ["cpu"],
    })
  }
  return session
}

export interface FaceAttributes {
  /** Apparent age in years, plus or minus `AGE_UNCERTAINTY`. */
  age: number
  gender: "female" | "male"
  /** Softmax confidence in the gender call, 0-1. */
  genderConfidence: number
}

/** Estimate apparent age and gender for one detected face. */
export async function readAttributes(img: RawImage, face: Face): Promise<FaceAttributes> {
  const sess = await getSession()

  const [x1, y1, x2, y2] = face.box
  const cx = (x1 + x2) / 2
  const cy = (y1 + y2) / 2
  const scale = SIZE / (Math.max(x2 - x1, y2 - y1) * BOX_SCALE)
  const crop = warpFace(img, [scale, 0, SIZE / 2 - cx * scale, SIZE / 2 - cy * scale], SIZE)

  // This network takes raw 0-255 values; it has no mean/scale normalisation.
  const plane = SIZE * SIZE
  const input = new Float32Array(3 * plane)
  for (let i = 0; i < plane; i++) {
    input[i] = crop[i * 3]!
    input[plane + i] = crop[i * 3 + 1]!
    input[2 * plane + i] = crop[i * 3 + 2]!
  }

  const out = await sess.run({
    [sess.inputNames[0]!]: new ort.Tensor("float32", input, [1, 3, SIZE, SIZE]),
  })
  const pred = out[sess.outputNames[0]!]!.data as Float32Array

  // Output is [femaleLogit, maleLogit, age/100].
  const female = pred[0] ?? 0
  const male = pred[1] ?? 0
  const top = Math.max(female, male)
  const expF = Math.exp(female - top)
  const expM = Math.exp(male - top)
  const pMale = expM / (expF + expM)

  return {
    age: Math.round((pred[2] ?? 0) * 100),
    gender: pMale >= 0.5 ? "male" : "female",
    genderConfidence: Math.max(pMale, 1 - pMale),
  }
}

/** Report line for the forensic report. */
export function describeAttributes(a: FaceAttributes): string {
  const low = Math.max(0, a.age - AGE_UNCERTAINTY)
  const high = a.age + AGE_UNCERTAINTY
  return `apparent age ${low}–${high}, ${a.gender} (${Math.round(a.genderConfidence * 100)}% confident)`
}
