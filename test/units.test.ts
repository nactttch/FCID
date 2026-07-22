import { describe, expect, test } from "bun:test"
import sharp from "sharp"
import { allHashes, hamming, pHash } from "../src/forensics/hashes.ts"
import { ARCFACE_TEMPLATE, estimateSimilarity, warpFace } from "../src/match/align.ts"
import { faceConfidence, rankResults, scoreCandidate } from "../src/match/score.ts"
import { dedupe, normaliseUrl } from "../src/search/engine.ts"
import { looksLikeImage, mimeOf } from "../src/core/input.ts"
import { FaceIndex } from "../src/index/store.ts"
import { parseRobots, pathAllowed } from "../src/index/robots.ts"
import { extractImages, extractLinks, pageTitle } from "../src/index/crawler.ts"
import { candidatesFrom, type BingAction, type BingImage } from "../src/search/bing.ts"
import { faceCoverage, planCrop } from "../src/match/crop.ts"
import { classify, renderWord } from "../src/ui/ansiShadow.ts"
import { advance, spawn, type Star } from "../src/ui/starfield.ts"
import { App, wrap } from "../src/ui/app.ts"
import { estimateQuality, readJpeg } from "../src/forensics/jpeg.ts"
import { longitudeBand, readFilename } from "../src/forensics/origin.ts"
import { describePose, estimatePose, FACE_MODEL } from "../src/match/pose.ts"
import { analyseLineage } from "../src/core/lineage.ts"
import type { Candidate, ScoredCandidate } from "../src/core/types.ts"
import type { Face } from "../src/match/detect.ts"

const swatch = (hex: string, w = 256, h = 256) =>
  sharp({ create: { width: w, height: h, channels: 3, background: hex } })
    .jpeg()
    .toBuffer()

async function photoLike(seed: number): Promise<Buffer> {
  // Deterministic pseudo-photo: smooth gradients plus shapes, so pHash has real
  // low-frequency structure to work with rather than flat colour.
  const w = 256
  const h = 256
  const raw = Buffer.alloc(w * h * 3)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3
      raw[i] = (Math.sin((x + seed * 40) / 18) * 90 + 120) | 0
      raw[i + 1] = (Math.cos((y + seed * 25) / 22) * 90 + 120) | 0
      raw[i + 2] = ((x * y * (seed + 1)) / 260) % 255 | 0
    }
  }
  return sharp(raw, { raw: { width: w, height: h, channels: 3 } }).jpeg().toBuffer()
}

describe("perceptual hashing", () => {
  test("a re-encoded, resized, re-toned copy hashes to (almost) the same value", async () => {
    const original = await photoLike(1)
    const repost = await sharp(original).resize(150).jpeg({ quality: 35 }).modulate({ brightness: 0.9 }).toBuffer()

    const a = await pHash(original)
    const b = await pHash(repost)
    expect(hamming(a, b)).toBeLessThanOrEqual(8)
  })

  test("unrelated images hash far apart", async () => {
    const a = await pHash(await photoLike(2))
    const b = await pHash(await photoLike(9))
    expect(hamming(a, b)).toBeGreaterThan(12)
  })

  test("hamming is zero for identical hashes and 64 on length mismatch", () => {
    expect(hamming("abcd", "abcd")).toBe(0)
    expect(hamming("abcd", "abcdef")).toBe(64)
  })

  test("allHashes returns stable, correctly-sized digests", async () => {
    const h = await allHashes(await swatch("#4477aa"))
    expect(h.md5).toHaveLength(32)
    expect(h.sha256).toHaveLength(64)
    expect(h.pHash).toHaveLength(16)
    expect(h.aHash).toHaveLength(16)
  })
})

