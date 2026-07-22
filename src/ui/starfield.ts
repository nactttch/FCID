import { FrameBufferRenderable, RGBA, type RenderContext } from "@opentui/core"
import { C, mix } from "./theme.ts"

/**
 * The boot sequence: a starfield flying past the camera, with a warp.
 *
 * Stars live in 3-D and are projected with a plain perspective divide, so a star
 * that is close streaks across the edge of the screen while a distant one barely
 * crawls near the centre. That parallax does the work; nothing here is faked.
 *
 * Speed is driven from outside so the sequence can accelerate into a warp and
 * then brake to a stop as the interface arrives. When the field is moving fast,
 * each star also draws a trail back along its own path — computed by projecting
 * where the star *was*, not by smearing pixels, so the streaks converge on the
 * vanishing point exactly as they should.
 *
 * Cells are twice as tall as they are wide, so the vertical projection is
 * halved; without that the field looks stretched into an oval.
 */

const STAR_COUNT = 210
/** Nearest and furthest z. Stars respawn at FAR when they pass the camera. */
const NEAR = 0.15
const FAR = 5
/** Glyph ramp, faint to blazing. */
const RAMP = [".", "·", "+", "*", "✧", "✦", "●"]
/** Glyph used for the body of a streak. */
const TRAIL = "·"
/** Speed at which trails start to appear, and the longest one may get, in cells. */
const TRAIL_THRESHOLD = 0.09
const TRAIL_MAX = 9
/**
 * How much of the star's recent travel a streak represents, in frames.
 *
 * Deliberately small. Projecting further back does not lengthen the streak so
 * much as replay the star's whole flight path, and at warp speed that is half
 * the depth of the field — the screen fills with scattered dots instead of
 * radial lines.
 */
const TRAIL_FRAMES = 1.7

export interface Star {
  x: number
  y: number
  z: number
}

export function spawn(): Star {
  return {
    x: (Math.random() - 0.5) * 2.6,
    y: (Math.random() - 0.5) * 2.6,
    z: NEAR + Math.random() * (FAR - NEAR),
  }
}

/**
 * Advance every star toward the camera, recycling the ones that pass it.
 * Pure and exported so the motion can be tested without a terminal.
 */
export function advance(stars: Star[], speed: number): void {
  for (const s of stars) {
    s.z -= speed
    if (s.z <= NEAR) {
      const fresh = spawn()
      s.x = fresh.x
      s.y = fresh.y
      s.z = FAR
    }
  }
}

export class Starfield {
  readonly root: FrameBufferRenderable
  private stars: Star[] = Array.from({ length: STAR_COUNT }, spawn)
  private timer: ReturnType<typeof setInterval> | null = null
  private ramp: RGBA[]
  private trailRamp: RGBA[]
  private bg = RGBA.fromHex(C.bg)
  /** Fades to 0 as the intro ends, so the field dissolves instead of vanishing. */
  private brightness = 1
  private speed = 0.02

  constructor(
    private ctx: RenderContext,
    private cols: number,
    private rows: number,
  ) {
    this.root = new FrameBufferRenderable(ctx, {
      id: "starfield",
      width: Math.max(1, cols),
      height: Math.max(1, rows),
      position: "absolute",
      left: 0,
      top: 0,
      zIndex: 50,
      // Alpha is what lets the field stop being a curtain and become an overlay:
      // opaque while the intro owns the screen, transparent as it hands over.
      respectAlpha: true,
    })

    // Warm to cold along the ramp: the nearest stars read as cyan-white.
    this.ramp = RAMP.map((_, i) =>
      RGBA.fromHex(mix(C.faint, i > RAMP.length - 3 ? "#ffffff" : C.cyan, i / (RAMP.length - 1))),
    )
    // Trails sit a step behind their star in brightness, and lean violet, so the
    // streak reads as motion rather than as a row of separate stars.
    this.trailRamp = RAMP.map((_, i) => RGBA.fromHex(mix(C.bg, C.violet, 0.25 + (i / RAMP.length) * 0.55)))

    this.paint()
  }

  setBrightness(value: number): void {
    this.brightness = Math.max(0, Math.min(1, value))
  }

  /** Drive the warp from outside: accelerate in, brake out. */
  setSpeed(value: number): void {
    this.speed = Math.max(0, value)
  }

  /**
   * Stop hiding what is behind the field.
   *
   * The intro opens on an opaque starfield with nothing else on screen; once the
   * interface is ready the same field keeps flying but lets the UI show through,
   * so the handover is a dissolve rather than a cut.
   */
  setTransparent(transparent: boolean): void {
    this.bg = transparent ? RGBA.fromValues(0, 0, 0, 0) : RGBA.fromHex(C.bg)
  }

  start(intervalMs = 40): void {
    if (this.timer) return
    this.ctx.requestLive?.()
    this.timer = setInterval(() => {
      advance(this.stars, this.speed)
      this.paint()
    }, intervalMs)
  }

  stop(): void {
    if (!this.timer) return
    clearInterval(this.timer)
    this.timer = null
    this.ctx.dropLive?.()
  }

  private paint(): void {
    const fb = this.root.frameBuffer
    fb.clear(this.bg)
    if (this.brightness <= 0) return

    const cx = this.cols / 2
    const cy = this.rows / 2
    // A single scale keeps x and y in the same units; the halving that follows
    // compensates for character cells being about twice as tall as wide.
    const scale = this.cols / 2

    // Below the threshold the opening drifts as clean points; only the warp
    // streaks. `back` is a z-distance, so streak length ends up proportional to
    // each star's actual on-screen velocity — short near the vanishing point,
    // long at the edges, which is what makes the field read as radial.
    const back = this.speed <= TRAIL_THRESHOLD ? 0 : this.speed * TRAIL_FRAMES

    for (const s of this.stars) {
      const sx = cx + (s.x / s.z) * scale
      const sy = cy + (s.y / s.z) * scale * 0.5

      // Closer is brighter: map z back onto the glyph ramp.
      const near = 1 - (s.z - NEAR) / (FAR - NEAR)
      const level = Math.min(RAMP.length - 1, Math.floor(near * near * RAMP.length * this.brightness))

      // Only stars close enough to read as moving get a streak. Trailing the
      // faint distant ones as well fills the screen with noise and flattens the
      // depth the parallax just bought.
      if (back > 0 && level >= 2) {
        const pz = Math.min(FAR, s.z + back)
        const px = cx + (s.x / pz) * scale
        const py = cy + (s.y / pz) * scale * 0.5

        // One cell per step along the streak, so it draws as a line rather than
        // a row of gaps.
        const steps = Math.min(TRAIL_MAX, Math.round(Math.max(Math.abs(sx - px), Math.abs(sy - py))))
        for (let i = 1; i <= steps; i++) {
          const k = i / (steps + 1)
          const tx = Math.round(sx + (px - sx) * k)
          const ty = Math.round(sy + (py - sy) * k)
          if (tx < 0 || tx >= this.cols || ty < 0 || ty >= this.rows) continue
          fb.setCell(tx, ty, TRAIL, this.trailRamp[level]!, this.bg)
        }
      }

      const hx = Math.round(sx)
      const hy = Math.round(sy)
      if (hx < 0 || hx >= this.cols || hy < 0 || hy >= this.rows) continue
      fb.setCell(hx, hy, RAMP[level]!, this.ramp[level]!, this.bg)
    }
  }

  destroy(): void {
    this.stop()
  }
}
