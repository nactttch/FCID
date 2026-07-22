import sharp from "sharp"
import * as ort from "onnxruntime-node"
import { DETECTOR } from "./models.ts"
import type { RawImage } from "./align.ts"

/**
 * SCRFD-10G face detection (the `det_10g.onnx` half of buffalo_l).
 *
 * The network is fully convolutional over three FPN levels with strides 8, 16
 * and 32 and two anchors per location. For each level it emits a score map, a
 * box-distance map and a 5-landmark-offset map, all expressed as distances from
 * the anchor centre in stride units.
 */

export interface Face {
  /** [x1, y1, x2, y2] in original-image pixel coordinates. */
  box: [number, number, number, number]
  /** Five landmarks: both eyes, nose, both mouth corners. */
  landmarks: Array<[number, number]>
  score: number
}

const INPUT_SIZE = 640
const STRIDES = [8, 16, 32]
const NUM_ANCHORS = 2
const SCORE_THRESHOLD = 0.5
const NMS_THRESHOLD = 0.4

let session: ort.InferenceSession | null = null

async function getSession(): Promise<ort.InferenceSession> {
  if (!session) {
    session = await ort.InferenceSession.create(DETECTOR, {
      graphOptimizationLevel: "all",
      executionProviders: ["cpu"],
    })
  }
  return session
}

/** Decode an image to raw RGB once; both detection and alignment reuse it. */
export async function decodeRGB(buf: Buffer): Promise<RawImage> {
  const { data, info } = await sharp(buf).rotate().removeAlpha().raw().toBuffer({ resolveWithObject: true })
  return { data, width: info.width, height: info.height, channels: info.channels }
}

/** Letterbox into a square canvas so the aspect ratio is preserved. */
function letterbox(img: RawImage): { input: Float32Array; scale: number } {
  const scale = Math.min(INPUT_SIZE / img.width, INPUT_SIZE / img.height)
  const newW = Math.round(img.width * scale)
  const newH = Math.round(img.height * scale)

  // NCHW, mean 127.5 and scale 1/128, matching InsightFace's preprocessing.
  const input = new Float32Array(3 * INPUT_SIZE * INPUT_SIZE)
  const plane = INPUT_SIZE * INPUT_SIZE

  for (let y = 0; y < newH; y++) {
    const sy = Math.min(img.height - 1, Math.floor(y / scale))
    for (let x = 0; x < newW; x++) {
      const sx = Math.min(img.width - 1, Math.floor(x / scale))
      const si = (sy * img.width + sx) * img.channels
      const di = y * INPUT_SIZE + x
      input[di] = ((img.data[si] ?? 0) - 127.5) / 128
      input[plane + di] = ((img.data[si + 1] ?? 0) - 127.5) / 128
      input[2 * plane + di] = ((img.data[si + 2] ?? 0) - 127.5) / 128
    }
  }
  return { input, scale }
}

function iou(a: Face["box"], b: Face["box"]): number {
  const x1 = Math.max(a[0], b[0])
  const y1 = Math.max(a[1], b[1])
  const x2 = Math.min(a[2], b[2])
  const y2 = Math.min(a[3], b[3])
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1)
  if (inter <= 0) return 0
  const areaA = (a[2] - a[0]) * (a[3] - a[1])
  const areaB = (b[2] - b[0]) * (b[3] - b[1])
  return inter / (areaA + areaB - inter)
}

function nms(faces: Face[]): Face[] {
  const sorted = [...faces].sort((p, q) => q.score - p.score)
  const keep: Face[] = []
  for (const f of sorted) {
    if (keep.every((k) => iou(k.box, f.box) < NMS_THRESHOLD)) keep.push(f)
  }
  return keep
}

export async function detectFaces(img: RawImage): Promise<Face[]> {
  const sess = await getSession()
  const { input, scale } = letterbox(img)

  const feeds: Record<string, ort.Tensor> = {
    [sess.inputNames[0]!]: new ort.Tensor("float32", input, [1, 3, INPUT_SIZE, INPUT_SIZE]),
  }
  const out = await sess.run(feeds)
  const names = sess.outputNames

  // Outputs are grouped by kind then by stride: 3 score maps, 3 box maps, 3 kps maps.
  const scoreMaps = names.slice(0, 3).map((n) => out[n]!.data as Float32Array)
  const boxMaps = names.slice(3, 6).map((n) => out[n]!.data as Float32Array)
  const kpsMaps = names.slice(6, 9).map((n) => out[n]!.data as Float32Array)

  const found: Face[] = []

  STRIDES.forEach((stride, level) => {
    const scores = scoreMaps[level]
    const boxes = boxMaps[level]
    const kps = kpsMaps[level]
    if (!scores || !boxes || !kps) return

    const gridW = Math.ceil(INPUT_SIZE / stride)
    const gridH = Math.ceil(INPUT_SIZE / stride)

    for (let y = 0; y < gridH; y++) {
      for (let x = 0; x < gridW; x++) {
        for (let anchor = 0; anchor < NUM_ANCHORS; anchor++) {
          const idx = (y * gridW + x) * NUM_ANCHORS + anchor
          const score = scores[idx]
          if (score === undefined || score < SCORE_THRESHOLD) continue

          const cx = x * stride
          const cy = y * stride

          // Box distances are left, top, right, bottom from the anchor centre.
          const l = boxes[idx * 4]! * stride
          const t = boxes[idx * 4 + 1]! * stride
          const r = boxes[idx * 4 + 2]! * stride
          const b = boxes[idx * 4 + 3]! * stride

          const landmarks: Array<[number, number]> = []
          for (let k = 0; k < 5; k++) {
            landmarks.push([
              (cx + kps[idx * 10 + k * 2]! * stride) / scale,
              (cy + kps[idx * 10 + k * 2 + 1]! * stride) / scale,
            ])
          }

          found.push({
            box: [(cx - l) / scale, (cy - t) / scale, (cx + r) / scale, (cy + b) / scale],
            landmarks,
            score,
          })
        }
      }
    }
  })

  return nms(found)
}

/** Area of a detected face, used to pick the subject in a group shot. */
export function faceArea(f: Face): number {
  return Math.max(0, f.box[2] - f.box[0]) * Math.max(0, f.box[3] - f.box[1])
}