describe("face alignment geometry", () => {
  test("recovers a known similarity transform exactly", () => {
    const scale = 1.7
    const angle = -0.6
    const a0 = scale * Math.cos(angle)
    const b0 = scale * Math.sin(angle)
    const src = ARCFACE_TEMPLATE.map(([x, y]) => [a0 * x - b0 * y + 12, b0 * x + a0 * y - 30] as [number, number])

    const [a, b] = estimateSimilarity(src, ARCFACE_TEMPLATE)
    expect(Math.hypot(a, b)).toBeCloseTo(1 / scale, 6)
    expect(Math.atan2(b, a)).toBeCloseTo(-angle, 6)
  })

  test("identity warp preserves pixels", () => {
    const w = 32
    const data = new Uint8Array(w * w * 3)
    for (let i = 0; i < w * w; i++) {
      data[i * 3] = i % 256
      data[i * 3 + 1] = 7
      data[i * 3 + 2] = 200
    }
    const out = warpFace({ data, width: w, height: w, channels: 3 }, [1, 0, 0, 0], 4)
    expect([out[0], out[1], out[2]]).toEqual([0, 7, 200])
    expect([out[3], out[4], out[5]]).toEqual([1, 7, 200])
  })

  test("degenerate landmarks are rejected rather than producing garbage", () => {
    const flat: Array<[number, number]> = Array.from({ length: 5 }, () => [10, 10])
    expect(() => estimateSimilarity(flat, ARCFACE_TEMPLATE)).toThrow()
  })
})

describe("scoring", () => {
  const base: Candidate = {
    engine: "yandex",
    imageUrl: "https://example.com/a.jpg",
    pageUrl: "https://example.com/a",
    domain: "example.com",
    title: "A",
    rank: 0,
  }

  test("face confidence is monotonic and centred where it should be", () => {
    expect(faceConfidence(0.35)).toBeCloseTo(0.5, 3)
    expect(faceConfidence(0.8)).toBeGreaterThan(faceConfidence(0.5))
    expect(faceConfidence(0.1)).toBeLessThan(0.3)
  })

  test("an identical image outranks even a near-perfect face match", () => {
    // Worst case on both sides: a hash match at the edge of the same-image band
    // versus an essentially perfect face cosine. Identical imagery must still win.
    const weakestSamePhoto = scoreCandidate({
      candidate: base,
      candidatePHash: "00000000000000ff", // 8 bits differ — the band's boundary
      referencePHash: "0000000000000000",
      referenceHasFace: true,
      totalCandidates: 10,
    })
    const strongestFace = scoreCandidate({
      candidate: base,
      candidatePHash: "0f0f0f0f0f0f0f0f",
      referencePHash: "0000000000000000",
      faceCosine: 0.99,
      referenceHasFace: true,
      totalCandidates: 10,
    })
    expect(weakestSamePhoto.reason).toContain("Same photo")
    expect(weakestSamePhoto.score).toBeGreaterThan(strongestFace.score)
  })

  test("a low face cosine produces a low score and says so", () => {
    const r = scoreCandidate({
      candidate: base,
      candidatePHash: "ffffffffffffffff",
      referencePHash: "0000000000000000",
      faceCosine: 0.05,
      referenceHasFace: true,
      totalCandidates: 10,
    })
    expect(r.score).toBeLessThan(0.3)
    expect(r.reason).toContain("different person")
  })

  test("missing face data is reported honestly, not silently scored high", () => {
    const r = scoreCandidate({
      candidate: base,
      referencePHash: "0000000000000000",
      referenceHasFace: true,
      totalCandidates: 10,
    })
    expect(r.score).toBeLessThan(0.2)
    expect(r.breakdown.faceCosine).toBeUndefined()
  })

  test("results rank by score, then by engine rank", () => {
    const mk = (score: number, rank: number) =>
      ({ ...base, rank, score, breakdown: { rankWeight: 1 }, reason: "" }) as never
    const ranked = rankResults([mk(0.3, 1), mk(0.9, 5), mk(0.9, 2)])
    expect(ranked.map((r) => r.score)).toEqual([0.9, 0.9, 0.3])
    expect(ranked[0]!.rank).toBe(2)
  })
})

describe("search plumbing", () => {
  test("tracking parameters do not defeat de-duplication", () => {
    expect(normaliseUrl("https://A.com/x?utm_source=y&id=3")).toBe(normaliseUrl("https://a.com/x?id=3"))
  })

  test("dedupe keeps the best-ranked copy of each page", () => {
    const c = (rank: number, url: string): Candidate => ({
      engine: "e",
      imageUrl: "i",
      pageUrl: url,
      domain: "d",
      title: "t",
      rank,
    })
    const out = dedupe([c(5, "https://x.com/a"), c(1, "https://x.com/a?utm_medium=q"), c(2, "https://y.com/b")])
    expect(out).toHaveLength(2)
    expect(out[0]!.rank).toBe(1)
  })
})

