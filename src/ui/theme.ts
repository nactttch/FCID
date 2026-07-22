import { RGBA } from "@opentui/core"

/**
 * FCID's palette. Cold instrument panel: near-black field, cyan as the primary
 * readout, amber reserved strictly for findings that matter (GPS, serials, edits),
 * magenta for the wordmark's energy. Colours are created once and reused — the
 * render loop touches these thousands of times per second.
 */
export const C = {
  bg: "#080b10",
  panel: "#0d1219",
  panelAlt: "#111823",
  border: "#1e2b3a",
  borderActive: "#2de2e6",

  text: "#c8d6e5",
  dim: "#5a6b7d",
  faint: "#33404f",

  cyan: "#2de2e6",
  magenta: "#ff3cac",
  amber: "#ffb627",
  green: "#3ddc97",
  red: "#ff5c57",
  violet: "#845ec2",
} as const

export const RGB = {
  bg: RGBA.fromHex(C.bg),
  panel: RGBA.fromHex(C.panel),
  border: RGBA.fromHex(C.border),
  text: RGBA.fromHex(C.text),
  dim: RGBA.fromHex(C.dim),
  faint: RGBA.fromHex(C.faint),
  cyan: RGBA.fromHex(C.cyan),
  magenta: RGBA.fromHex(C.magenta),
  amber: RGBA.fromHex(C.amber),
  green: RGBA.fromHex(C.green),
  red: RGBA.fromHex(C.red),
  transparent: RGBA.fromValues(0, 0, 0, 0),
}

/** Linear blend between two hex colours; `t` clamped to 0..1. */
export function mix(a: string, b: string, t: number): string {
  const k = t < 0 ? 0 : t > 1 ? 1 : t
  const pa = [parseInt(a.slice(1, 3), 16), parseInt(a.slice(3, 5), 16), parseInt(a.slice(5, 7), 16)]
  const pb = [parseInt(b.slice(1, 3), 16), parseInt(b.slice(3, 5), 16), parseInt(b.slice(5, 7), 16)]
  const c = pa.map((v, i) => Math.round(v + (pb[i]! - v) * k))
  return "#" + c.map((v) => v.toString(16).padStart(2, "0")).join("")
}

/** Colour ramp for a 0..1 confidence score: red → amber → green. */
export function scoreColor(score: number): string {
  return score < 0.5 ? mix(C.red, C.amber, score * 2) : mix(C.amber, C.green, (score - 0.5) * 2)
}
