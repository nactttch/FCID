import sharp from "sharp"
import type { Forensics, ImageInput, ReportRow } from "../core/types.ts"
import { mimeOf } from "../core/input.ts"
import { allHashes } from "./hashes.ts"
import { metaRows, parseMeta } from "./exif.ts"
import { mapUrl, reverseGeocode, toDMS } from "./geo.ts"
import { describeEncoder, readJpeg } from "./jpeg.ts"
import { comparePreview } from "./embedded.ts"
import { describeBand, longitudeBand, readFilename } from "./origin.ts"

function human(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 ** 2).toFixed(2)} MB`
}

/**
 * Runs every offline analyser over the image and assembles the left-hand report.
 * `onRow` fires as each section completes so the UI can reveal the report
 * progressively instead of blocking on the slowest step (reverse geocoding).
 */
export async function analyze(input: ImageInput, onRow?: (row: ReportRow) => void): Promise<Forensics> {
  const rows: ReportRow[] = []
  const emit = (r: ReportRow) => {
    rows.push(r)
    onRow?.(r)
  }

  const meta = await sharp(input.bytes)
    .metadata()
    .catch(() => ({}) as Awaited<ReturnType<ReturnType<typeof sharp>["metadata"]>>)

  const file = {
    source: input.location,
    bytes: input.bytes.length,
    mime: mimeOf(input.bytes),
    width: meta.width ?? 0,
    height: meta.height ?? 0,
  }

  emit({ section: "FILE", label: "Source", value: input.location })

  // Filenames survive metadata stripping, and a great many of them name the app
  // that wrote them.
  const named = readFilename(input.location)
  if (named) emit({ section: "FILE", label: "Filename says", value: named.label, notable: true })

  emit({ section: "FILE", label: "Type", value: file.mime })
  emit({ section: "FILE", label: "Size", value: human(file.bytes) })
  if (file.width) {
    const mp = (file.width * file.height) / 1e6
    emit({ section: "FILE", label: "Dimensions", value: `${file.width} × ${file.height}  (${mp.toFixed(1)} MP)` })
  }
  if (meta.space) emit({ section: "FILE", label: "Colour space", value: meta.space })
  if (meta.density) emit({ section: "FILE", label: "Density", value: `${meta.density} dpi` })
  if (meta.hasAlpha) emit({ section: "FILE", label: "Alpha channel", value: "yes" })

  // JPEG structure. These are the only fingerprints that cannot be stripped —
  // a decoder needs them — so they keep working on files scrubbed of metadata.
  const jpeg = readJpeg(input.bytes)
  if (jpeg) {
    emit({ section: "ENCODING", label: "Encoder", value: describeEncoder(jpeg), notable: true })
    emit({ section: "ENCODING", label: "Quant signature", value: jpeg.signature })
    if (jpeg.subsampling) emit({ section: "ENCODING", label: "Chroma subsampling", value: jpeg.subsampling })
    if (jpeg.progressive) emit({ section: "ENCODING", label: "Scan", value: "progressive" })
    if (jpeg.trailingBytes > 0) {
      emit({
        section: "ENCODING",
        label: "Appended data",
        value: `${human(jpeg.trailingBytes)} after the end-of-image marker`,
        notable: true,
      })
    }
  }

  const hashes = await allHashes(input.bytes)
  emit({ section: "HASH", label: "SHA-256", value: hashes.sha256 })
  emit({ section: "HASH", label: "MD5", value: hashes.md5 })
  emit({ section: "HASH", label: "pHash", value: hashes.pHash })
  emit({ section: "HASH", label: "dHash", value: hashes.dHash })

  const parsed = await parseMeta(input.bytes)

  const cam = parsed.camera
  if (cam.make || cam.model) {
    emit({ section: "CAMERA", label: "Body", value: [cam.make, cam.model].filter(Boolean).join(" ") })
  }
  if (cam.lens) emit({ section: "CAMERA", label: "Lens", value: cam.lens })
  if (cam.serial) emit({ section: "CAMERA", label: "Serial", value: cam.serial, notable: true })
  if (cam.software) emit({ section: "CAMERA", label: "Software", value: cam.software, notable: true })
  if (cam.taken) emit({ section: "CAMERA", label: "Captured", value: cam.taken, notable: true })

  // Exposure triangle, when the camera recorded it.
  const r = parsed.raw
  const shot: string[] = []
  if (r.FNumber) shot.push(`f/${r.FNumber}`)
  if (r.ExposureTime) {
    const t = Number(r.ExposureTime)
    shot.push(t < 1 ? `1/${Math.round(1 / t)}s` : `${t}s`)
  }
  if (r.ISO) shot.push(`ISO ${r.ISO}`)
  if (r.FocalLength) shot.push(`${r.FocalLength}mm`)
  if (shot.length) emit({ section: "CAMERA", label: "Exposure", value: shot.join("  ·  ") })

  // The camera's clock offset puts the photographer in a band of longitude even
  // when the GPS tags are long gone.
  const offset = (r.OffsetTimeOriginal ?? r.OffsetTime ?? r.OffsetTimeDigitized) as string | undefined
  if (typeof offset === "string") {
    const band = longitudeBand(offset)
    if (band) emit({ section: "LOCATION", label: "Clock offset", value: describeBand(band), notable: true })
  }

  let gps: Forensics["gps"]
  if (parsed.gps) {
    gps = { ...parsed.gps }
    emit({ section: "LOCATION", label: "Coordinates", value: toDMS(gps.lat, gps.lon), notable: true })
    emit({ section: "LOCATION", label: "Decimal", value: `${gps.lat.toFixed(6)}, ${gps.lon.toFixed(6)}`, notable: true })
    if (gps.altitude !== undefined) {
      emit({ section: "LOCATION", label: "Altitude", value: `${gps.altitude.toFixed(0)} m` })
    }
    emit({ section: "LOCATION", label: "Map", value: mapUrl(gps.lat, gps.lon) })

    // Network step, deliberately last in this section so it never gates the rest.
    const place = await reverseGeocode(gps.lat, gps.lon)
    if (place) {
      gps.place = place
      emit({ section: "LOCATION", label: "Place", value: place, notable: true })
    }
  }

  for (const m of parsed.markers) {
    emit({ section: "SIGNALS", label: "•", value: m, notable: true })
  }

  // The embedded EXIF preview, which editors routinely forget to regenerate.
  const preview = await comparePreview(input.bytes).catch(() => undefined)
  if (preview) {
    emit({
      section: "SIGNALS",
      label: "Embedded preview",
      value: preview.finding ?? `matches the image (${preview.distance} bits apart)`,
      notable: Boolean(preview.finding),
    })
  }

  // Everything else exifr found, so nothing is silently dropped.
  const extra = metaRows(parsed.raw)
  for (const { label, value } of extra) {
    if (/^(latitude|longitude|Make|Model|Software|LensModel|SerialNumber)$/i.test(label)) continue
    emit({ section: "METADATA", label, value })
  }
  if (!extra.length) {
    emit({ section: "METADATA", label: "—", value: "No readable metadata fields." })
  }

  return { file, hashes, exif: parsed.raw, gps, camera: cam, markers: parsed.markers, rows }
}
