/**
 * `bun run crawl <url…>` — fill FCID's own face index from public pages.
 *
 * This is the ingestion half of the engine. Point it at pages whose faces you
 * want searchable, and every face found is detected, embedded and stored. The
 * crawler obeys robots.txt on every request and identifies itself honestly.
 *
 *   bun run crawl https://example.com/team
 *   bun run crawl https://example.com --pages 100 --depth 3
 *   bun run crawl --stats
 *   bun run crawl --forget example.com
 */

import { Crawler } from "./index/crawler.ts"
import { FaceIndex } from "./index/store.ts"
import { ensureModels, modelsReady } from "./match/models.ts"

const args = process.argv.slice(2)

function flag(name: string, fallback: number): number {
  const i = args.indexOf(`--${name}`)
  if (i === -1) return fallback
  const v = Number.parseInt(args[i + 1] ?? "", 10)
  // `>= 0`, not `> 0`: `--depth 0` means "this page only" and is a valid choice.
  return Number.isFinite(v) && v >= 0 ? v : fallback
}

const index = new FaceIndex()

if (args.includes("--stats") || args.length === 0) {
  const s = index.stats()
  console.log(`FCID index`)
  console.log(`  faces indexed : ${s.faces}`)
  console.log(`  unique images : ${s.images}`)
  console.log(`  domains       : ${s.domains}`)
  console.log(`  last updated  : ${s.newestSeen ? new Date(s.newestSeen).toLocaleString() : "never"}`)
  if (args.length === 0) {
    console.log(`\nUsage:`)
    console.log(`  bun run crawl <url…> [--pages N] [--depth N] [--workers N] [--any-host]`)
    console.log(`  bun run crawl --stats`)
    console.log(`  bun run crawl --forget <domain-or-url>`)
  }
  index.close()
  process.exit(0)
}

const forgetAt = args.indexOf("--forget")
if (forgetAt !== -1) {
  const target = args[forgetAt + 1]
  if (!target) {
    console.error("--forget needs a domain or URL")
    process.exit(1)
  }
  const removed = index.forget(target)
  console.log(`Removed ${removed} indexed face${removed === 1 ? "" : "s"} for ${target}`)
  index.close()
  process.exit(0)
}

const seeds = args.filter((a) => !a.startsWith("--") && /^https?:\/\/|\./.test(a))
if (!seeds.length) {
  console.error("Give me at least one URL to crawl.")
  process.exit(1)
}

if (!(await modelsReady())) {
  console.log("Downloading face models (~170 MB, one time)…")
  await ensureModels((p) => {
    if (p.phase === "download" && p.total) {
      process.stdout.write(`\r  ${Math.floor((p.received / p.total) * 100)}%   `)
    }
  })
  console.log("\r  models ready.   ")
}

const controller = new AbortController()
process.on("SIGINT", () => {
  console.log("\nStopping…")
  controller.abort()
})

const crawler = new Crawler(index)
const started = Date.now()
let last: { pagesVisited: number; imagesSeen: number; facesIndexed: number } | undefined

console.log(`Crawling ${seeds.length} seed${seeds.length === 1 ? "" : "s"} (robots.txt respected)…\n`)

for await (const p of crawler.crawl(
  seeds,
  {
    maxPages: flag("pages", 40),
    maxDepth: flag("depth", 2),
    concurrency: flag("workers", 8),
    sameHostOnly: !args.includes("--any-host"),
  },
  controller.signal,
)) {
  last = p
  const note = p.skipped ? `  [skipped: ${p.skipped}]` : ""
  process.stdout.write(
    `\r  pages ${p.pagesVisited}  queued ${p.pagesQueued}  images ${p.imagesSeen}  faces ${p.facesIndexed}${note}`.padEnd(
      110,
    ),
  )
}

const secs = ((Date.now() - started) / 1000).toFixed(1)
console.log(`\n\nDone in ${secs}s.`)
if (last) {
  console.log(`  visited ${last.pagesVisited} pages, saw ${last.imagesSeen} images, indexed ${last.facesIndexed} faces.`)
}
const s = index.stats()
console.log(`  index now holds ${s.faces} faces across ${s.domains} domains.`)
index.close()
