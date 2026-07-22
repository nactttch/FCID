import { BoxRenderable, FrameBufferRenderable, RGBA, TextRenderable, type RenderContext } from "@opentui/core"
import { C, mix } from "./theme.ts"
import { renderWord, type CellKind, type Wordmark } from "./ansiShadow.ts"

/**
 * The wordmark: ANSI Shadow letterforms, dark, with the depth built into the
 * glyphs themselves.
 *
 * That depth comes from colouring the two halves of each letter differently —
 * solid `█` bodies carrying a colour wave, and the `╗ ╝ ║ ═` edges in dark
 * slate behind them. It is what this typeface is *for*.
 *
 * An extra cast-shadow layer was tried and thrown away: at any useful offset it
 * lands inside the neighbouring letter, because these glyphs sit flush against
 * each other. It read as noise rather than depth.
 *
 * It is painted cell by cell into a frame buffer rather than handed to
 * `ASCIIFontRenderable`, because that renderable takes a single colour for the
 * whole mark and this style needs body and edge coloured separately.
 */

const WORDMARK = "FCID"
const TAGLINE = "FORENSIC · CONTEXTUAL · IMAGE · DETECTIVE"
const GLITCH = "▓▒░#%&@$*!?/\\|<>="

/** How far the mark drifts either side of centre. */
const SWAY = 2

export class Logo {
  readonly root: BoxRenderable
  private buffer: FrameBufferRenderable
  private word: Wordmark
  private tagline: TextRenderable
  private hint: TextRenderable
  private phase = 0
  private timer: ReturnType<typeof setInterval> | null = null

  /** 0..1; scales every colour toward the background for fade-in and dissolve. */
  private reveal = 1
  /** Per-cell overrides written by `dissolve`, so the decay is stateful. */
  private corrupted: Array<string | null>

  private readonly bg = RGBA.fromHex(C.bg)

  constructor(
    private ctx: RenderContext,
    _availableWidth: number,
  ) {
    this.word = renderWord(WORDMARK)
    this.corrupted = Array(this.word.chars.length).fill(null)

    this.buffer = new FrameBufferRenderable(ctx, {
      id: "wordmark",
      // Room for the drift in both directions.
      width: this.word.width + SWAY * 2,
      height: this.word.height,
      flexShrink: 0,
      respectAlpha: true,
    })

    this.tagline = new TextRenderable(ctx, { id: "tagline", content: TAGLINE, fg: C.dim })
    this.hint = new TextRenderable(ctx, { id: "hint", content: "", fg: C.faint })

    this.root = new BoxRenderable(ctx, {
      id: "logo",
      flexDirection: "column",
      alignItems: "center",
      justifyContent: "center",
      flexShrink: 0,
      gap: 1,
      paddingTop: 1,
    })
    this.root.add(this.buffer)
    this.root.add(this.tagline)
    this.root.add(this.hint)

    this.paint(0)
  }

  /**
   * Draw one frame.
   *
   * `sway` slides the mark horizontally. Body and edge come from the same grid
   * in the same pass, so they can never drift apart.
   */
  private paint(sway: number): void {
    const fb = this.buffer.frameBuffer
    fb.clear(RGBA.fromValues(0, 0, 0, 0))

    const k = this.reveal
    const wave = (Math.sin(this.phase) + 1) / 2

    // Dark on dark is the whole look: the bodies stay deep, and a brighter band
    // travels through them so the mark reads as lit rather than flat.
    const bodyColour = RGBA.fromHex(mix(C.bg, mix(C.cyan, C.magenta, wave), k * 0.92))
    const edgeColour = RGBA.fromHex(mix(C.bg, "#22323f", k))

    const originX = SWAY + sway
    const colourFor = (kind: CellKind): RGBA => (kind === "body" ? bodyColour : edgeColour)

    for (let y = 0; y < this.word.height; y++) {
      for (let x = 0; x < this.word.width; x++) {
        const i = y * this.word.width + x
        const glitched = this.corrupted[i]
        const ch = glitched ?? this.word.chars[i]!
        if (ch === " ") continue
        // A glitch character has no letterform of its own; paint it as body so
        // the mark erodes in its own colour rather than flashing into the shadow.
        const kind: CellKind = glitched ? "body" : this.word.kinds[i]!
        if (kind === "empty") continue

        fb.setCell(originX + x, y, ch, colourFor(kind), this.bg)
      }
    }
  }

  /** Start the colour wave and the drift. */
  start(): void {
    if (this.timer) return
    this.ctx.requestLive?.()
    this.timer = setInterval(() => {
      this.phase += 0.06
      this.paint(Math.round(Math.sin(this.phase * 0.45) * SWAY))

      const pulse = (Math.sin(this.phase * 0.7) + 1) / 2
      this.tagline.fg = mix(C.faint, C.text, pulse * 0.65) as never

      const dots = ".".repeat(1 + (Math.floor(this.phase * 2) % 3))
      this.hint.content = `awaiting target${dots}`
    }, 45)
  }

  stop(): void {
    if (!this.timer) return
    clearInterval(this.timer)
    this.timer = null
    this.ctx.dropLive?.()
  }

  /** Fade the wordmark in from the background, used as the intro resolves. */
  setReveal(amount: number): void {
    this.reveal = Math.max(0, Math.min(1, amount))
    this.tagline.fg = mix(C.bg, C.dim, this.reveal) as never
    this.paint(0)
  }

  /**
   * Glitch the wordmark apart, cell by cell.
   *
   * The decay works on the rendered grid rather than on the source text: with
   * multi-cell letterforms, scrambling the *string* would reflow every glyph and
   * the mark would jump about instead of eroding in place.
   */
  async dissolve(): Promise<void> {
    this.stop()
    this.ctx.requestLive?.()

    const steps = 14
    const live = this.word.kinds.map((k, i) => (k === "empty" ? -1 : i)).filter((i) => i >= 0)

    for (let s = 0; s < steps; s++) {
      const decay = (s + 1) / steps
      for (const i of live) {
        if (this.corrupted[i]) continue
        if (Math.random() > decay * 0.45) continue
        this.corrupted[i] = Math.random() < 0.55 ? " " : GLITCH[(Math.random() * GLITCH.length) | 0]!
      }
      this.reveal = Math.max(0, 1 - decay)
      this.tagline.fg = mix(C.dim, C.bg, decay) as never
      this.hint.content = ""
      this.paint(0)
      await new Promise((r) => setTimeout(r, 45))
    }

    this.ctx.dropLive?.()
  }

  reset(): void {
    this.corrupted.fill(null)
    this.reveal = 1
    this.tagline.content = TAGLINE
    this.paint(0)
    this.start()
  }

  destroy(): void {
    this.stop()
  }
}