describe("robots.txt compliance", () => {
  const RULES = `
User-agent: *
Disallow: /private/
Disallow: /tmp
Allow: /private/public-bio
Crawl-delay: 2

User-agent: fcid
Disallow: /nope/
`

  test("prefers our own user-agent group over the wildcard", () => {
    const r = parseRobots(RULES)
    expect(pathAllowed("/nope/x", r)).toBe(false)
    // The wildcard group's rules must NOT apply once a specific group matched.
    expect(pathAllowed("/private/secret", r)).toBe(true)
  })

  test("falls back to the wildcard group when we are not named", () => {
    const r = parseRobots("User-agent: *\nDisallow: /private/\nCrawl-delay: 2\n")
    expect(pathAllowed("/private/x", r)).toBe(false)
    expect(pathAllowed("/public/x", r)).toBe(true)
    expect(r.crawlDelayMs).toBe(2000)
  })

  test("longest match wins, and Allow beats Disallow at equal length", () => {
    const r = parseRobots("User-agent: *\nDisallow: /a/\nAllow: /a/ok\n")
    expect(pathAllowed("/a/blocked", r)).toBe(false)
    expect(pathAllowed("/a/ok/page", r)).toBe(true)
  })

  test("honours wildcards and end-anchors", () => {
    const r = parseRobots("User-agent: *\nDisallow: /*.pdf$\nDisallow: /x*/y\n")
    expect(pathAllowed("/docs/file.pdf", r)).toBe(false)
    expect(pathAllowed("/docs/file.pdf?v=1", r)).toBe(true) // $ anchors the end
    expect(pathAllowed("/xanything/y", r)).toBe(false)
  })

  test("an empty robots.txt allows everything", () => {
    expect(pathAllowed("/anything", parseRobots(""))).toBe(true)
  })
})

describe("crawler HTML extraction", () => {
  const HTML = `
    <html><head><title>  Team   Page </title>
    <meta property="og:image" content="https://cdn.example.com/og.jpg"></head>
    <body>
      <img src="/img/a.jpg"><img data-src="https://other.com/b.png">
      <img srcset="/img/c.jpg 1x, /img/c@2x.jpg 2x">
      <img src="/img/tracker.gif">
      <a href="/about">About</a><a href="https://elsewhere.org/x">Off site</a>
      <a href="/doc.pdf">PDF</a><a href="javascript:void(0)">JS</a>
    </body></html>`

  test("resolves images to absolute URLs from src, data-src, srcset and og:image", () => {
    const imgs = extractImages(HTML, "https://example.com/team")
    expect(imgs).toContain("https://example.com/img/a.jpg")
    expect(imgs).toContain("https://other.com/b.png")
    expect(imgs).toContain("https://example.com/img/c.jpg")
    expect(imgs).toContain("https://cdn.example.com/og.jpg")
    // GIFs are skipped: spacers and trackers, never usable faces.
    expect(imgs.some((u) => u.endsWith(".gif"))).toBe(false)
  })

  test("extracts page links but skips assets and javascript", () => {
    const links = extractLinks(HTML, "https://example.com/team")
    expect(links).toContain("https://example.com/about")
    expect(links).toContain("https://elsewhere.org/x")
    expect(links.some((u) => u.endsWith(".pdf"))).toBe(false)
    expect(links.some((u) => u.startsWith("javascript"))).toBe(false)
  })

  test("normalises the page title", () => {
    expect(pageTitle(HTML)).toBe("Team Page")
  })
})

