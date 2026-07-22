/**
 * The ANSI Shadow letterforms.
 *
 * OpenTUI's bundled ASCII fonts are all outline styles — none of them is this
 * one, and this one is the point: solid `█` bodies with box-drawing characters
 * running down the right edge and along the bottom, so every letter carries its
 * own shadow inside the glyph.
 *
 * Rendering it therefore needs two colours, not one, which is why FCID paints
 * the wordmark into a frame buffer itself rather than using `ASCIIFontRenderable`:
 * body cells and shadow cells have to be told apart per character.
 *
 * Only the letters FCID are defined. Adding more is a matter of pasting the
 * rows; every glyph in a row must be padded to the same width.
 */

export const GLYPH_HEIGHT = 6

/** Characters that form a letter's solid body. */
const BODY = "█"

/** Characters that form the built-in shadow along the letter's edges. */
const SHADOW = "╗╔╝╚║═"

const GLYPHS: Record<string, string[]> = {
  F: [
    "███████╗",
    "██╔════╝",
    "█████╗  ",
    "██╔══╝  ",
    "██║     ",
    "╚═╝     ",
  ],
  C: [
    " ██████╗",
    "██╔════╝",
    "██║     ",
    "██║     ",
    "╚██████╗",
    " ╚═════╝",
  ],
  I: [
    "██╗",
    "██║",
    "██║",
    "██║",
    "██║",
    "╚═╝",
  ],
  D: [
    "██████╗ ",
    "██╔══██╗",
    "██║  ██║",
    "██║  ██║",
    "██████╔╝",
    "╚═════╝ ",
  ],
}

export type CellKind = "body" | "shadow" | "empty"

export interface Wordmark {
  width: number
  height: number
  /** Row-major grid of characters, `width * height` entries. */
  chars: string[]
  /** What each cell is, so the caller can colour body and shadow differently. */
  kinds: CellKind[]
}

export function classify(ch: string): CellKind {
  if (ch === BODY) return "body"
  if (SHADOW.includes(ch)) return "shadow"
  return "empty"
}

/**
 * Lay a word out into a character grid.
 * Unknown letters render as a blank of the same height, rather than throwing —
 * a missing glyph should leave a gap, not take the interface down.
 */
export function renderWord(text: string): Wordmark {
  const letters = [...text.toUpperCase()].map((ch) => GLYPHS[ch] ?? Array(GLYPH_HEIGHT).fill("   "))

  const rows: string[] = []
  for (let y = 0; y < GLYPH_HEIGHT; y++) {
    rows.push(letters.map((g) => g[y] ?? "").join(""))
  }

  const width = Math.max(...rows.map((r) => [...r].length))
  const chars: string[] = []
  const kinds: CellKind[] = []

  for (const row of rows) {
    const cells = [...row]
    for (let x = 0; x < width; x++) {
      const ch = cells[x] ?? " "
      chars.push(ch)
      kinds.push(classify(ch))
    }
  }

  return { width, height: GLYPH_HEIGHT, chars, kinds }
}
