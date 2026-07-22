import {
  BoxRenderable,
  FrameBufferRenderable,
  InputRenderable,
  InputRenderableEvents,
  ScrollBoxRenderable,
  TextRenderable,
  bold,
  fg,
  t,
  type RenderContext,
} from "@opentui/core"
import type { EngineReport, ReportRow, ScoredCandidate } from "../core/types.ts"
import { C, mix, scoreColor } from "./theme.ts"
import { Logo } from "./logo.ts"
import { drawCellImage, toCellImage } from "./thumbnail.ts"

/**
 * The whole application, in one pane.
 *
 * Everything lives in a single column: wordmark, the two inputs, the run
 * controls, then one feed that carries the forensic report and the online
 * matches together. The report and the matches are separate containers inside
 * that feed so match cards can be inserted in ranked order without disturbing
 * the report rows above them.
 */

const THUMB_COLS = 12
const THUMB_ROWS = 6

export class App {
  readonly root: BoxRenderable
  readonly logo: Logo
  readonly photoInput: InputRenderable
  readonly crawlInput: InputRenderable

  private heroMounted = true
  private compact: TextRenderable
  private button: BoxRenderable
  private buttonLabel: TextRenderable
  private engines: TextRenderable
  private deepLink: TextRenderable
  private feed: ScrollBoxRenderable
  private forensicsBox: BoxRenderable
  private matchesBox: BoxRenderable
  private matchesHeading: TextRenderable
  private status: TextRenderable

  private sections = new Set<string>()
  private rowCount = 0
  private cardCount = 0
  /** Scores of the cards currently on screen, in display order. */
  private placed: Array<{ score: number }> = []
  /**
   * Serialises card insertion. `addResult` awaits thumbnail decoding partway
   * through, so concurrent callers could otherwise interleave and insert at
   * indices computed against a stale list.
   */
  private queue: Promise<void> = Promise.resolve()
  private busy = false
  private onStart: (photo: string, crawlSeed: string) => void = () => {}
  /** Width available to a card's text column; drives URL wrapping. */
  private textWidth: number

  constructor(
    private ctx: RenderContext,
    availableWidth: number,
  ) {
    this.textWidth = App.textWidthFor(availableWidth)
    this.root = new BoxRenderable(ctx, {
      id: "app",
      width: "100%",
      flexGrow: 1,
      borderStyle: "rounded",
      borderColor: C.border,
      backgroundColor: C.panel,
      title: " FCID · FORENSIC CONTEXTUAL IMAGE DETECTIVE ",
      titleAlignment: "left",
      titleColor: C.dim,
      flexDirection: "column",
      paddingLeft: 1,
      paddingRight: 1,
    })

    this.logo = new Logo(ctx, availableWidth)

    // Swapped in where the wordmark was once a run starts, so the feed gets the
    // vertical space the hero was using.
    this.compact = new TextRenderable(ctx, {
      id: "compact-title",
      content: t`${bold(fg(C.cyan)("▍FCID"))}${fg(C.dim)("  ·  analysing")}`,
      height: 1,
    })

    this.photoInput = this.makeInput("photo-input", "photo path  or  https://…image.jpg")
    this.crawlInput = this.makeInput("crawl-input", "optional: a site to crawl for matches, e.g. example.com/team")

    const inputs = new BoxRenderable(ctx, {
      id: "inputs",
      width: "100%",
      flexDirection: "column",
      flexShrink: 0,
    })
    inputs.add(this.well("photo-well", " target photo ", this.photoInput, C.cyan))
    inputs.add(this.well("crawl-well", " crawl this site too ", this.crawlInput, C.violet))

    this.buttonLabel = new TextRenderable(ctx, {
      id: "btn-label",
      content: t`${bold(fg(C.bg)(" ▶  START "))}`,
    })

    this.button = new BoxRenderable(ctx, {
      id: "start-button",
      height: 3,
      width: 14,
      flexShrink: 0,
      borderStyle: "rounded",
      borderColor: C.cyan,
      backgroundColor: C.cyan,
      alignItems: "center",
      justifyContent: "center",
      onMouseDown: () => this.fire(),
      onMouseOver: () => {
        if (!this.busy) this.button.backgroundColor = C.magenta as never
      },
      onMouseOut: () => {
        if (!this.busy) this.button.backgroundColor = C.cyan as never
      },
    })
    this.button.add(this.buttonLabel)

    this.engines = new TextRenderable(ctx, { id: "engine-status", content: "", fg: C.faint })

    const controls = new BoxRenderable(ctx, {
      id: "controls",
      flexDirection: "row",
      alignItems: "center",
      gap: 2,
      height: 3,
      flexShrink: 0,
    })
    controls.add(this.button)
    controls.add(this.engines)

    this.deepLink = new TextRenderable(ctx, { id: "deep-link", content: "", fg: C.faint, height: 1 })
    this.status = new TextRenderable(ctx, {
      id: "feed-status",
      content: "Enter a photo, then press Start (or Enter).",
      fg: C.faint,
      height: 1,
    })

    this.feed = new ScrollBoxRenderable(ctx, {
      id: "feed",
      width: "100%",
      flexGrow: 1,
      rootOptions: { backgroundColor: C.panel },
      viewportOptions: { backgroundColor: C.panel },
      contentOptions: { backgroundColor: C.panel, flexDirection: "column" },
      scrollbarOptions: { trackOptions: { foregroundColor: C.faint, backgroundColor: C.panel } },
    })

    this.forensicsBox = new BoxRenderable(ctx, {
      id: "forensics",
      width: "100%",
      flexDirection: "column",
      flexShrink: 0,
    })
    this.matchesHeading = new TextRenderable(ctx, {
      id: "matches-heading",
      content: t`${bold(fg(C.magenta)("▍ONLINE MATCHES"))}`,
      height: 1,
    })
    this.matchesBox = new BoxRenderable(ctx, {
      id: "matches",
      width: "100%",
      flexDirection: "column",
      flexShrink: 0,
      gap: 1,
    })

    // The heading is mounted on the first match rather than hidden until then:
    // an invisible renderable still claims its row in the flex layout, which
    // would leave a permanent blank line between the report and the matches.
    this.feed.add(this.forensicsBox)
    this.feed.add(this.matchesBox)

    this.root.add(this.logo.root)
    this.root.add(inputs)
    this.root.add(controls)
    this.root.add(this.deepLink)
    this.root.add(this.status)
    this.root.add(this.feed)
  }