describe("face index", () => {
  const unit = (vals: number[]): Float32Array => {
    const v = new Float32Array(vals)
    const n = Math.hypot(...vals) || 1
    return v.map((x) => x / n)
  }

  test("stores faces and finds the nearest by cosine", () => {
    const idx = new FaceIndex(":memory:")
    idx.add({ pageUrl: "https://a.com/1", imageUrl: "https://a.com/1.jpg", domain: "a.com", title: "A", vector: unit([1, 0, 0]), pHash: "aa" })
    idx.add({ pageUrl: "https://b.com/1", imageUrl: "https://b.com/1.jpg", domain: "b.com", title: "B", vector: unit([0, 1, 0]), pHash: "bb" })

    const hits = idx.search(unit([0.95, 0.05, 0]), 10, 0.2)
    expect(hits[0]!.domain).toBe("a.com")
    expect(hits[0]!.cosine).toBeGreaterThan(0.9)
    idx.close()
  })

  test("re-indexing the same image does not duplicate rows", () => {
    const idx = new FaceIndex(":memory:")
    const face = { pageUrl: "https://a.com/1", imageUrl: "https://a.com/1.jpg", domain: "a.com", title: "A", vector: unit([1, 0, 0]), pHash: "aa" }
    expect(idx.add(face)).toBe(true)
    expect(idx.add(face)).toBe(false) // same image, same face position
    expect(idx.stats().faces).toBe(1)

    // A second face in the same image is a distinct row, not a duplicate.
    expect(idx.add({ ...face, vector: unit([0, 1, 0]), faceOrdinal: 1 })).toBe(true)
    expect(idx.stats().faces).toBe(2)
    idx.close()
  })

  test("returns only the best face per page", () => {
    const idx = new FaceIndex(":memory:")
    idx.add({ pageUrl: "https://a.com/1", imageUrl: "https://a.com/1.jpg", domain: "a.com", title: "A", vector: unit([1, 0, 0]), pHash: "" })
    idx.add({ pageUrl: "https://a.com/1", imageUrl: "https://a.com/2.jpg", domain: "a.com", title: "A", vector: unit([0.9, 0.1, 0]), pHash: "" })
    expect(idx.search(unit([1, 0, 0]), 10, 0.2)).toHaveLength(1)
    idx.close()
  })

  test("forget() removes a domain, so removal requests can be honoured", () => {
    const idx = new FaceIndex(":memory:")
    idx.add({ pageUrl: "https://a.com/1", imageUrl: "https://a.com/1.jpg", domain: "a.com", title: "A", vector: unit([1, 0, 0]), pHash: "" })
    idx.add({ pageUrl: "https://b.com/1", imageUrl: "https://b.com/1.jpg", domain: "b.com", title: "B", vector: unit([0, 1, 0]), pHash: "" })
    expect(idx.forget("a.com")).toBe(1)
    expect(idx.stats().faces).toBe(1)
    expect(idx.search(unit([1, 0, 0]), 10, 0.2)).toHaveLength(0)
    idx.close()
  })

  test("tracks visited pages so crawls resume instead of repeating", () => {
    const idx = new FaceIndex(":memory:")
    expect(idx.hasVisited("https://a.com/1")).toBe(false)
    idx.markVisited("https://a.com/1", 3)
    expect(idx.hasVisited("https://a.com/1")).toBe(true)
    idx.close()
  })
})

describe("result ordering", () => {
  test("streamed results insert highest-confidence first", () => {
    // Mirrors RightPane's insertion rule against arrival order 0.4, 0.9, 0.1, 0.7.
    const placed: number[] = []
    for (const score of [0.4, 0.9, 0.1, 0.7]) {
      let at = placed.length
      for (let i = 0; i < placed.length; i++) {
        if (score > placed[i]!) {
          at = i
          break
        }
      }
      placed.splice(at, 0, score)
    }
    expect(placed).toEqual([0.9, 0.7, 0.4, 0.1])
  })
})

describe("input sniffing", () => {
  test("detects real image containers by magic bytes", async () => {
    const jpeg = await swatch("#123456", 8, 8)
    expect(looksLikeImage(jpeg)).toBe(true)
    expect(mimeOf(jpeg)).toBe("image/jpeg")

    const png = await sharp(jpeg).png().toBuffer()
    expect(mimeOf(png)).toBe("image/png")
  })

  test("rejects HTML error pages masquerading as images", () => {
    expect(looksLikeImage(Buffer.from("<!DOCTYPE html><html>404 not found</html>"))).toBe(false)
  })
})

