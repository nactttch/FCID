import { Database } from "bun:sqlite"
import { mkdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { homedir } from "node:os"
import { cosine } from "../match/embed.ts"

/**
 * FCID's own face index.
 *
 * This is what makes FCID an engine rather than a front-end for someone else's.
 * A face-search service is, architecturally, four things: a crawler over public
 * pages, a face detector, an embedding model, and a vector index. FCID already
 * had the middle two — this is the index.
 *
 * It grows two ways:
 *
 *   1. **Passively, from every search you run.** Each search already downloads
 *      and embeds candidate images; those embeddings used to be discarded.
 *      They are now kept, so the index compounds with use.
 *   2. **Actively, by crawling** public pages you point it at (see crawler.ts).
 *
 * Queries hit this index instantly and offline, with no third party involved.
 */

export const INDEX_PATH = join(homedir(), ".cache", "fcid", "index.db")

export interface IndexedFace {
  id: number
  pageUrl: string
  imageUrl: string
  domain: string
  title: string
  /** Unit-length 512-d ArcFace embedding. */
  vector: Float32Array
  /** Perceptual hash of the source image, for exact-repost detection. */
  pHash: string
  firstSeen: number
}

export interface FaceHit {
  pageUrl: string
  imageUrl: string
  domain: string
  title: string
  pHash: string
  cosine: number
  firstSeen: number
}

export interface IndexStats {
  faces: number
  images: number
  domains: number
  newestSeen?: number
}

export class FaceIndex {
  private db: Database

  constructor(path: string = INDEX_PATH) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true })
    this.db = new Database(path, { create: true })
    this.db.run("PRAGMA journal_mode = WAL")
    this.db.run("PRAGMA synchronous = NORMAL")
    this.migrate()
  }

  private migrate(): void {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS faces (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        page_url     TEXT NOT NULL,
        image_url    TEXT NOT NULL,
        domain       TEXT NOT NULL,
        title        TEXT NOT NULL DEFAULT '',
        vector       BLOB NOT NULL,
        phash        TEXT NOT NULL DEFAULT '',
        first_seen   INTEGER NOT NULL,
        face_ordinal INTEGER NOT NULL DEFAULT 0
      )
    `)
    // Older databases predate face_ordinal; add it before indexing on it.
    this.ensureOrdinal()
    // One row per (image, face position). Re-crawling must not duplicate rows.
    this.db.run(`CREATE UNIQUE INDEX IF NOT EXISTS faces_unique ON faces (image_url, face_ordinal)`)
    this.db.run(`CREATE INDEX IF NOT EXISTS faces_domain ON faces (domain)`)
    this.db.run(`CREATE INDEX IF NOT EXISTS faces_phash ON faces (phash)`)
    // Records pages we have already fetched, so crawls resume rather than repeat.
    this.db.run(`
      CREATE TABLE IF NOT EXISTS visited (
        url        TEXT PRIMARY KEY,
        crawled_at INTEGER NOT NULL,
        faces      INTEGER NOT NULL DEFAULT 0
      )
    `)
  }

  /** Added separately so existing databases pick the column up on upgrade. */
  private ensureOrdinal(): void {
    const cols = this.db.query("PRAGMA table_info(faces)").all() as Array<{ name: string }>
    if (!cols.some((c) => c.name === "face_ordinal")) {
      this.db.run("ALTER TABLE faces ADD COLUMN face_ordinal INTEGER NOT NULL DEFAULT 0")
    }
  }

  /**
   * Store one face. Returns true when it was new.
   * Re-indexing the same image is a no-op rather than a duplicate.
   */
  add(face: Omit<IndexedFace, "id" | "firstSeen"> & { faceOrdinal?: number }): boolean {
    const buf = Buffer.from(face.vector.buffer, face.vector.byteOffset, face.vector.byteLength)
    const res = this.db.run(
      `INSERT OR IGNORE INTO faces (page_url, image_url, domain, title, vector, phash, first_seen, face_ordinal)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        face.pageUrl,
        face.imageUrl,
        face.domain,
        face.title,
        buf,
        face.pHash,
        Date.now(),
        face.faceOrdinal ?? 0,
      ],
    )
    return res.changes > 0
  }

  /**
   * Nearest-neighbour search over stored faces.
   *
   * This is a linear scan. At the scale a single user's index reaches (tens of
   * thousands of faces) that is a few milliseconds and keeps the store free of
   * an approximate-index dependency. If an index ever grows past ~1M faces,
   * this is the function to replace with an ANN structure.
   */
  search(query: Float32Array, limit = 20, minCosine = 0.28): FaceHit[] {
    const rows = this.db
      .query(`SELECT page_url, image_url, domain, title, vector, phash, first_seen FROM faces`)
      .all() as Array<{
      page_url: string
      image_url: string
      domain: string
      title: string
      vector: Buffer
      phash: string
      first_seen: number
    }>

    const hits: FaceHit[] = []
    for (const r of rows) {
      const v = new Float32Array(r.vector.buffer, r.vector.byteOffset, r.vector.byteLength / 4)
      const score = cosine(query, v)
      if (score < minCosine) continue
      hits.push({
        pageUrl: r.page_url,
        imageUrl: r.image_url,
        domain: r.domain,
        title: r.title,
        pHash: r.phash,
        cosine: score,
        firstSeen: r.first_seen,
      })
    }

    // Keep only the best face per page; one page often has many photos.
    const best = new Map<string, FaceHit>()
    for (const h of hits) {
      const prev = best.get(h.pageUrl)
      if (!prev || h.cosine > prev.cosine) best.set(h.pageUrl, h)
    }

    return [...best.values()].sort((a, b) => b.cosine - a.cosine).slice(0, limit)
  }

  hasVisited(url: string): boolean {
    return this.db.query("SELECT 1 FROM visited WHERE url = ?").get(url) !== null
  }

  markVisited(url: string, faces: number): void {
    this.db.run("INSERT OR REPLACE INTO visited (url, crawled_at, faces) VALUES (?, ?, ?)", [
      url,
      Date.now(),
      faces,
    ])
  }

  stats(): IndexStats {
    const row = this.db
      .query(
        `SELECT COUNT(*) AS faces,
                COUNT(DISTINCT image_url) AS images,
                COUNT(DISTINCT domain) AS domains,
                MAX(first_seen) AS newest
         FROM faces`,
      )
      .get() as { faces: number; images: number; domains: number; newest: number | null }
    return {
      faces: row.faces,
      images: row.images,
      domains: row.domains,
      newestSeen: row.newest ?? undefined,
    }
  }

  /**
   * Remove everything indexed from a domain or exact page.
   *
   * Any engine that indexes faces from public pages needs a way to honour a
   * removal request. This is FCID's; `fcid-forget <domain-or-url>` drives it.
   */
  forget(target: string): number {
    const res = this.db.run(`DELETE FROM faces WHERE domain = ? OR page_url = ? OR image_url = ?`, [
      target,
      target,
      target,
    ])
    this.db.run(`DELETE FROM visited WHERE url = ?`, [target])
    return res.changes
  }

  close(): void {
    this.db.close()
  }
}