  /**
   * Text column inside a result card, given the width the app has to work with.
   *
   * Subtracts the card's border and padding, the thumbnail and its gap, and a
   * column for the scrollbar. Clamped so a very narrow terminal still yields a
   * positive width rather than a wrap loop with nothing to wrap into.
   */
  static textWidthFor(availableWidth: number): number {
    const CARD_CHROME = 4 // border + padding, both sides
    const SCROLLBAR = 1
    return Math.max(24, availableWidth - CARD_CHROME - THUMB_COLS - 1 - SCROLLBAR)
  }

  /** Re-measure after the terminal is resized, so URLs keep wrapping correctly. */
  setAvailableWidth(availableWidth: number): void {
    this.textWidth = App.textWidthFor(availableWidth)
  }

  private makeInput(id: string, placeholder: string): InputRenderable {
    const input = new InputRenderable(this.ctx, {
      id,
      width: "100%",
      placeholder,
      backgroundColor: C.panelAlt,
      focusedBackgroundColor: "#16202e",
      textColor: C.text,
      cursorColor: C.cyan,
      placeholderColor: C.faint,
    })
    input.on(InputRenderableEvents.ENTER, () => this.fire())
    return input
  }

  /** A framed well; a bare input reads as loose text against the panel. */
  private well(id: string, title: string, input: InputRenderable, colour: string): BoxRenderable {
    const box = new BoxRenderable(this.ctx, {
      id,
      width: "100%",
      height: 3,
      flexShrink: 0,
      borderStyle: "rounded",
      borderColor: C.border,
      backgroundColor: C.panelAlt,
      title,
      titleAlignment: "left",
      titleColor: colour,
      paddingLeft: 1,
      paddingRight: 1,
      justifyContent: "center",
    })
    box.add(input)
    return box
  }

  onStartRequested(fn: (photo: string, crawlSeed: string) => void): void {
    this.onStart = fn
  }

  private fire(): void {
    if (this.busy) return
    const photo = this.photoInput.value.trim()
    if (!photo) return
    this.onStart(photo, this.crawlInput.value.trim())
  }

  /** Move focus between the two inputs. */
  cycleFocus(): void {
    if (this.ctx.currentFocusedRenderable === this.photoInput) this.crawlInput.focus()
    else this.photoInput.focus()
  }

