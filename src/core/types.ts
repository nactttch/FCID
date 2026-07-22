/** Shared types across forensics, search, and match layers. */

/** A single line in the left-hand forensic report. */
export interface ReportRow {
  /** Group heading this row belongs to, e.g. "CAMERA", "LOCATION". */
  section: string
  label: string
  value: string
  /** Draws attention in the UI — used for GPS, edit markers, serial numbers. */
  notable?: boolean
}

/** Everything the offline analysers extract from the image bytes. */
export interface Forensics {
  file: {
    source: string
    bytes: number
    mime: string
    width: number
    height: number
  }
  hashes: {
    md5: string
    sha256: string
    /** 64-bit perceptual hashes as hex, for near-duplicate detection. */
    aHash: string
    dHash: string
    pHash: string
  }
  exif: Record<string, unknown>
  gps?: {
    lat: number
    lon: number
    /** Resolved via Nominatim when the network is available. */
    place?: string
    altitude?: number
  }
  camera?: {
    make?: string
    model?: string
    lens?: string
    serial?: string
    software?: string
    taken?: string
  }
  /** Human-readable signals that the image was edited, exported, or re-encoded. */
  markers: string[]
  rows: ReportRow[]
}

/** One candidate hit returned by a search engine adapter. */
export interface Candidate {
  engine: string
  /** Direct URL to the candidate image (used for thumbnail + face compare). */
  imageUrl: string
  /** The page the image was found on — this is what the user actually wants. */
  pageUrl: string
  domain: string
  title: string
  description?: string
  /** Position in the engine's own ranking; 0 is best. */
  rank: number
  /**
   * When this copy was first observed by the engine, as an ISO date.
   *
   * TinEye reports its crawl date and Bing its publication date; Yandex reports
   * nothing. Sorting on it is what separates the original from the reposts, so
   * it is carried as a real field rather than being flattened into prose.
   */
  firstSeen?: string
}

/** A candidate after we have downloaded and scored it locally. */
export interface ScoredCandidate extends Candidate {
  score: number
  breakdown: {
    /** Cosine similarity of face embeddings, -1..1. Undefined if no face found. */
    faceCosine?: number
    /** Hamming distance between pHashes, 0..64. Lower is more similar. */
    pHashDistance?: number
    rankWeight: number
  }
  /** Why this score — shown verbatim in the UI so the number is never a black box. */
  reason: string
  thumbnail?: Buffer
  /** Quantization signature of the downloaded copy; groups copies by encoder. */
  jpegSignature?: string
  /** libjpeg quality of the downloaded copy, when its tables are standard. */
  jpegQuality?: number
}

/**
 * `link` is its own outcome, not a failure: the engine worked, but it can only
 * hand back a URL for the user to open rather than results FCID can parse.
 */
export type EngineStatus = "idle" | "running" | "ok" | "empty" | "blocked" | "link"

export interface EngineReport {
  engine: string
  status: EngineStatus
  /** Populated when status is "blocked" — shown in the UI rather than swallowed. */
  message?: string
  count: number
}

/** Resolved input: FCID accepts either a local path or an http(s) URL. */
export interface ImageInput {
  kind: "file" | "url"
  /** Original string the user typed. */
  raw: string
  /** Absolute path for files; the URL itself for remote images. */
  location: string
  bytes: Buffer
  /** Public URL, when one exists. Search needs this; local files may not have one. */
  publicUrl?: string
}
