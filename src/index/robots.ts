/**
 * robots.txt parsing and enforcement.
 *
 * Indexing public pages is only defensible if it plays by the rules those pages
 * publish. Every crawler fetch is gated on this, and a site that disallows us is
 * skipped rather than argued with. Crawl-delay is honoured too.
 */

import { PROJECT_NAME, PROJECT_URL, VERSION } from "../core/identity.ts"

const UA_TOKEN = "fcid"

interface Rules {
  allow: string[]
  disallow: string[]
  crawlDelayMs: number
}

const EMPTY: Rules = { allow: [], disallow: [], crawlDelayMs: 0 }

export class RobotsCache {
  private cache = new Map<string, Rules>()
  /** Earliest time each origin may be hit again; reserved up-front by throttle(). */
  private nextSlot = new Map<string, number>()
  /** De-duplicates concurrent robots.txt fetches for the same origin. */
  private inflight = new Map<string, Promise<Rules>>()

  /** Fetch and parse a host's robots.txt, caching the result for the session. */
  private async rulesFor(origin: string, fetchTimeoutMs: number): Promise<Rules> {
    const hit = this.cache.get(origin)
    if (hit) return hit

    // Concurrent workers hitting a new host must share one robots.txt fetch.
    const pending = this.inflight.get(origin)
    if (pending) return pending

    const task = this.fetchRules(origin, fetchTimeoutMs).then((rules) => {
      this.cache.set(origin, rules)
      this.inflight.delete(origin)
      return rules
    })
    this.inflight.set(origin, task)
    return task
  }

  private async fetchRules(origin: string, fetchTimeoutMs: number): Promise<Rules> {
    let rules = EMPTY
    try {
      const res = await fetch(`${origin}/robots.txt`, {
        headers: { "User-Agent": crawlerUA() },
        signal: AbortSignal.timeout(fetchTimeoutMs),
      })
      // A missing robots.txt means no restrictions; a 5xx means back off entirely.
      if (res.ok) rules = parseRobots(await res.text())
      else if (res.status >= 500) rules = { allow: [], disallow: ["/"], crawlDelayMs: 0 }
    } catch {
      // Unreachable robots.txt is treated as "do not crawl": fail closed.
      rules = { allow: [], disallow: ["/"], crawlDelayMs: 0 }
    }

    return rules
  }

  async isAllowed(url: string, fetchTimeoutMs = 10_000): Promise<boolean> {
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      return false
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false

    const rules = await this.rulesFor(parsed.origin, fetchTimeoutMs)
    return pathAllowed(parsed.pathname + parsed.search, rules)
  }

  /**
   * Wait out this host's crawl-delay before the next request to it.
   *
   * The slot is reserved *before* sleeping, not after. With concurrent workers a
   * read-then-sleep-then-write would let several of them read the same timestamp
   * and all wake at once, hammering a host that asked us to slow down.
   */
  async throttle(url: string, defaultDelayMs = 1000): Promise<void> {
    let origin: string
    try {
      origin = new URL(url).origin
    } catch {
      return
    }
    const rules = this.cache.get(origin) ?? EMPTY
    const delay = Math.max(rules.crawlDelayMs, defaultDelayMs)

    const now = Date.now()
    const earliest = Math.max(now, (this.nextSlot.get(origin) ?? 0))
    this.nextSlot.set(origin, earliest + delay)

    const wait = earliest - now
    if (wait > 0) await new Promise((r) => setTimeout(r, wait))
  }
}

export function crawlerUA(): string {
  // Identifies the crawler and points at the project, as a good citizen should.
  return `Mozilla/5.0 (compatible; ${PROJECT_NAME}/${VERSION}; +${PROJECT_URL}) ${UA_TOKEN}`
}

/**
 * Parse robots.txt, keeping the record groups that apply to us: our own token
 * first, falling back to the wildcard group.
 */
export function parseRobots(text: string): Rules {
  const groups = new Map<string, Rules>()
  let current: string[] = []
  let sawDirective = false

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim()
    if (!line) continue

    const sep = line.indexOf(":")
    if (sep === -1) continue
    const field = line.slice(0, sep).trim().toLowerCase()
    const value = line.slice(sep + 1).trim()

    if (field === "user-agent") {
      // A new user-agent line after directives starts a fresh group.
      if (sawDirective) {
        current = []
        sawDirective = false
      }
      current.push(value.toLowerCase())
      if (!groups.has(value.toLowerCase())) {
        groups.set(value.toLowerCase(), { allow: [], disallow: [], crawlDelayMs: 0 })
      }
      continue
    }

    if (!current.length) continue
    sawDirective = true

    for (const agent of current) {
      const g = groups.get(agent)!
      if (field === "disallow" && value) g.disallow.push(value)
      else if (field === "allow" && value) g.allow.push(value)
      else if (field === "crawl-delay") {
        const secs = Number.parseFloat(value)
        if (Number.isFinite(secs) && secs > 0) g.crawlDelayMs = Math.min(secs * 1000, 30_000)
      }
    }
  }

  return groups.get(UA_TOKEN) ?? groups.get("*") ?? EMPTY
}

/**
 * Apply robots.txt matching: the longest matching rule wins, and Allow beats
 * Disallow when both match at the same length.
 */
export function pathAllowed(path: string, rules: Rules): boolean {
  const longest = (patterns: string[]): number => {
    let best = -1
    for (const p of patterns) if (matches(path, p)) best = Math.max(best, p.length)
    return best
  }

  const allow = longest(rules.allow)
  const disallow = longest(rules.disallow)

  if (disallow === -1) return true
  return allow >= disallow
}

/** robots.txt wildcard matching: `*` is any run, `$` anchors the end. */
function matches(path: string, pattern: string): boolean {
  if (!pattern) return false
  const anchored = pattern.endsWith("$")
  const body = anchored ? pattern.slice(0, -1) : pattern

  const rx =
    "^" +
    body
      .split("*")
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*") +
    (anchored ? "$" : "")

  try {
    return new RegExp(rx).test(path)
  } catch {
    return false
  }
}
