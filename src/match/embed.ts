import * as ort from "onnxruntime-node"
import { RECOGNISER } from "./models.ts"
import { ARCFACE_TEMPLATE, estimateSimilarity, warpFace, type RawImage } from "./align.ts"
import { decodeRGB, detectFaces, faceArea, type Face } from "./detect.ts"

/**
 * ArcFace (w600k_r50) identity embeddings.
 *
 * The output is a 512-d vector where the angle between two vectors encodes
 * identity: the same person lands close together regardless of pose, lighting
 * or expression. Cosine similarity between two such vectors is the number FCID
 * reports as a match percentage.
 */

const CROP = 112
let session: ort.InferenceSession | null = null

async function getSession(): Promise<ort.InferenceSession> {
  if (!session) {
    session = await ort.InferenceSession.create(RECOGNISER, {
      graphOptimizationLevel: "all",
      executionProviders: ["cpu"],
    })
  }
  return session
}

/** Embed one already-aligned 112x112 RGB crop. */
async function embedCrop(rgb: Uint8Array): Promise<Float32Array> {
  const sess = await getSession()
  const plane = CROP * CROP
  const input = new Float32Array(3 * plane)

  // ArcFace normalisation: (x - 127.5) / 127.5, laid out NCHW.
  for (let i = 0; i < plane; i++) {
    input[i] = (rgb[i * 3]! - 127.5) / 127.5
    input[plane + i] = (rgb[i * 3 + 1]! - 127.5) / 127.5
    input[2 * plane + i] = (rgb[i * 3 + 2]! - 127.5) / 127.5
  }

  const feeds: Record<string, ort.Tensor> = {
    [sess.inputNames[0]!]: new ort.Tensor("float32", input, [1, 3, CROP, CROP]),
  }
  const out = await sess.run(feeds)
  const raw = out[sess.outputNames[0]!]!.data as Float32Array

  return l2normalise(raw)
}

/** Normalise to unit length so cosine similarity is just a dot product. */
export function l2normalise(v: Float32Array): Float32Array {
  let sum = 0
  for (const x of v) sum += x * x
  const norm = Math.sqrt(sum) || 1
  const out = new Float32Array(v.length)
  for (let i = 0; i < v.length; i++) out[i] = v[i]! / norm
  return out
}

export function cosine(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) return 0
  let dot = 0
  for (let i = 0; i < a.length; i++) dot += a[i]! * b[i]!
  return dot
}

export interface FaceEmbedding {
  face: Face
  vector: Float32Array
}

/** Align and embed a single detected face from an already-decoded image. */
export async function embedFace(img: RawImage, face: Face): Promise<FaceEmbedding> {
  const transform = estimateSimilarity(face.landmarks, ARCFACE_TEMPLATE)
  const crop = warpFace(img, transform, CROP)
  return { face, vector: await embedCrop(crop) }
}

/**
 * Detect and embed every face in an image, largest first.
 * `limit` caps the work done on crowd scenes.
 */
export async function embedAll(buf: Buffer, limit = 5): Promise<FaceEmbedding[]> {
  const img = await decodeRGB(buf)
  const faces = await detectFaces(img)
  if (!faces.length) return []

  const ordered = faces.sort((a, b) => faceArea(b) - faceArea(a)).slice(0, limit)
  const out: FaceEmbedding[] = []
  for (const f of ordered) {
    try {
      out.push(await embedFace(img, f))
    } catch {
      // A face too close to the edge can produce a degenerate transform; skip it.
    }
  }
  return out
}

/**
 * Best cosine similarity between a reference face and any face in `candidate`.
 * Returns undefined when the candidate contains no detectable face at all,
 * which the UI reports differently from "a face that does not match".
 */
export async function bestMatch(reference: Float32Array, candidate: Buffer): Promise<number | undefined> {
  const faces = await embedAll(candidate, 5)
  if (!faces.length) return undefined
  return Math.max(...faces.map((f) => cosine(reference, f.vector)))
}