  setBusy(busy: boolean): void {
    this.busy = busy
    this.button.backgroundColor = (busy ? C.faint : C.cyan) as never
    this.button.borderColor = (busy ? C.faint : C.cyan) as never
    this.buttonLabel.content = busy ? t`${bold(fg(C.dim)(" WORKING… "))}` : t`${bold(fg(C.bg)(" ▶  START "))}`
  }

  setStatus(text: string, color: string = C.dim): void {
    this.status.content = t`${fg(color)(text)}`
  }

  /** Show an engine that could only hand back a link the user must open. */
  setDeepLink(engine: string, url: string): void {
    this.deepLink.content = t`${fg(C.amber)("⇗ ")}${fg(C.text)(engine)}${fg(C.dim)("  ")}${fg(C.violet)(url)}`
  }

  /** Render the per-engine health line so a broken scraper is never invisible. */
  setEngineReports(reports: EngineReport[]): void {
    if (!reports.length) {
      this.engines.content = ""
      return
    }
    const glyph: Record<string, string> = {
      ok: "●",
      empty: "○",
      blocked: "✖",
      running: "◌",
      idle: "·",
      link: "⇗",
    }
    this.engines.content = reports
      .map((r) => `${glyph[r.status] ?? "·"} ${r.engine}${r.status === "ok" ? ` ${r.count}` : ""}`)
      .join("   ")
    this.engines.fg = (reports.some((r) => r.status === "ok") ? C.dim : C.red) as never
  }

  /** Replace the wordmark with a one-line header, freeing space for the feed. */
  async enterAnalysis(): Promise<void> {
    if (this.heroMounted) {
      await this.logo.dissolve()
      this.root.remove(this.logo.root)
      this.root.add(this.compact, 0)
      this.heroMounted = false
    }
    this.root.title = " FCID · ANALYSING "
    this.root.titleColor = C.cyan
  }

  // --- Forensic report -------------------------------------------------------

  addRow(row: ReportRow): void {
    if (!this.sections.has(row.section)) {
      this.sections.add(row.section)
      if (this.sections.size > 1) {
        this.forensicsBox.add(
          new TextRenderable(this.ctx, { id: `gap-${this.sections.size}`, content: " ", height: 1 }),
        )
      }
      this.forensicsBox.add(
        new TextRenderable(this.ctx, {
          id: `sec-${row.section}`,
          content: t`${bold(fg(C.cyan)(`▍${row.section}`))}`,
          height: 1,
        }),
      )
    }

    const label = row.label.length > 22 ? row.label.slice(0, 21) + "…" : row.label
    const valueColor = row.notable ? C.amber : C.text

    this.forensicsBox.add(
      new TextRenderable(this.ctx, {
        id: `row-${this.rowCount++}`,
        content: t`  ${fg(C.dim)(label.padEnd(23))}${fg(valueColor)(row.value)}`,
        height: 1,
      }),
    )
  }

  showError(message: string): void {
    this.forensicsBox.add(
      new TextRenderable(this.ctx, {
        id: `err-${this.rowCount++}`,
        content: t`${fg(C.red)("✖ ")}${fg(C.text)(message)}`,
        height: 1,
      }),
    )
  }

  // --- Matches ---------------------------------------------------------------

  clearResults(): void {
    for (const child of [...this.matchesBox.getChildren()]) this.matchesBox.remove(child)
    for (const child of [...this.forensicsBox.getChildren()]) this.forensicsBox.remove(child)
    if (this.matchesHeading.parent) this.feed.remove(this.matchesHeading)
    this.deepLink.content = ""
    this.sections.clear()
    this.rowCount = 0
    this.cardCount = 0
    this.placed = []
  }

  /**
   * Insert one scored result, keeping the list ordered highest-confidence first.
   *
   * Results arrive in whatever order their downloads finish, so appending would
   * show them unsorted. Each card is instead placed at its ranked position,
   * which keeps the feed live *and* correctly ordered at every moment.
   */
  addResult(c: ScoredCandidate): Promise<void> {
    this.queue = this.queue.then(() => this.insertResult(c)).catch(() => {})
    return this.queue
  }

