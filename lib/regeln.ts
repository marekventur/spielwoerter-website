import { marked } from "marked";

/**
 * /regeln renders REGELN.md from the wordlist repo — one source of truth for
 * the rules. Fetched on demand with a 15-minute in-memory cache, so an edit
 * to the file shows up soon after it is saved (moderators edit it on GitHub).
 *
 * On fetch failure the stale copy keeps serving and the next attempt waits a
 * full interval. Before the first successful fetch there is no copy to serve
 * (the page gets null); attempts are then a minute apart, so a restart during
 * a GitHub outage does not start a fetch on every page view. Page views that
 * arrive while a fetch is running share it.
 * The markdown is trusted (our own repo), so no sanitizer is needed.
 */
const TTL_MS = 15 * 60 * 1000;
const RETRY_WITHOUT_COPY_MS = 60 * 1000;

export type RegelnContent = { html: string; fetchedAt: number };

let cache: RegelnContent | null = null;
/** When the last fetch was started, successful or not. */
let lastAttempt = 0;
let inFlight: Promise<RegelnContent | null> | null = null;

export async function getRegelnHtml(): Promise<RegelnContent | null> {
  if (Date.now() - lastAttempt < (cache ? TTL_MS : RETRY_WITHOUT_COPY_MS)) return inFlight ?? cache;
  lastAttempt = Date.now();
  inFlight = fetchRegeln().finally(() => {
    inFlight = null;
  });
  return inFlight;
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
    const html = await marked.parse(markdown);
    cache = { html, fetchedAt: Date.now() };
    return cache;
  } catch (err) {
    console.error("[regeln]", err);
    return cache;
  }
}
