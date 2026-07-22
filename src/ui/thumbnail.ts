import sharp from "sharp"
import { RGBA } from "@opentui/core"

/**
 * Renders images as terminal cells using the upper-half-block trick: each cell
 * draws "▀" with the foreground set to the top pixel and the background to the
 * bottom one, giving two vertical pixels per character row. This needs no kitty
 * or sixel support, so thumbnails work in every terminal.
 */

export interface CellImage {
  width: number
  height: number
  /** Row-major, `width * height` entries. */
  cells: Array<{ fg: RGBA; bg: RGBA }>
}

const UPPER_HALF = "▀"
export const HALF_BLOCK_CHAR = UPPER_HALF

/**
 * Fit an image into `cols` x `rows` character cells, preserving aspect ratio.
 * Terminal cells are roughly twice as tall as they are wide, and each cell holds
 * two pixels vertically, so a square image maps to roughly square output.
 */
export async function toCellImage(buf: Buffer, cols: number, rows: number): Promise<CellImage> {
  const pxW = Math.max(1, cols)
  const pxH = Math.max(2, rows * 2)

  const { data, info } = await sharp(buf)
    .resize(pxW, pxH, { fit: "contain", background: { r: 8, g: 11, b: 16 } })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })

  const w = info.width
  const h = info.height
  const cellRows = Math.floor(h / 2)
  const cells: CellImage["cells"] = []

  const at = (x: number, y: number): RGBA => {
    const i = (y * w + x) * info.channels
    return RGBA.fromInts(data[i] ?? 0, data[i + 1] ?? 0, data[i + 2] ?? 0, 255)
  }

  for (let cy = 0; cy < cellRows; cy++) {
    for (let cx = 0; cx < w; cx++) {
      cells.push({ fg: at(cx, cy * 2), bg: at(cx, cy * 2 + 1) })
    }
  }

  return { width: w, height: cellRows, cells }
}

/** Paint a CellImage into an OpenTUI frame buffer at the given offset. */
export function drawCellImage(
  fb: { setCell: (x: number, y: number, ch: string, fg: RGBA, bg: RGBA) => void },
  img: CellImage,
  originX: number,
  originY: number,
): void {
  for (let y = 0; y < img.height; y++) {
    for (let x = 0; x < img.width; x++) {
      const c = img.cells[y * img.width + x]
      if (!c) continue
      fb.setCell(originX + x, originY + y, UPPER_HALF, c.fg, c.bg)
    }
  }
}
