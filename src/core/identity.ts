/**
 * How FCID identifies itself to the outside world.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 *  IF YOU FORK OR PUBLISH THIS, CHANGE `PROJECT_URL` TO YOUR OWN REPOSITORY.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * This is not cosmetic. The URL is sent to third parties in two places where
 * being reachable is the whole point:
 *
 *   - OpenStreetMap's Nominatim requires an identifying User-Agent with a way to
 *     contact whoever is making the requests. A dead link is a policy violation
 *     and gets the IP blocked.
 *   - The crawler puts it in every request it makes. A site administrator
 *     looking at their logs and wondering who FCID is should be able to click it
 *     and find out. That is the deal that makes a self-identifying crawler
 *     acceptable in the first place.
 *
 * Both use sites import from here so there is exactly one line to edit.
 */

export const PROJECT_NAME = "FCID"
export const VERSION = "0.1"

/** Where someone who sees FCID in their logs can find out what it is. */
export const PROJECT_URL = "https://github.com/nactttch/fcid"

/** User-Agent for API clients that ask for an identifying string, e.g. Nominatim. */
export function clientUA(): string {
  return `${PROJECT_NAME}/${VERSION} (open-source image forensics TUI; ${PROJECT_URL})`
}