describe("bing result parsing", () => {
  const action = (actionType: string, items: BingImage[]): BingAction => ({ actionType, data: { value: items } })

  test("exact-copy pages are ranked above merely similar images", () => {
    const out = candidatesFrom(
      [
        action("VisualSearch", [{ name: "similar", contentUrl: "https://a.com/i.jpg", hostPageUrl: "https://a.com/p" }]),
        action("PagesIncluding", [{ name: "exact", contentUrl: "https://b.com/i.jpg", hostPageUrl: "https://b.com/p" }]),
      ],
      0,
    )
    expect(out.map((c) => c.title)).toEqual(["exact", "similar"])
    // Rank must be dense and ordered, since dedupe() resolves collisions by it.
    expect(out.map((c) => c.rank)).toEqual([0, 1])
  })

  test("blocks we did not ask for are ignored, not mistaken for results", () => {
    const out = candidatesFrom(
      [
        action("Ads", [{ name: "advert", contentUrl: "https://ad.com/i.jpg", hostPageUrl: "https://ad.com/p" }]),
        action("RelatedSearches", [{ name: "query", contentUrl: "https://x.com/i.jpg", hostPageUrl: "https://x.com/p" }]),
      ],
      0,
    )
    expect(out).toEqual([])
  })

  test("an item with no usable image URL is dropped rather than half-built", () => {
    const out = candidatesFrom([action("PagesIncluding", [{ name: "no image", hostPageUrl: "https://c.com/p" }])], 0)
    expect(out).toEqual([])
  })

  test("the CDN mirror stands in when the origin URL is missing", () => {
    const out = candidatesFrom(
      [action("PagesIncluding", [{ cDNContentUrl: "https://cdn/i.jpg", hostPageUrl: "https://d.com/p" }])],
      0,
    )
    expect(out[0]?.imageUrl).toBe("https://cdn/i.jpg")
    expect(out[0]?.domain).toBe("d.com")
  })
})

describe("face framing", () => {
  const face = (box: [number, number, number, number]): Face => ({
    box,
    landmarks: [],
    score: 0.9,
  })

  test("the crop is centred on the face and is square", () => {
    const plan = planCrop(face([900, 400, 1100, 700]), 2000, 1400)
    expect(plan.width).toBe(plan.height)
    // Face centre is (1000, 550); the crop centre must land on it.
    expect(plan.left + plan.width / 2).toBeCloseTo(1000, 0)
    expect(plan.top + plan.height / 2).toBeCloseTo(550, 0)
  })

  test("a face near the edge slides the crop inside the frame instead of off it", () => {
    const plan = planCrop(face([0, 0, 200, 300]), 800, 600)
    expect(plan.left).toBeGreaterThanOrEqual(0)
    expect(plan.top).toBeGreaterThanOrEqual(0)
    expect(plan.left + plan.width).toBeLessThanOrEqual(800)
    expect(plan.top + plan.height).toBeLessThanOrEqual(600)
  })

  test("a face bigger than the frame shrinks the crop rather than overflowing", () => {
    const plan = planCrop(face([10, 10, 590, 590]), 600, 400)
    expect(plan.width).toBeLessThanOrEqual(400)
    expect(plan.left + plan.width).toBeLessThanOrEqual(600)
    expect(plan.top + plan.height).toBeLessThanOrEqual(400)
  })

  test("cropping raises how much of the frame the face occupies", () => {
    const f = face([900, 400, 1100, 700])
    const before = faceCoverage(f, 2000, 1400)
    const plan = planCrop(f, 2000, 1400)
    const after = faceCoverage(f, plan.width, plan.height)
    // This is the entire point of the feature; assert the gain, not just a number.
    expect(before).toBeLessThan(0.03)
    expect(after).toBeGreaterThan(before * 8)
  })
})

describe("ansi shadow wordmark", () => {
  test("every row of the laid-out word is the same width", () => {
    const w = renderWord("FCID")
    expect(w.height).toBe(6)
    expect(w.chars).toHaveLength(w.width * w.height)
    // A short row would shear the mark; the grid must be rectangular.
    expect(w.kinds).toHaveLength(w.chars.length)
  })

  test("body and shadow cells are told apart, which is the whole point", () => {
    expect(classify("\u2588")).toBe("body")
    for (const ch of "\u2557\u2554\u255d\u255a\u2551\u2550") expect(classify(ch)).toBe("shadow")
    expect(classify(" ")).toBe("empty")

    const w = renderWord("FCID")
    expect(w.kinds.filter((k) => k === "body").length).toBeGreaterThan(20)
    expect(w.kinds.filter((k) => k === "shadow").length).toBeGreaterThan(20)
  })

  test("an unknown letter leaves a gap instead of throwing", () => {
    const w = renderWord("F?D")
    expect(w.height).toBe(6)
    expect(w.kinds.some((k) => k === "body")).toBe(true)
  })

  test("letters keep their own widths rather than being padded to a grid", () => {
    // I is narrow in this face; a fixed-width layout would leave it swimming.
    expect(renderWord("I").width).toBeLessThan(renderWord("D").width)
    expect(renderWord("FCID").width).toBe(
      renderWord("F").width + renderWord("C").width + renderWord("I").width + renderWord("D").width,
    )
  })
})

