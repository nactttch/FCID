import { BROWSER_UA, EngineError, fetchWithTimeout } from "./engine.ts"

/**
 * Google Lens.
 *
 * Everything Google-side is reachable and works: `POST /v3/upload` with an
 * `encoded_image` part ingests the photo and 303s to a `google.com/search?…`
 * URL carrying `vsrid` / `gsessionid` / `lsessionid` — the same URL the browser
 * lands on when you use Lens by hand.
 *
 * What is *not* reachable is the result data. Every Google surface reached from
 * that URL — `udm=26` exact matches, `udm=2` images, the legacy `tbm=isch`, the
 * `gbv=1` basic-HTML mode, desktop and mobile user agents alike — returns the
 * same ~91 KB JavaScript shell with zero results in the markup, and the
 * `qfmetadata` RPC answers with an empty payload. Google renders Lens results
 * entirely client-side now. There is no server-rendered surface left to parse,
 * and the alternative — driving a headless browser through Google's bot
 * detection — is neither free nor stable nor honest about what it is doing.
 *
 * So this adapter does the half that genuinely works and stops there: it hands
 * back a ready Lens URL with the photo already uploaded. One click and the user
 * has Google's own results, without FCID pretending it parsed them.
 */

const UPLOAD_URL = "https://lens.google.com/v3/upload"
const BY_URL = "https://lens.google.com/uploadbyurl"

/**
 * Google's consent cookie. Without it European IPs are bounced to an interstitial
 * before the upload is ever processed.
 */
const CONSENT_COOKIE = "SOCS=CAISHAgBEhJnd3NfMjAyNDA5MTAtMF9SQzIaAmVuIAEaBgiA_LyyBg"

export interface LensLink {
  /** Google Lens results page, with the image already uploaded. */
  url: string
}

/** Extract the results URL from the upload response's redirect. */
function resultUrl(res: Response): string {
  const location = res.headers.get("location")
  if (!location) {
    throw new EngineError(`Google did not hand back a Lens session (HTTP ${res.status}).`)
  }
  const url = new URL(location, "https://www.google.com")
  if (!url.searchParams.get("vsrid")) {
    throw new EngineError("Google redirected without a Lens session id — the upload endpoint changed.")
  }
  return url.toString()
}

/**
 * Upload an image to Google Lens and return the URL of its results page.
 *
 * A public URL is handed to `uploadbyurl` so Google fetches it itself; anything
 * else is posted directly. Either way the bytes reach Google and no one else.
 */
export async function lensLink(
  bytes: Buffer,
  publicUrl: string | undefined,
  signal: AbortSignal,
): Promise<LensLink> {
  const headers = {
    "User-Agent": BROWSER_UA,
    "Accept-Language": "en-US,en;q=0.9",
    Cookie: CONSENT_COOKIE,
  }

  if (publicUrl) {
    const res = await fetchWithTimeout(
      `${BY_URL}?url=${encodeURIComponent(publicUrl)}&hl=en`,
      { redirect: "manual", headers },
      signal,
      "Google Lens",
      20_000,
    )
    return { url: resultUrl(res) }
  }

  const form = new FormData()
  form.append("encoded_image", new Blob([new Uint8Array(bytes)], { type: "image/jpeg" }), "image.jpg")

  const res = await fetchWithTimeout(
    `${UPLOAD_URL}?hl=en&st=${Date.now()}`,
    { method: "POST", body: form, redirect: "manual", headers },
    signal,
    "Google Lens upload",
    25_000,
  )

  return { url: resultUrl(res) }
}
