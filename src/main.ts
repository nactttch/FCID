import { BoxRenderable, TextRenderable, createCliRenderer, fg, t } from "@opentui/core"
import { App } from "./ui/app.ts"
import { Starfield } from "./ui/starfield.ts"
import { C, mix } from "./ui/theme.ts"
import { run } from "./core/pipeline.ts"
import type { EngineReport } from "./core/types.ts"

const renderer = await createCliRenderer({
  exitOnCtrlC: false,
  targetFps: 30,
  backgroundColor: C.bg,
})

renderer.setTerminalTitle("FCID — Forensic Contextual Image Detective")

const shell = new BoxRenderable(renderer, {
  id: "shell",
  width: "100%",
  height: "100%",
  flexDirection: "column",
  backgroundColor: C.bg,
})

const app = new App(renderer, renderer.width - 4)

const status = new TextRenderable(renderer, {
  id: "status-bar",
  content: t`${fg(C.faint)(" Tab focus · Enter run · Ctrl+R reset · Ctrl+C quit ")}`,
  height: 1,
})

shell.add(app.root)
shell.add(status)
renderer.root.add(shell)

// Result cards wrap long URLs to the available width, so that width has to
// follow the terminal rather than being fixed at launch.
renderer.on("resize", () => app.setAvailableWidth(renderer.width - 4))

// ---------------------------------------------------------------------------
// Boot sequence: starfield, then the interface fades up through it.
// ---------------------------------------------------------------------------

let introDone = false
/**
 * Tears down the boot sequence and hands control to the interface.
 *
 * Both the timed path and the skip-on-keypress path go through here, and it has
 * to be safe to call twice — otherwise skipping mid-fade leaves the starfield
 * mounted and spinning forever.
 */
let finishIntro: () => void = () => {
  introDone = true
}

/** What the boot log types out, and when. Times are ms from the start. */
const BOOT_LOG: Array<[number, string]> = [
  [120, "forensics    exif · gps · hashes · tamper signals"],
  [520, "recogniser   insightface buffalo_l · scrfd + arcface"],
  [900, "engines      yandex · bing · tineye · lens"],
  [1250, "index        local face index, sqlite"],
  [1700, "ready"],
]

/**
 * The boot sequence, in four movements.
 *
 * A drift out of the dark, an acceleration into a warp, a hard brake, and then
 * the field turns to glass while the interface rises through it. The whole thing
 * is under three seconds and any key cuts it short.
 */