describe("starfield", () => {
  test("stars that pass the camera are recycled rather than left behind", () => {
    const stars: Star[] = [{ x: 0.5, y: -0.5, z: 0.2 }]
    advance(stars, 0.5)
    // z went negative, so the star must have been respawned far away.
    expect(stars[0]!.z).toBeGreaterThan(1)
  })

  test("every spawned star starts within the flight volume", () => {
    for (let i = 0; i < 200; i++) {
      const s = spawn()
      expect(s.z).toBeGreaterThan(0)
      expect(Math.abs(s.x)).toBeLessThanOrEqual(1.3)
      expect(Math.abs(s.y)).toBeLessThanOrEqual(1.3)
    }
  })
})

describe("result card text", () => {
  test("a wrapped URL loses nothing — this is what makes links copy-pasteable", () => {
    const url = "https://www.cnnturk.com/magazin/umut-evirgen-hakkinda-4-5-yil-hapis-cezasi-istendi"
    const lines = wrap(url, 40)
    expect(lines.join("")).toBe(url)
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(40)
  })

  test("wrapping prefers path separators over hard cuts", () => {
    const lines = wrap("https://example.com/a/b/c/dddddddddddddddddddd", 24)
    expect(lines[0]!.endsWith("/")).toBe(true)
    expect(lines.join("")).toBe("https://example.com/a/b/c/dddddddddddddddddddd")
  })

  test("a run with no break point is cut rather than allowed to overflow", () => {
    const solid = "x".repeat(100)
    const lines = wrap(solid, 20)
    expect(lines.every((l) => l.length <= 20)).toBe(true)
    expect(lines.join("")).toBe(solid)
  })

  test("a short URL stays on one line", () => {
    expect(wrap("https://a.co/b", 40)).toEqual(["https://a.co/b"])
  })

  test("the card text column leaves room for the thumbnail and chrome", () => {
    expect(App.textWidthFor(120)).toBeLessThan(120 - 12)
    // Even an absurdly narrow terminal must yield a workable positive width.
    expect(App.textWidthFor(10)).toBeGreaterThan(0)
  })
})

describe("jpeg fingerprinting", () => {
  test("recovers the exact quality an encoder used", async () => {
    const src = await photoLike(3)
    for (const q of [40, 65, 85, 95]) {
      const p = readJpeg(await sharp(src).jpeg({ quality: q }).toBuffer())!
      expect(p.quality).toBe(q)
      // Deviation is the load-bearing number: it says the tables really are
      // Annex K scaled, rather than the quality being a nearest-fit guess.
      expect(p.standardDeviation).toBeLessThan(0.5)
    }
  })

  test("the signature identifies the pipeline, not the picture", async () => {
    const a = readJpeg(await sharp(await photoLike(4)).jpeg({ quality: 80 }).toBuffer())!
    const b = readJpeg(await sharp(await photoLike(5)).resize(120).jpeg({ quality: 80 }).toBuffer())!
    const c = readJpeg(await sharp(await photoLike(4)).jpeg({ quality: 81 }).toBuffer())!

    // Different images, same encoder and setting -> same signature.
    expect(a.signature).toBe(b.signature)
    // One quality step apart -> different signature.
    expect(a.signature).not.toBe(c.signature)
  })

  test("data appended after the end-of-image marker is caught", async () => {
    const clean = await sharp(await photoLike(6)).jpeg().toBuffer()
    expect(readJpeg(clean)!.trailingBytes).toBe(0)
    const tainted = Buffer.concat([clean, Buffer.from("appended payload")])
    expect(readJpeg(tainted)!.trailingBytes).toBe(16)
  })

  test("structural flags are read from the right segments", async () => {
    const src = await photoLike(7)
    expect(readJpeg(await sharp(src).jpeg({ progressive: true }).toBuffer())!.progressive).toBe(true)
    expect(readJpeg(await sharp(src).jpeg().toBuffer())!.progressive).toBe(false)
    expect(readJpeg(await sharp(src).jpeg({ chromaSubsampling: "4:4:4" }).toBuffer())!.subsampling).toBe("4:4:4")
    expect(readJpeg(await sharp(src).toColourspace("b-w").jpeg().toBuffer())!.subsampling).toBe("greyscale")
  })

  test("non-JPEG input is declined rather than misparsed", async () => {
    expect(readJpeg(await sharp(await photoLike(8)).png().toBuffer())).toBeUndefined()
    expect(readJpeg(Buffer.from("not an image at all"))).toBeUndefined()
  })

  test("custom tables are reported as custom, not as a nearest quality", () => {
    // A flat mid-range table. Annex K has a steep low-to-high-frequency ramp, so
    // no scaling of it is ever flat — which is exactly what makes it detectable.
    // (Flat *ones* would be a bad fixture: that is genuinely libjpeg at q100.)
    const { deviation } = estimateQuality([{ id: 0, values: new Array(64).fill(50) }])
    expect(deviation).toBeGreaterThan(12)
  })

  test("libjpeg at quality 100 really is a table of ones", () => {
    // Worth pinning: it is the one place the standard scaling collapses, and
    // mistaking it for a custom table would misreport the encoder.
    const { quality, deviation } = estimateQuality([{ id: 0, values: new Array(64).fill(1) }])
    expect(quality).toBe(100)
    expect(deviation).toBe(0)
  })
})