  private async insertResult(c: ScoredCandidate): Promise<void> {
    if (!this.matchesHeading.parent) this.feed.add(this.matchesHeading, 1)
    const id = this.cardCount++

    // Find the first existing card this one outranks.
    let insertAt = this.placed.length
    for (let i = 0; i < this.placed.length; i++) {
      if (c.score > this.placed[i]!.score) {
        insertAt = i
        break
      }
    }
    this.placed.splice(insertAt, 0, { score: c.score })

    const pct = Math.round(c.score * 100)
    const colour = scoreColor(c.score)

    const card = new BoxRenderable(this.ctx, {
      id: `card-${id}`,
      width: "100%",
      flexShrink: 0,
      borderStyle: "rounded",
      borderColor: mix(C.border, colour, 0.35),
      backgroundColor: C.panelAlt,
      flexDirection: "row",
      gap: 1,
      padding: 1,
      title: ` ${pct}%  ${c.engine} `,
      titleColor: colour,
    })

    if (c.thumbnail) {
      try {
        const img = await toCellImage(c.thumbnail, THUMB_COLS, THUMB_ROWS)
        const fbuf = new FrameBufferRenderable(this.ctx, {
          id: `thumb-${id}`,
          width: img.width,
          height: img.height,
          flexShrink: 0,
        })
        drawCellImage(fbuf.frameBuffer, img, 0, 0)
        card.add(fbuf)
      } catch {
        // A thumbnail that will not decode must not cost us the whole card.
      }
    }

    const info = new BoxRenderable(this.ctx, {
      id: `info-${id}`,
      flexDirection: "column",
      flexGrow: 1,
    })

    const bar = "█".repeat(Math.round(c.score * 12)).padEnd(12, "░")

    const width = this.textWidth

    info.add(
      new TextRenderable(this.ctx, {
        id: `t-${id}`,
        content: t`${bold(fg(C.text)(clip(c.title, width)))}`,
        height: 1,
      }),
    )
    info.add(
      new TextRenderable(this.ctx, {
        id: `d-${id}`,
        content: t`${fg(colour)(bar)}  ${fg(C.violet)(clip(c.domain, Math.max(8, width - 14)))}`,
        height: 1,
      }),
    )

    // The URL is never shortened. Truncating it with an ellipsis produced links
    // that looked complete, got copied, and 404ed — so it wraps across as many
    // lines as it needs instead.
    wrap(c.pageUrl, width).forEach((line, i) => {
      info.add(
        new TextRenderable(this.ctx, {
          id: `u-${id}-${i}`,
          content: t`${fg(i === 0 ? C.dim : C.faint)(line)}`,
          height: 1,
        }),
      )
    })

    info.add(
      new TextRenderable(this.ctx, { id: `r-${id}`, content: t`${fg(C.faint)(clip(c.reason, width))}`, height: 1 }),
    )

    card.add(info)
    this.matchesBox.add(card, insertAt)
  }

  reset(): void {
    this.clearResults()
    if (!this.heroMounted) {
      this.root.remove(this.compact)
      this.root.add(this.logo.root, 0)
      this.heroMounted = true
    }
    this.logo.reset()
    this.root.title = " FCID · FORENSIC CONTEXTUAL IMAGE DETECTIVE "
    this.root.titleColor = C.dim
    this.setBusy(false)
    this.setEngineReports([])
    this.setStatus("Enter a photo, then press Start (or Enter).", C.faint)
    this.photoInput.focus()
  }

  destroy(): void {
    this.logo.destroy()
  }
}

function clip(s: string, n: number): string {
  const clean = s.replace(/\s+/g, " ").trim()
  return clean.length > n ? clean.slice(0, n - 1) + "…" : clean
}

/**
 * Break a string into lines of at most `width`, losing nothing.
 *
 * Used for URLs, which must stay copy-pasteable in full. Breaks are preferred at
 * `/`, `?`, `&` and `-` so a wrapped link still reads as a path, but a run with
 * no break point is cut hard rather than allowed to overflow.
 */
export function wrap(text: string, width: number): string[] {
  const limit = Math.max(8, width)
  const out: string[] = []
  let rest = text.trim()

  while (rest.length > limit) {
    const window = rest.slice(0, limit)
    // Look for a separator in the last third, so we do not break at the scheme.
    const at = Math.max(
      window.lastIndexOf("/"),
      window.lastIndexOf("?"),
      window.lastIndexOf("&"),
      window.lastIndexOf("-"),
    )
    const cut = at > limit * 0.5 ? at + 1 : limit
    out.push(rest.slice(0, cut))
    rest = rest.slice(cut)
  }

  if (rest.length || !out.length) out.push(rest)
  return out
}
