import { resolve } from "node:path"
import { homedir } from "node:os"
import type { ImageInput } from "./types.ts"

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

const MAX_BYTES = 40 * 1024 * 1024

function expandHome(p: string): string {
  return p.startsWith("~/") ? resolve(homedir(), p.slice(2)) : resolve(p)
}

/** Strip the quotes and escapes a terminal drag-and-drop leaves behind. */
function cleanPath(raw: string): string {
  let s = raw.trim()
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) s = s.slice(1, -1)
  return s.replace(/\\ /g, " ")
}

export async function resolveInput(raw: string): Promise<ImageInput> {
  const trimmed = raw.trim()
  if (!trimmed) throw new Error("Give me a photo path or an image URL.")

  if (/^https?:\/\//i.test(trimmed)) {
    const res = await fetch(trimmed, {
      headers: { "User-Agent": UA, Accept: "image/*,*/*" },
      redirect: "follow",
      signal: AbortSignal.timeout(30_000),
    })
    if (!res.ok) throw new Error(`Could not download that URL (HTTP ${res.status}).`)

    const ct = res.headers.get("content-type") ?? ""
    const bytes = Buffer.from(await res.arrayBuffer())
    if (!bytes.length) throw new Error("That URL returned an empty response.")
    if (!looksLikeImage(bytes)) {
      throw new Error(`That URL is not an image (server said "${ct || "unknown type"}").`)
    }
    // The URL the user gave is already public, which is what search engines need.
    const resolved = res.url || trimmed
    return { kind: "url", raw: trimmed, location: resolved, bytes, publicUrl: resolved }
  }

  const path = expandHome(cleanPath(trimmed))
  const file = Bun.file(path)
  if (!(await file.exists())) throw new Error(`No such file: ${path}`)
  if (file.size > MAX_BYTES) throw new Error(`That file is ${(file.size / 1e6).toFixed(0)} MB — too large.`)

  const bytes = Buffer.from(await file.arrayBuffer())
  if (!looksLikeImage(bytes)) throw new Error("That file does not look like an image.")
  return { kind: "file", raw: trimmed, location: path, bytes }
}

/** Magic-byte sniff. Never trust the extension or the server's content-type. */
export function looksLikeImage(b: Buffer): boolean {
  if (b.length < 12) return false
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return true // JPEG
  if (b[0] === 0x89 && b.toString("latin1", 1, 4) === "PNG") return true // PNG
  if (b.toString("latin1", 0, 6) === "GIF87a" || b.toString("latin1", 0, 6) === "GIF89a") return true
  if (b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") return true
  if (b.toString("latin1", 4, 8) === "ftyp") return true // HEIC/AVIF family
  if (b[0] === 0x42 && b[1] === 0x4d) return true // BMP
  if ((b[0] === 0x49 && b[1] === 0x49) || (b[0] === 0x4d && b[1] === 0x4d)) return true // TIFF
  return false
}

export function mimeOf(b: Buffer): string {
  if (b[0] === 0xff && b[1] === 0xd8) return "image/jpeg"
  if (b[0] === 0x89 && b.toString("latin1", 1, 4) === "PNG") return "image/png"
  if (b.toString("latin1", 0, 3) === "GIF") return "image/gif"
  if (b.toString("latin1", 8, 12) === "WEBP") return "image/webp"
  if (b.toString("latin1", 4, 8) === "ftyp") return "image/heic"
  if (b[0] === 0x42 && b[1] === 0x4d) return "image/bmp"
  return "image/tiff"
}