describe("filename and clock provenance", () => {
  test("platform naming conventions are recognised", () => {
    expect(readFilename("IMG-20240315-WA0001.jpg")?.label).toContain("WhatsApp")
    expect(readFilename("/home/u/PXL_20240315_101112345.jpg")?.label).toContain("Pixel")
    expect(readFilename("FB_IMG_1710500000000.jpg")?.label).toContain("Facebook")
    expect(readFilename("Screenshot_20240315-101112.png")?.label).toBe("screenshot")
    expect(readFilename("DJI_0042.JPG")?.label).toContain("DJI")
  })

  test("an unremarkable filename claims nothing", () => {
    expect(readFilename("holiday.jpg")).toBeUndefined()
    expect(readFilename("my photo 2.jpeg")).toBeUndefined()
  })

  test("a UTC offset maps to a longitude band around its meridian", () => {
    const b = longitudeBand("+03:00")!
    expect(b.hours).toBe(3)
    expect(b.meridian).toBe(45)
    expect(b.west).toBeLessThan(45)
    expect(b.east).toBeGreaterThan(45)
    expect(longitudeBand("-05:00")!.meridian).toBe(-75)
    expect(longitudeBand("+05:30")!.hours).toBeCloseTo(5.5, 5)
  })

  test("the band stays on the planet and rejects nonsense", () => {
    const far = longitudeBand("+14:00")!
    expect(far.east).toBeLessThanOrEqual(180)
    expect(longitudeBand("+99:00")).toBeUndefined()
    expect(longitudeBand("banana")).toBeUndefined()
  })
})

describe("head pose", () => {
  const RAD = Math.PI / 180

  /** Project the canonical face under a known rotation, weak perspective. */
  function project(yaw: number, pitch: number, roll: number): Array<[number, number]> {
    const [cy, sy] = [Math.cos(yaw * RAD), Math.sin(yaw * RAD)]
    const [cp, sp] = [Math.cos(pitch * RAD), Math.sin(pitch * RAD)]
    const [cr, sr] = [Math.cos(roll * RAD), Math.sin(roll * RAD)]
    const mul = (A: number[][], B: number[][]) =>
      A.map((row) => B[0]!.map((_, j) => row.reduce((s, v, k) => s + v * B[k]![j]!, 0)))
    const R = mul(
      [
        [cr, -sr, 0],
        [sr, cr, 0],
        [0, 0, 1],
      ],
      mul(
        [
          [cy, 0, sy],
          [0, 1, 0],
          [-sy, 0, cy],
        ],
        [
          [1, 0, 0],
          [0, cp, -sp],
          [0, sp, cp],
        ],
      ),
    )
    return FACE_MODEL.map(([x, y, z]) => [
      3 * (R[0]![0]! * x + R[0]![1]! * y + R[0]![2]! * z) + 300,
      3 * (R[1]![0]! * x + R[1]![1]! * y + R[1]![2]! * z) + 400,
    ])
  }

  test("recovers known rotations, including combined ones", () => {
    for (const [y, p, r] of [
      [0, 0, 0],
      [30, 0, 0],
      [-45, 0, 0],
      [0, 20, 0],
      [0, 0, 15],
      [25, -15, 10],
      [-60, 10, -20],
    ] as Array<[number, number, number]>) {
      const got = estimatePose(project(y, p, r))
      expect(got.yaw).toBeCloseTo(y, 3)
      expect(got.pitch).toBeCloseTo(p, 3)
      expect(got.roll).toBeCloseTo(r, 3)
      expect(got.residual).toBeLessThan(1e-6)
    }
  })

  test("degenerate landmarks are rejected rather than producing a confident wrong angle", () => {
    expect(() => estimatePose(Array.from({ length: 5 }, () => [10, 10] as [number, number]))).toThrow()
  })

  test("pitch inside the individual-variation band is reported as level, not as a number", () => {
    // Ten degrees of pitch cannot be told apart from a person's nose geometry,
    // so the prose must not claim it.
    expect(describePose(estimatePose(project(0, 10, 0)))).toContain("pitch level")
    expect(describePose(estimatePose(project(0, 40, 0)))).toContain("up")
  })

  test("a steep angle carries the warning about weaker matches", () => {
    expect(describePose(estimatePose(project(60, 0, 0)))).toContain("weaker face matches")
    expect(describePose(estimatePose(project(5, 0, 0)))).not.toContain("weaker")
  })
})

