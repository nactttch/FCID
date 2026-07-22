# FCID — Forensic Contextual Image Detective

A terminal UI that takes one photo and answers two questions:

1. **What does this file know about itself?** — EXIF, GPS, camera body and serial, editing history, hashes.
2. **Where does this face live online?** — reverse image search, then a locally-computed confidence that each hit is the same person.

Free, open source, no API keys, no accounts, no paid services. Everything either runs on your machine or talks to a public endpoint that needs no credentials.

```
╭─ FCID · FORENSIC CONTEXTUAL IMAGE DETECTIVE ────────────────────────────╮
│                                                                         │
│              ███████╗ ██████╗██╗██████╗                                 │
│              ██╔════╝██╔════╝██║██╔══██╗   ← █ bodies ride a colour     │
│              █████╗  ██║     ██║██║  ██║     wave; ╗╝║═ edges stay      │
│              ██╔══╝  ██║     ██║██║  ██║     dark slate. Drifts ±2      │
│              ██║     ╚██████╗██║██████╔╝     cells, dissolves on Start. │
│              ╚═╝      ╚═════╝╚═╝╚═════╝                                 │
│                 FORENSIC · CONTEXTUAL · IMAGE · DETECTIVE               │
│ ╭─ target photo ──────────────────────────────────────────────────────╮ │
│ │ photo path  or  https://…image.jpg                                  │ │
│ ╰─────────────────────────────────────────────────────────────────────╯ │
│ ╭─ crawl this site too ───────────────────────────────────────────────╮ │
│ │ optional: a site to crawl for matches, e.g. example.com/team        │ │
│ ╰─────────────────────────────────────────────────────────────────────╯ │
│ ╭────────────╮                                                          │
│ │  ▶  START  │  ● yandex 314   ● bing 48   ⇗ google-lens   ● tineye 49  │
│ ╰────────────╯                                                          │
│ ⇗ google-lens  https://www.google.com/search?vsrid=CK2Jmdrb…&udm=26      │
│ ▍FILE                                                                   │
│   Dimensions             2000 × 1400  (2.8 MP)                          │
│ ▍SIGNALS                                                                │
│   Search framing         cropped to the single face (419px box → 512px) │
│ ▍ONLINE MATCHES                                                         │
│ ╭─ 89%  bing ─────────────────────────────────────────────────────────╮ │
│ │ ▀▀▀▀  Stream someuser music | Listen to songs                       │ │
│ │ ▀▀▀▀  ██████████░░  soundcloud.com                                  │ │
│ │ ▀▀▀▀  Face similarity 0.974 cosine — very likely the same person.   │ │
│ ╰─────────────────────────────────────────────────────────────────────╯ │
╰─────────────────────────────────────────────────────────────────────────╯
```


## Before you publish this

One thing needs changing, and it is not cosmetic. `src/core/identity.ts` holds a
placeholder repository URL:

```ts
export const PROJECT_URL = "https://github.com/nactttch/fcid"
```

That URL is sent to third parties in two places where being reachable is the point.
OpenStreetMap's Nominatim requires an identifying User-Agent with a way to contact
whoever is making the requests — a dead link is a policy violation and gets the IP
blocked. And FCID's crawler puts it in every request it makes, so an administrator
looking at their logs can click it and find out who is knocking. That is the deal that
makes a self-identifying crawler acceptable in the first place.

Both use sites import from that one file, so it is a single line to edit. While you are
there, put your name in `LICENSE`.

## Install

