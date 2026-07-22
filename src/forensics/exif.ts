import exifr from "exifr"

/**
 * Metadata extraction. We ask exifr for everything it can parse — most images
 * carry far more than the camera basics, and the interesting forensic signal
 * usually lives in XMP (editing history) or MakerNote (body serial numbers).
 */
const FULL = {
  tiff: true,
  exif: true,
  gps: true,
  iptc: true,
  xmp: true,
  icc: true,
  jfif: true,
  ihdr: true,
  interop: true,
  makerNote: true,
  userComment: true,
  translateKeys: true,
  translateValues: true,
  reviveValues: true,
  sanitize: true,
  mergeOutput: true,
} as const

export interface ParsedMeta {
  raw: Record<string, unknown>
  gps?: { lat: number; lon: number; altitude?: number }
  camera: {
    make?: string
    model?: string
    lens?: string
    serial?: string
    software?: string
    taken?: string
  }
  markers: string[]
}

function str(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined
  const s = String(v).trim()
  return s.length ? s : undefined
}

/**
 * Applications that touch an image tend to leave their name behind. Matching on
 * the software/creator-tool fields is the cheapest reliable "this was edited" test.
 */
const EDITOR_SIGNATURES: Array<[RegExp, string]> = [
  [/photoshop/i, "Edited in Adobe Photoshop"],
  [/lightroom/i, "Processed in Adobe Lightroom"],
  [/gimp/i, "Edited in GIMP"],
  [/instagram/i, "Exported by Instagram"],
  [/facebook/i, "Processed by Facebook"],
  [/whatsapp/i, "Re-encoded by WhatsApp"],
  [/snapseed/i, "Edited in Snapseed"],
  [/affinity/i, "Edited in Affinity Photo"],
  [/capture one/i, "Processed in Capture One"],
  [/pixelmator/i, "Edited in Pixelmator"],
  [/canva/i, "Created or edited in Canva"],
  [/figma/i, "Exported from Figma"],
  [/midjourney|stable diffusion|dall-?e|firefly|sora/i, "Generative-AI tool signature"],
]

export async function parseMeta(buf: Buffer): Promise<ParsedMeta> {
  let raw: Record<string, unknown> = {}
  try {
    raw = ((await exifr.parse(buf, FULL)) ?? {}) as Record<string, unknown>
  } catch {
    // Malformed or metadata-free image — an empty result is a valid finding,
    // not an error worth surfacing as a crash.
    raw = {}
  }

  const markers: string[] = []

  const software = str(raw.Software) ?? str(raw.CreatorTool) ?? str(raw.ProcessingSoftware)
  const make = str(raw.Make)
  const model = str(raw.Model)
  const lens = str(raw.LensModel) ?? str(raw.Lens) ?? str(raw.LensInfo)
  const serial = str(raw.SerialNumber) ?? str(raw.BodySerialNumber) ?? str(raw.InternalSerialNumber)

  const takenRaw = raw.DateTimeOriginal ?? raw.CreateDate ?? raw.ModifyDate
  const taken = takenRaw instanceof Date ? takenRaw.toISOString().replace("T", " ").slice(0, 19) : str(takenRaw)

  const haystack = [software, str(raw.HistorySoftwareAgent), str(raw.DerivedFromDocumentID) ? "xmp-derived" : ""]
    .filter(Boolean)
    .join(" ")

  for (const [re, msg] of EDITOR_SIGNATURES) {
    if (re.test(haystack)) markers.push(msg)
  }

  // XMP edit history is the strongest "this file was modified" evidence there is.
  if (raw.History || raw.DerivedFromDocumentID) markers.push("XMP edit history present — file was modified after capture")
  if (raw.DocumentID && raw.OriginalDocumentID && raw.DocumentID !== raw.OriginalDocumentID) {
    markers.push("Document ID differs from original — re-saved at least once")
  }
  // C2PA / Content Credentials provenance manifest.
  if (raw.c2pa || raw.ClaimGenerator || raw.jumbf) markers.push("C2PA content credentials attached")

  if (serial) markers.push("Camera body serial number embedded")
  if (!Object.keys(raw).length) markers.push("No metadata at all — stripped, or re-encoded by a platform")
  else if (!make && !model && !software) markers.push("Camera identity stripped, other metadata retained")

  const lat = typeof raw.latitude === "number" ? raw.latitude : undefined
  const lon = typeof raw.longitude === "number" ? raw.longitude : undefined
  const gps =
    lat !== undefined && lon !== undefined && Number.isFinite(lat) && Number.isFinite(lon)
      ? {
          lat,
          lon,
          altitude: typeof raw.GPSAltitude === "number" ? raw.GPSAltitude : undefined,
        }
      : undefined

  if (gps) markers.push("GPS coordinates present — exact capture location is recoverable")

  return { raw, gps, camera: { make, model, lens, serial, software, taken }, markers }
}

/** Keys that are noise in a report — huge binary blobs or internal bookkeeping. */
const HIDDEN = /^(thumbnail|ApplicationNotes|MakerNote|UserComment|ImageUniqueID|PrintIM|xmp|icc|jumbf)/i

/** Flatten parsed metadata into displayable label/value pairs, longest last. */
export function metaRows(raw: Record<string, unknown>): Array<{ label: string; value: string }> {
  const out: Array<{ label: string; value: string }> = []
  for (const [k, v] of Object.entries(raw)) {
    if (HIDDEN.test(k)) continue
    if (v === null || v === undefined) continue
    if (typeof v === "object" && !(v instanceof Date) && !Array.isArray(v)) continue
    let s = v instanceof Date ? v.toISOString().replace("T", " ").slice(0, 19) : String(v)
    if (Array.isArray(v)) s = v.join(", ")
    s = s.replace(/\s+/g, " ").trim()
    if (!s.length || s.length > 120) continue
    out.push({ label: k, value: s })
  }
  return out.sort((a, b) => a.label.localeCompare(b.label))
}