describe("propagation analysis", () => {
  const copy = (over: Partial<ScoredCandidate>): ScoredCandidate => ({
    engine: "bing",
    imageUrl: "https://x/i.jpg",
    pageUrl: "https://x/p",
    domain: "x.com",
    title: "t",
    rank: 0,
    score: 0.9,
    breakdown: { pHashDistance: 2, rankWeight: 1 },
    reason: "",
    ...over,
  })

  const profile = (signature: string) =>
    ({ signature, tables: [], standardDeviation: 0, progressive: false, adobe: false, jfif: true, trailingBytes: 0 }) as never

  test("lookalikes are excluded — only actual copies can be traced", () => {
    const l = analyseLineage(
      [
        copy({ jpegSignature: "aaa", breakdown: { pHashDistance: 2, rankWeight: 1 } }),
        // Same person, different photo: a face match with no hash similarity.
        copy({ jpegSignature: "bbb", breakdown: { faceCosine: 0.7, rankWeight: 1 } }),
        copy({ jpegSignature: "ccc", breakdown: { pHashDistance: 40, rankWeight: 1 } }),
      ],
      undefined,
    )
    expect(l.copies).toHaveLength(1)
  })

  test("copies sharing quantization tables are grouped into one pipeline", () => {
    const l = analyseLineage(
      [
        copy({ jpegSignature: "aaa", domain: "a.com" }),
        copy({ jpegSignature: "aaa", domain: "b.com" }),
        copy({ jpegSignature: "zzz", domain: "c.com" }),
      ],
      undefined,
    )
    // The singleton is dropped as noise; the pair is a route.
    expect(l.pipelines).toHaveLength(1)
    expect(l.pipelines[0]!.count).toBe(2)
    expect(l.pipelines[0]!.domains.sort()).toEqual(["a.com", "b.com"])
  })

  test("the earliest dated copy is the first appearance, and undated copies never win it", () => {
    const l = analyseLineage(
      [
        copy({ firstSeen: "2021-05-05", domain: "late.com" }),
        copy({ domain: "undated.com" }),
        copy({ firstSeen: "2018-01-02", domain: "early.com" }),
      ],
      undefined,
    )
    expect(l.earliest?.domain).toBe("early.com")
    expect(l.undated).toBe(1)
    expect(l.rows.some((r) => r.value.includes("2018-01-02"))).toBe(true)
  })

  test("the user's own pipeline is identified even when it is a lone copy", () => {
    const l = analyseLineage([copy({ jpegSignature: "mine", domain: "host.com" })], profile("mine"))
    expect(l.pipelines).toHaveLength(1)
    expect(l.pipelines[0]!.matchesQuery).toBe(true)
    // Matched loosely on purpose: the sentence pluralises, and the assertion is
    // about the finding being reported, not about its grammar.
    expect(l.rows.some((r) => /shares? your file's exact encoder/.test(r.value))).toBe(true)
  })

  test("a query encoder matching nothing online is stated plainly", () => {
    const l = analyseLineage(
      [copy({ jpegSignature: "aaa" }), copy({ jpegSignature: "aaa" })],
      profile("different"),
    )
    expect(l.rows.some((r) => r.value.includes("re-encoded separately"))).toBe(true)
  })

  test("no copies means no claims", () => {
    const l = analyseLineage([], profile("mine"))
    expect(l.copies).toHaveLength(0)
    expect(l.rows).toHaveLength(1)
    expect(l.rows[0]!.value).toContain("nothing to trace")
  })
})