async function intro(): Promise<void> {
  const stars = new Starfield(renderer, renderer.width, renderer.height)

  const log = new TextRenderable(renderer, {
    id: "boot-log",
    content: "",
    fg: C.dim,
    position: "absolute",
    left: 4,
    top: renderer.height - 3,
    zIndex: 60,
  })

  renderer.root.add(stars.root)
  renderer.root.add(log)
  app.logo.setReveal(0)
  stars.setTransparent(false)
  stars.setSpeed(0.018)
  stars.start()

  finishIntro = (): void => {
    if (introDone) return
    introDone = true
    stars.stop()
    if (stars.root.parent) renderer.root.remove(stars.root)
    if (log.parent) renderer.root.remove(log)
    stars.destroy()
    app.logo.setReveal(1)
    app.logo.start()
    app.photoInput.focus()
  }

  const DRIFT = 700 // creeping out of the dark
  const WARP = 900 // acceleration to full speed
  const BRAKE = 600 // deceleration to a standstill
  const HANDOVER = 700 // field turns to glass, interface rises through it

  const started = Date.now()
  let logged = 0

  // Everything is driven off one clock rather than a chain of sleeps, so a skip
  // mid-movement leaves nothing half-applied and the phases cannot drift apart.
  for (;;) {
    if (introDone) return
    const now = Date.now() - started

    while (logged < BOOT_LOG.length && now >= BOOT_LOG[logged]![0]) {
      log.content = t`${fg(C.faint)("▍ ")}${fg(C.cyan)(BOOT_LOG[logged]![1])}`
      logged++
    }

    if (now < DRIFT) {
      // Ease in: cubic, so it starts almost still.
      const k = now / DRIFT
      stars.setSpeed(0.018 + 0.05 * k * k * k)
    } else if (now < DRIFT + WARP) {
      const k = (now - DRIFT) / WARP
      stars.setSpeed(0.068 + 0.17 * k * k)
    } else if (now < DRIFT + WARP + BRAKE) {
      // Ease out: quartic, so the last of the motion bleeds away rather than
      // stopping dead — the stop is what makes the arrival feel deliberate.
      const k = (now - DRIFT - WARP) / BRAKE
      const decel = (1 - k) ** 4
      stars.setSpeed(0.012 + 0.226 * decel)
    } else {
      const k = Math.min(1, (now - DRIFT - WARP - BRAKE) / HANDOVER)
      stars.setTransparent(true)
      stars.setSpeed(0.012 * (1 - k))
      stars.setBrightness(1 - k)
      app.logo.setReveal(k)
      log.content = t`${fg(C.faint)("▍ ")}${fg(mix(C.cyan, C.bg, k))("ready")}`
      if (k >= 1) break
    }

    await sleep(33)
  }

  finishIntro()
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

// ---------------------------------------------------------------------------

let controller: AbortController | null = null
let running = false
const engineState = new Map<string, EngineReport>()

function setStatusLine(text: string, color: string = C.faint): void {
  status.content = t`${fg(color)(` ${text} `)}`
}

async function start(target: string, crawlSeed: string): Promise<void> {
  if (running) return
  running = true
  controller = new AbortController()
  engineState.clear()

  app.setBusy(true)
  app.clearResults()
  app.setEngineReports([])
  app.setStatus("Working…", C.dim)

  await app.enterAnalysis()

  let found = 0

  try {
    const outcome = await run(
      target,
      {
        onReportRow: (row) => app.addRow(row),
        onStatus: (text) => {
          app.setStatus(text, C.dim)
          setStatusLine(text, C.dim)
        },
        onEngineReports: (reports) => {
          for (const r of reports) engineState.set(r.engine, r)
          app.setEngineReports([...engineState.values()])
        },
        onResult: (result) => {
          found++
          void app.addResult(result)
        },
        onDeepLink: ({ engine, url }) => app.setDeepLink(engine, url),
        onModelProgress: (p) => {
          if (p.phase === "download" && p.total) {
            const pct = Math.floor((p.received / p.total) * 100)
            app.setStatus(`Downloading face models… ${pct}%  (one-time, ~170 MB)`, C.amber)
          } else if (p.phase === "extract") {
            app.setStatus("Extracting face models…", C.amber)
          }
        },
        onError: (message) => app.showError(message),
      },
      controller.signal,
      { crawlSeed: crawlSeed || undefined },
    )

    const blocked = outcome.reports.filter((r) => r.status === "blocked")

    if (!found) {
      if (blocked.length) {
        app.setStatus(blocked.map((b) => `${b.engine}: ${b.message}`).join("  |  "), C.red)
      } else {
        app.setStatus("No matches found online for this image.", C.dim)
      }
    }

    setStatusLine(
      found
        ? `Done — ${found} result${found === 1 ? "" : "s"}. Ctrl+R to run another.`
        : "Done — forensics complete, no online matches. Ctrl+R to reset.",
      found ? C.green : C.dim,
    )
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    app.showError(message)
    app.setStatus(message, C.red)
    setStatusLine("Failed. Ctrl+R to reset.", C.red)
  } finally {
    running = false
    app.setBusy(false)
  }
}

app.onStartRequested((photo, crawlSeed) => void start(photo, crawlSeed))

function reset(): void {
  controller?.abort()
  running = false
  app.reset()
  setStatusLine("Tab focus · Enter run · Ctrl+R reset · Ctrl+C quit")
}

renderer.keyInput.on("keypress", (key) => {
  if (key.ctrl && key.name === "c") {
    controller?.abort()
    app.destroy()
    renderer.destroy()
    process.exit(0)
  }
  // Any key skips the boot sequence; nobody should have to sit through it twice.
  if (!introDone) {
    finishIntro()
    return
  }
  if (key.ctrl && key.name === "r") reset()
  if (key.name === "tab") app.cycleFocus()
})

renderer.on("destroy", () => app.destroy())

void intro()
