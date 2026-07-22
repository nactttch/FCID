import { mkdir, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { homedir } from "node:os"
import { unzipSync } from "fflate"

/**
 * InsightFace `buffalo_l` acquisition.
 *
 * Downloaded once from the official InsightFace GitHub release — free, open
 * source, no key, no account — and cached under ~/.cache/fcid/models. The pack
 * is ~170 MB, so the download is lazy: it only happens the first time the user
 * actually asks for face matching.
 */

const RELEASE_URL = "https://github.com/deepinsight/insightface/releases/download/v0.7/buffalo_l.zip"

export const MODEL_DIR = join(homedir(), ".cache", "fcid", "models", "buffalo_l")

/** SCRFD-10G face detector. */
export const DETECTOR = join(MODEL_DIR, "det_10g.onnx")
/** ArcFace R50 trained on WebFace600K — produces the 512-d identity embedding. */
export const RECOGNISER = join(MODEL_DIR, "w600k_r50.onnx")
/**
 * Apparent age and gender. 1.3 MB, and already inside the archive we download
 * for the other two — extracting it costs nothing but a line.
 */
export const ATTRIBUTES = join(MODEL_DIR, "genderage.onnx")

async function exists(p: string): Promise<boolean> {
  try {
    const s = await stat(p)
    return s.size > 0
  } catch {
    return false
  }
}

export async function modelsReady(): Promise<boolean> {
  return (await exists(DETECTOR)) && (await exists(RECOGNISER))
}

/**
 * Whether the attribute model is present.
 *
 * Checked separately from `modelsReady` so that an install predating this
 * feature keeps working: search and matching carry on, and only the age and
 * gender lines are missing until the pack is re-fetched.
 */
export async function attributesReady(): Promise<boolean> {
  return exists(ATTRIBUTES)
}

export interface DownloadProgress {
  received: number
  total: number
  phase: "download" | "extract" | "done"
}

/**
 * Ensure the models are on disk, downloading and extracting if needed.
 * `onProgress` drives the UI's progress bar; the download is the slow part.
 */
export async function ensureModels(onProgress?: (p: DownloadProgress) => void): Promise<void> {
  if (await modelsReady()) return

  await mkdir(MODEL_DIR, { recursive: true })

  const res = await fetch(RELEASE_URL, { redirect: "follow" })
  if (!res.ok || !res.body) throw new Error(`Could not download face models (HTTP ${res.status}).`)

  const total = Number(res.headers.get("content-length") ?? 0)
  const chunks: Uint8Array[] = []
  let received = 0

  const reader = res.body.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    received += value.length
    onProgress?.({ received, total, phase: "download" })
  }

  const zip = new Uint8Array(received)
  let off = 0
  for (const c of chunks) {
    zip.set(c, off)
    off += c.length
  }

  onProgress?.({ received, total, phase: "extract" })

  const files = unzipSync(zip, {
    // 1k3d68 and 2d106det are left behind deliberately: 143 MB and 5 MB of
    // landmark models nothing here consumes.
    filter: (f) => /\.(onnx)$/i.test(f.name) && /det_10g|w600k_r50|genderage/.test(f.name),
  })

  let wrote = 0
  for (const [name, data] of Object.entries(files)) {
    if (!data.length) continue
    // Zip entries are nested under a buffalo_l/ directory; flatten them.
    const base = name.split("/").pop()!
    await writeFile(join(MODEL_DIR, base), data)
    wrote++
  }

  if (!wrote || !(await modelsReady())) {
    throw new Error("Face model archive did not contain the expected ONNX files.")
  }

  onProgress?.({ received, total, phase: "done" })
}
