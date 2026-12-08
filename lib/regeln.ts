import { documentToHtml } from "./post-markdown.js";

/**
 * /regeln renders REGELN.md from the wordlist repo — one source of truth for
 * the rules. Fetched on demand with a 15-minute in-memory cache, so an edit
 * to the file shows up soon after it is saved (moderators edit it on GitHub).
 *
 * On fetch failure the stale copy keeps serving and the next attempt waits a
 * full interval. Before the first successful fetch there is no copy to serve
 * (the page gets null); attempts are then a minute apart, so a restart during
 * a GitHub outage does not start a fetch on every page view.
 *
 * A page view never waits for GitHub when a copy exists: it gets the copy,
 * and a due refresh runs in the background (so the view that triggers a
 * refresh still sees the old text; the next one sees the new). Only views
 * with no copy at all wait, and they share the one running fetch.
 * The file can be edited by everyone with write access to that repo, and
 * /regeln shares its origin with the moderation and admin pages, so it is
 * rendered like user content: no raw HTML, only http(s)/mailto links, no
 * images (lib/post-markdown.ts).
 */
const TTL_MS = 15 * 60 * 1000;
const RETRY_WITHOUT_COPY_MS = 60 * 1000;

export type RegelnContent = { html: string; fetchedAt: number };

let cache: RegelnContent | null = null;
/** When the last fetch was started, successful or not. */
let lastAttempt = 0;
let inFlight: Promise<RegelnContent | null> | null = null;

export async function getRegelnHtml(): Promise<RegelnContent | null> {
  if (Date.now() - lastAttempt >= (cache ? TTL_MS : RETRY_WITHOUT_COPY_MS)) {
    lastAttempt = Date.now();
    // fetchRegeln never rejects (it catches and returns the copy it has), so
    // leaving this promise unawaited cannot become an unhandled rejection.
    inFlight = fetchRegeln().finally(() => {
      inFlight = null;
    });
  }
  // With a copy, answer at once and let the refresh finish in the background;
  // the next page view gets the new text. Only without any copy is there
  // something worth waiting for.
  return cache ?? inFlight;
}

async function fetchRegeln(): Promise<RegelnContent | null> {
  try {
    const repo = process.env.SPIELWOERTER_GITHUB_REPO || "marekventur/spielwoerter";
    // Query param busts the raw.githubusercontent CDN cache (see lib/sync.ts).
    const res = await fetch(
      `https://raw.githubusercontent.com/${repo}/main/REGELN.md?${Date.now()}`,
      { signal: AbortSignal.timeout(10_000) }
    );
    if (!res.ok) throw new Error(`REGELN.md fetch failed: ${res.status}`);
    const markdown = await res.text();
    const html = documentToHtml(markdown);
    cache = { html, fetchedAt: Date.now() };
    return cache;
  } catch (err) {
    console.error("[regeln]", err);
    return cache;
  }
}