Needs [Bun](https://bun.sh).

```bash
bun install
bun start
```

Give it a local file (`~/Pictures/me.jpg`) or an image URL, then press **Enter** (or click **START**).

| Key | Action |
| --- | --- |
| `Enter` | Run the analysis |
| `Tab` | Move between the photo and crawl inputs |
| `Ctrl+R` | Reset and run another |
| `Ctrl+C` | Quit |
| any key | Skip the boot sequence |

The second input is optional. Put a site in it and FCID will crawl that site during
the run, embedding every face it finds and streaming any that match into the results
alongside the search-engine hits.

## How it works

Everything lives in **one pane**. The wordmark occupies it while idle; the moment a run
starts it collapses to a single line and the same column carries the forensic report and
the online matches together, newest evidence first.

**Forensics.** Runs entirely offline. `exifr` extracts EXIF, GPS, IPTC, XMP, ICC and MakerNote data; FCID adds MD5/SHA-256, three perceptual hashes (aHash, dHash, pHash implemented in `src/forensics/hashes.ts`), and a set of tamper signals — Photoshop/Instagram/AI-tool signatures, XMP edit history, C2PA content credentials, and camera body serial numbers. GPS coordinates are reverse-geocoded through OpenStreetMap's Nominatim (free, no key; FCID honours their 1 req/s policy and sends an identifying User-Agent).

**What survives metadata stripping.** Three of the analysers are built specifically for files that have been scrubbed, because those are the interesting ones:

- **Quantization tables** (`forensics/jpeg.ts`) cannot be removed — a decoder needs them. Most software scales the JPEG standard's Annex K tables by a quality factor, so running that backwards recovers both the encoder family and the exact quality setting. Cameras, Adobe and the big platforms ship their own tables, and *that mismatch is itself the signal*. Also read here: chroma subsampling, progressive scan, the Adobe APP14 marker, and any bytes appended after the end-of-image marker.
- **The embedded EXIF preview** (`forensics/embedded.ts`). Cameras write a small JPEG thumbnail; a great many editors rewrite the pixels and leave it alone. When the preview and the image disagree, the preview is a snapshot of the frame *before* the edit — and an aspect-ratio change tells you the original framing.
- **Filename and clock** (`forensics/origin.ts`). `IMG-20240315-WA0001.jpg` came through WhatsApp; `PXL_` is a Pixel; `FB_IMG_` was saved off Facebook. And EXIF's `OffsetTimeOriginal` — the camera's UTC offset — puts the photographer in a longitude band even with every GPS tag gone.

**Who is in it.** When a face is found, FCID reports apparent age and gender (InsightFace's `genderage` model — 1.3 MB, and already inside the archive we download for detection, where it was previously being extracted and thrown away) and head pose in yaw/pitch/roll.

**Two framings, searched together.** Reverse-image engines match on the *whole
frame*. Give them a full-length photo and they answer with the sofa, the wallpaper and the
shirt — the face is a few percent of the pixels and gets averaged away. So when FCID finds
**exactly one** face, it crops in on it before searching: a square box sized so the face
spans ~62% of the edge, upscaled to at least 512px. Measured on a 2000×1400 frame with a
small subject, this lifts the face from 1.6% of the pixels to 25%, and identity survives
the crop at **0.99 cosine** against the original embedding.

But cropping also *loses* something, and that matters: no page online hosts your crop, so
every exact-copy match of the photo you actually posted disappears with it. So when a crop
happens, FCID searches **both** framings and merges the results — the crop for reach into
other photos of you, the full frame for the reposts of this one. The passes run
concurrently, so it costs bandwidth rather than time. On a test image that meant 372
candidates becoming 614.

With two or more faces the whole frame is searched alone. Cropping there would silently
pick a subject on your behalf, and picking wrong is worse than searching wide. Either way
the decision is written into the report as a `Search framing` row, so you can see which
image was actually sent.

**Where it lives online.** Reverse image search, then local scoring:

- **Propagation** (`core/lineage.ts`) — how the image spread, and where your copy sits in it. See below.
- **FCID's own face index** (`src/index/`) answers first — instantly, offline, with no third party. See below.
- **A site you name** is crawled during the run, if you fill in the second input. Every face on it is detected, embedded and compared against yours as it is found; matches stream in live. robots.txt is obeyed on every request.
- **External engines** are a pluggable adapter layer (`src/search/`) running three that answer different questions:
  - **Yandex** — the strongest freely-available engine for *faces*; finds other photos of the same person. FCID reads the structured result JSON embedded in the page's `data-state` attributes rather than scraping rendered HTML. Fails over between `yandex.ru`, `yandex.com` and `yandex.com.tr`, because throttling is per-mirror and per-IP.
  - **Bing** — clean JSON, no key and no account, from three result blocks: `PagesIncluding` (pages hosting this exact image), `VisualSearch` and `PrismConsumptionFeed` (both visually similar images). The third is easy to miss and is often populated when `VisualSearch` is not, so ignoring it throws away real matches.
  - **TinEye** — exact-copy matching; finds reposts of *this specific image*, with crawl dates and the original image URL for every hit.

  All three accept a direct multipart upload, so **local files are uploaded straight to the search engine and never to a third-party image host.** None needs a key or an account.
- **Google Lens** is a link, not a result set — see [Google Lens](#google-lens-a-link-not-a-result-set) below.
- **Face matching** runs on your machine using InsightFace **buffalo_l** — SCRFD-10G for detection, ArcFace R50 for a 512-d identity embedding. Faces are aligned to ArcFace's canonical 5-point template via a least-squares similarity transform before embedding, because feeding the network a raw box crop measurably degrades the result.

## Propagation: the one idea here that is new

Everything this uses is ordinary — quantization tables, perceptual hashes, engine crawl
dates. What is unusual is applying them to *all the copies at once*.

FCID already downloads every hit it finds, because it has to face-match them. So the
quantization tables of thirty copies of the same photo are sitting in memory with nobody
reading them. Read them, and two things appear that no single-image tool can see:

**Pipelines.** Copies with byte-identical quantization tables came out of the same encoder
at the same setting. That collapses a scatter of URLs into the routes the image actually
travelled — one cluster is a platform's re-encoder, another is everyone who re-hosted the
original file untouched.

**Where your copy sits.** If your own file shares a signature with a cluster, your copy
came through that route. That is a different question from "does this image appear
online", and it is the one people usually mean when they ask where a photo came from.

Run against a stock EXIF sample image, using TinEye's crawl dates and Bing's discovery
dates:

```
▍PROPAGATION
  Copies traced        20 across 9 domains
  First appearance     2022-06-26 · tripadvisor.ca
                       https://www.tripadvisor.ca/VacationRentals-g294482-…
  Undated copies       2 — the engine that found them reports no date
  Your copy's route    4 copies online share your file's exact encoder — figma.com, …
  Pipeline 7245cc      7 copies q80 from 2026-04-17 · dell.com
  Pipeline 127572      4 copies q84 from 2024-03-27 · qatarshippingexpress.com   ← yours
  Pipeline 8679b6      4 copies q95 from 2024-04-14 · booth.pm, imgur.com
```

What it deliberately does **not** do is draw arrows. It is tempting to order copies by
quality and call the result a derivation tree, but re-encoding does not monotonically
decrease the quality *setting* — platforms routinely re-encode a low-quality source at q90
— so those arrows would be fiction. Grouping and dating are supportable; a family tree is
not.

Only true copies are traced (pHash distance ≤ 12). A different photo of the same person
says nothing about how *this* image travelled, and counting it would make the numbers lie.

## Google Lens: a link, not a result set

Every Google-side step works. `POST /v3/upload` with an `encoded_image` part ingests the
photo and 303s to a `google.com/search?…` URL carrying `vsrid` / `gsessionid` /
`lsessionid` — the same URL a browser lands on when you use Lens by hand. FCID does that,
and shows you the URL.

What is *not* reachable is the result data. This was checked properly rather than assumed:
the `udm=26` exact-matches surface, `udm=2` images, the legacy `tbm=isch`, the `gbv=1`
basic-HTML mode, desktop, Android and iPhone user agents, the legacy
`/searchbyimage/upload` endpoint, and `uploadbyurl` all return the *same* ~91 KB
JavaScript shell with zero results in the markup, and the `qfmetadata` RPC answers with an
empty payload. Google renders Lens results entirely client-side now.

So FCID does the half that genuinely works and stops there. The alternative — driving a
headless browser through Google's bot detection — is not free, not stable, and not honest
about what it is doing. The status line shows `⇗ google-lens` rather than a fake `●`,
because "here is a link" is a different outcome from "here are matches" and the UI should
not blur them.

## FCID is its own engine

A face-search service is architecturally four things: a crawler over public pages, a face detector, an embedding model, and a vector index. FCID has all four — it does not proxy anyone else's face search.

```bash
bun run crawl https://example.com/team      # index the faces on a site
bun run crawl https://example.com --pages 100 --depth 3
bun run crawl --stats                       # what do I know?
bun run crawl --forget example.com          # honour a removal request
```

The index lives in `~/.cache/fcid/index.db` (SQLite) and grows two ways:

1. **Passively, from every search you run.** Each search already downloads and embeds candidate images. Those embeddings used to be thrown away; they are now kept, so the index compounds with use.
2. **Actively, by crawling** public pages you point it at.

Queries run a cosine nearest-neighbour scan over stored embeddings. That is a linear scan — at the scale one user's index reaches (tens of thousands of faces) it takes milliseconds and avoids an approximate-index dependency. Past ~1M faces, `FaceIndex.search` is the one function to replace.

Verified: a portrait crawled from a page, then rotated 7°, resized, brightened, desaturated and recompressed at JPEG quality 40, is recognised from the index at **cosine 0.950** — and a 120px copy matches the 250px copy at **0.931**, i.e. different files, same person, correctly linked.

### Why this is legitimate

The same basis every search engine stands on, and the same one FaceCheck.id cites ("public, readily available web pages"):

- **Only public pages.** No logins, no tokens, no private data.
- **robots.txt is obeyed on every request** (`src/index/robots.ts`), including `Crawl-delay`, wildcard and `$` patterns, and correct group precedence. An unreachable robots.txt fails *closed*.
- **The crawler identifies itself honestly** and never pretends to be a browser.
- **Removal is supported** — `bun run crawl --forget <domain-or-url>` deletes everything indexed from it.
- **Not for consequential decisions.** Do not use FCID for employment, credit, insurance, tenant screening, or any other decision about a person. It is not a consumer reporting agency and its output is a similarity measurement, not an identification.

### Crawling speed, and why social media is not on the menu

The crawler runs pages in parallel (`--workers`, default 8) with images embedded in parallel within each page, while still enforcing per-host `Crawl-delay`. Point it at many sites at once and it fans out across them:

```bash
bun run crawl https://a.com/team https://b.org/people https://c.net/staff --workers 12
```

**The major social platforms cannot be crawled by anyone but their named partners.** This is not a technical limit that a better algorithm gets around — it is what their servers publish. Checked directly:

| Site | `robots.txt` for a crawler like ours |
| --- | --- |
| instagram.com | `Disallow: /` — all crawlers blocked |
| reddit.com | `Disallow: /` — all crawlers blocked |
| facebook.com | Allowlist-only: no wildcard group, so everyone unnamed is blocked |
| linkedin.com | Allowlist-only |
| pinterest.com | Allowlist-only |
| x.com | No robots.txt served to us at all |
| tiktok.com | Wildcard group exists, 16 disallow rules |

On top of that they are login-gated and bot-protected. There is no algorithm that changes what a server will hand you.

**The good news:** reach into those platforms is exactly what the external engines are for. Yandex has crawl history and agreements FCID will never have, which is why its results surface Pinterest, VK and profile pages. So FCID uses Yandex and TinEye for reach, and its own index for everything it can legally crawl and for instant offline recall.

**On "results in seconds":** crawling and searching are different jobs. Crawling is slow and happens beforehand; *searching* the built index is already instant — a cosine scan over stored embeddings measured in milliseconds. That part is done.

### What it is not

FaceCheck and PimEyes have years of crawling and billions of indexed faces. A local index starts empty and holds what you teach it. FCID will not match them on recall, and pretending otherwise would be dishonest. What it gives you instead: an index that is yours, runs offline, costs nothing, and answers questions no one else gets to see.

## The percentage is a measurement, not a guess

FCID reports two genuinely different findings and refuses to blur them together:

| Finding | Signal | Meaning |
| --- | --- | --- |
| **"Same photo."** | pHash distance ≤ 8/64 | Your image, reposted. Near-certain. |
| **"Same person."** | ArcFace cosine similarity | A *different* photo of what looks like you. A measurement with real error bars. |

Every result card shows the numbers that produced its score. Measured behaviour of the face pipeline:

- Same face through crop + 8° rotation + downscale + quality-35 JPEG + brightness and saturation shifts → cosine **0.958**
- Three different people, pairwise → cosine **−0.02, 0.09, −0.003**

Rough reading of the cosine: `>0.6` very likely the same person · `0.4–0.6` plausible · `0.28–0.4` weak, treat with caution · `<0.28` probably not.

## Honest limitations

**No free service indexes the whole web by face.** PimEyes and FaceCheck.ID do that and charge for it. FCID does the achievable version: a reverse image engine finds candidate pages, and FCID measures the face similarity itself, locally. If your photo has never been posted anywhere a search engine crawled, nothing will come back — that is a real answer, not a failure.

**Social media: save the image and pass the file path.** Instagram posts are login-gated and mirror sites like imginn.com sit behind a Cloudflare browser challenge. FCID does not try to defeat either. Since local files are uploaded to the search engines directly, saving a photo and giving FCID its path works fully.

**Dedicated face-search services cannot be integrated.** FaceCheck.id, PimEyes and Search4Faces are each some combination of paid, ToS-prohibited for automation, and bot-protected — FaceCheck's terms explicitly forbid scrapers and circumventing bot detection, and its API costs credits. That is precisely why FCID builds its own index instead of proxying theirs.

**Rate limiting shows up as slowness.** Yandex throttles repeat traffic by stalling the TLS handshake rather than returning an error. Every engine request has a hard timeout with backoff, so a throttled run finishes slowly and reports which engine struggled, instead of hanging. If runs start taking 40s+, you are being throttled; wait a few minutes.

**Three engines is not the whole web.** Yandex, Bing and TinEye have large but incomplete crawls. Nothing coming back means "these three engines have not indexed a copy" — not "this photo is nowhere."

**Google Lens returns a link, not matches.** Not an oversight — see [above](#google-lens-a-link-not-a-result-set).

**Scrapers rot.** Adapters parse public search pages, so they break when those pages change. That is why each engine reports health (`● ok` / `○ empty` / `✖ blocked`) in the UI — a broken adapter is visible rather than quietly looking like "no matches."

**First run downloads ~170 MB** of face models from the official InsightFace release, cached in `~/.cache/fcid/models`. It happens once, and only when you actually run a search.

## Engine notes (hard-won, easy to lose)

These took real digging and are invisible from the outside. If an adapter breaks, start here.

**Yandex upload** is *not* `images-apphost/image-download` — that endpoint answers `400 Incorrect avatar size` for every parameter combination. The working call is a multipart POST of field `upfile` to:

```
/images/search?rpt=imageview&format=json&request={"blocks":[{"block":"b-page_type_search-by-image__link"}]}
```

It returns `blocks[0].params.cbirId` plus a CDN `originalImageUrl`, which then drive the normal `cbir_page=sites` search.

**TinEye must not receive the `X-Is-API-Search` header.** Their own web app sends it, but from an outside client its mere presence — even set to `"false"` — makes `/api/v1/result_json/` reject the request with a generic `400 Try Again`. Drop the header and the identical request returns hundreds of matches. Anonymous results are also capped at 10 per page regardless of any `limit`, so FCID paginates with the returned `query_hash`.

**Bing needs two hops and one exact request shape.** `POST` a multipart body of
`imgurl=""`, `cbir=sbi` and `imageBin=<base64>` to
`/images/search?view=detailv2&iss=sbiupload&FORM=SBIHMP` with `redirect: "manual"` — the
302 *is* the payload, and following it throws away the `insightsToken` (`bcid_…`) in the
Location header. Then `POST` that token as a `knowledgeRequest` form field to
`/images/api/custom/knowledge`. Sending `knowledgeRequest` with the wrong shape gets a
generic `400 ParameterInvalidValue`.

Do **not** restrict it with `invokedSkills`. Naming skills returns a tidier response and
was the original approach here, but it also silently drops blocks Bing decided to populate
for that particular image — which is exactly how a working engine ends up reporting `○
empty`. Ask for everything and filter locally against a known list of image-bearing block
types (`PagesIncluding`, `VisualSearch`, `PrismConsumptionFeed`); the rest are ads,
shopping and related-query suggestions with no image URLs in them.

**Google's `/v3/upload` needs the `SOCS` consent cookie**, or European IPs are bounced to
an interstitial before the upload is processed. It is the only reason the Lens link works
at all from a plain HTTP client.

## Layout

```
src/
  main.ts              renderer bootstrap, key handling, state machine
  core/
    types.ts           shared contracts
    identity.ts        how FCID names itself to Nominatim and to crawled sites
    input.ts           path/URL resolution, magic-byte sniffing
    lineage.ts         propagation: pipelines, first appearance, your route
    pipeline.ts        forensics ∥ search → face match → score
  forensics/
    analyze.ts         assembles the report, emits rows progressively
    exif.ts            metadata extraction + tamper signatures
    hashes.ts          MD5/SHA-256 + aHash/dHash/pHash (separable DCT)
    jpeg.ts            quantization fingerprint, quality recovery, structure
    embedded.ts        EXIF preview vs. the actual pixels
    origin.ts          filename conventions, clock offset -> longitude band
    geo.ts             Nominatim reverse geocoding, rate-limited
  index/
    store.ts           SQLite face index: add, nearest-neighbour, forget
    crawler.ts         robots-respecting crawler, HTML → images → faces
    robots.ts          robots.txt parsing, group precedence, crawl-delay
  search/
    engine.ts          adapter interface, timeouts, retry, de-duplication
    yandex.ts          direct upload + data-state JSON extraction, mirror failover
    bing.ts            direct upload + knowledge API: exact pages ∥ similar images
    tineye.ts          direct upload, exact matches, paginated
    google.ts          Lens upload → results URL (results themselves are JS-only)
  crawl.ts             `bun run crawl` CLI
  match/
    models.ts          lazy buffalo_l download + cache
    detect.ts          SCRFD-10G face detection
    align.ts           similarity transform + bilinear warp
    embed.ts           ArcFace embeddings, cosine similarity
    attributes.ts      apparent age and gender (genderage.onnx)
    pose.ts            head pose from five landmarks, empirically calibrated
    crop.ts            single-face framing: crop in before searching
    score.ts           signal fusion, explainable reasons
  ui/
    theme.ts           palette
    app.ts             the single pane: inputs, controls, report + matches feed
    ansiShadow.ts      ANSI Shadow letterforms; body vs. edge classification
    logo.ts            wordmark painting, colour wave, drift, in-place dissolve
    starfield.ts       boot sequence: 3-D star flight, warp streaks, dissolve
    thumbnail.ts       half-block terminal image rendering
```

Thumbnails use the upper-half-block trick (`▀` with separate foreground and background per
cell, two pixels per row), so images render in any terminal without kitty or sixel support.

**The wordmark is painted by hand.** OpenTUI's bundled ASCII fonts are all outline styles
and none of them is ANSI Shadow — and ANSI Shadow is the point, because its depth comes
from *two* kinds of character: solid `█` bodies and `╗ ╝ ║ ═` edges. `ASCIIFontRenderable`
takes one colour for the whole mark, so FCID lays the glyphs out itself
(`ui/ansiShadow.ts`) and paints them cell by cell into a frame buffer, body and edge
coloured separately.

A cast-shadow layer was tried on top of that and thrown away: at any offset large enough
to read, it lands *inside* the neighbouring letter, because these glyphs sit flush against
each other. It looked like noise. The typeface already carries its shadow; the job was to
colour it, not to add another.

The dissolve corrupts the rendered grid rather than the source string. Scrambling the text
would reflow every multi-cell glyph and the mark would jump about instead of eroding where
it stands.

**Result URLs are never shortened.** An earlier version clipped them to fit and added an
ellipsis, which produced links that looked complete, got copied, and 404ed. They now wrap
across as many lines as they need, breaking at `/`, `?`, `&` or `-`, and the wrap width
follows the terminal. A test asserts that the joined lines equal the original string,
because that is the property that actually matters.

**The boot sequence is one clock, four movements** — a drift out of the dark, an
acceleration into warp, a hard brake, then the field turns to glass while the interface
rises through it. Star streaks are drawn by projecting where each star *was* a fraction of
a second ago, so they converge on the vanishing point instead of being smeared sideways;
only stars close enough to read as moving get one, which keeps the depth the parallax
bought. Any key skips the whole thing.

```bash
bun test        # 70 unit tests: hashing, alignment geometry, scoring, de-duplication,
                # robots.txt precedence, face index, Bing parsing, crop framing,
                # JPEG quality recovery, filename/clock provenance, head pose,
                # propagation grouping, wordmark layout, URL wrapping
bun run typecheck
```

## Please use this on yourself

This exists to answer "where has my face ended up online?" Running face searches against other people without their knowledge is surveillance, and in many places it is also illegal. Don't.

## Licence

MIT. Uses [OpenTUI](https://github.com/sst/opentui) (MIT), [exifr](https://github.com/MikeKovarik/exifr) (MIT), [sharp](https://github.com/lovell/sharp) (Apache-2.0), [ONNX Runtime](https://github.com/microsoft/onnxruntime) (MIT), and [InsightFace](https://github.com/deepinsight/insightface) models (non-commercial research use — check their licence before commercial deployment).
