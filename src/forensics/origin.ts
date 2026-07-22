/**
 * Two cheap provenance signals that survive metadata stripping.
 *
 * Neither needs a model, a network call, or even the pixels — and both keep
 * working on files where every other trace has been removed.
 */

// --- Filenames -------------------------------------------------------------

/**
 * Filename patterns that identify the app or platform a file passed through.
 *
 * These are conventions, not guarantees: a file can always be renamed, and a
 * match therefore says "this name was produced by X", not "this file came from
 * X". The wording of every label reflects that.
 */
const FILENAME_SIGNATURES: Array<[RegExp, string]> = [
  [/^IMG[-_]\d{8}[-_]WA\d{4}/i, "WhatsApp (received or exported)"],
  [/^VID[-_]\d{8}[-_]WA\d{4}/i, "WhatsApp video export"],
  [/^PXL_\d{8}_\d{6}/i, "Google Pixel camera"],
  [/^IMG_\d{4}\.(jpe?g|heic|png)$/i, "Apple or Canon camera naming"],
  [/^DSC[_N]?\d{4}/i, "Sony / Nikon camera naming"],
  [/^DSCF\d{4}/i, "Fujifilm camera naming"],
  [/^P\d{7}/i, "Panasonic / Olympus camera naming"],
  [/^GOPR\d{4}|^GP\d{6}/i, "GoPro"],
  [/^DJI_\d{4}/i, "DJI drone"],
  [/^Screenshot[ _-]/i, "screenshot"],
  [/^Screen Shot \d{4}-\d{2}-\d{2}/i, "macOS screenshot"],
  [/^FB_IMG_\d+/i, "downloaded from Facebook"],
  [/^received_\d+/i, "Facebook Messenger"],
  [/^Snapchat-\d+/i, "Snapchat"],
  [/^photo_\d+@\d{2}-\d{2}-\d{4}/i, "Telegram"],
  [/^IMG_\d{8}_\d{6}/i, "Android camera (generic)"],
  [/^\d{13}\.(jpe?g|png)$/i, "millisecond timestamp — web upload or bot"],
  [/^(image|unnamed|download)(\s?\(\d+\))?\.(jpe?g|png)$/i, "saved from a browser or email client"],
  [/^[0-9a-f]{32}\.(jpe?g|png)$/i, "content-hash filename — CDN or image board"],
]

export interface FilenameOrigin {
  name: string
  label: string
}

/** Identify the app or device that produced a filename, if the pattern is known. */
export function readFilename(pathOrName: string): FilenameOrigin | undefined {
  const name = pathOrName.split(/[/\\]/).pop() ?? pathOrName
  for (const [pattern, label] of FILENAME_SIGNATURES) {
    if (pattern.test(name)) return { name, label }
  }
  return undefined
}

// --- Timezone --------------------------------------------------------------

/**
 * Longitude band implied by an EXIF UTC offset.
 *
 * Clocks are set to a country's civil timezone, and civil timezones follow
 * longitude — roughly 15° per hour. Knowing the camera was set to `+03:00`
 * therefore puts the photographer in a band of the globe, which is a long way
 * from nothing when the GPS tags have been stripped.
 *
 * This is genuinely approximate and the wording says so. Political timezones
 * sprawl well past their solar meridian (Xinjiang runs on Beijing time, Spain
 * on Berlin time), so the band is widened to cover that rather than pretending
 * to a precision it does not have.
 */
const DEGREES_PER_HOUR = 15
/** Civil timezones can sit this far off their solar meridian. */
const POLITICAL_SLACK = 15

export interface TimezoneBand {
  /** The raw EXIF offset, e.g. "+03:00". */
  offset: string
  hours: number
  /** Central meridian for this offset. */
  meridian: number
  west: number
  east: number
}

/** Parse an EXIF offset string into a longitude band. */
export function longitudeBand(offset: string): TimezoneBand | undefined {
  const m = offset.trim().match(/^([+-])(\d{1,2}):?(\d{2})?$/)
  if (!m) return undefined

  const sign = m[1] === "-" ? -1 : 1
  const hh = Number.parseInt(m[2]!, 10)
  const mm = Number.parseInt(m[3] ?? "0", 10)
  if (!Number.isFinite(hh) || !Number.isFinite(mm) || hh > 14 || mm > 59) return undefined

  const hours = sign * (hh + mm / 60)
  const meridian = hours * DEGREES_PER_HOUR

  return {
    offset: offset.trim(),
    hours,
    meridian,
    west: Math.max(-180, meridian - DEGREES_PER_HOUR / 2 - POLITICAL_SLACK),
    east: Math.min(180, meridian + DEGREES_PER_HOUR / 2 + POLITICAL_SLACK),
  }
}

/** Format a band for the report. */
export function describeBand(b: TimezoneBand): string {
  const side = (v: number) => `${Math.abs(Math.round(v))}°${v < 0 ? "W" : "E"}`
  return `UTC${b.hours >= 0 ? "+" : ""}${b.hours} — longitude roughly ${side(b.west)} to ${side(b.east)}`
}
