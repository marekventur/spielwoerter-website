import { marked } from "marked";

/**
 * /regeln renders REGELN.md from the wordlist repo — one source of truth for
 * the rules. Fetched on demand with a 15-minute in-memory cache, so an edit
 * to the file shows up soon after it is saved (moderators edit it on GitHub).
 * On fetch failure the stale copy keeps serving (null only before the first
 * successful fetch), and the next attempt waits a full interval too, so an
 * outage is not hit on every page view.
 * The markdown is trusted (our own repo), so no sanitizer is needed.
 */
const TTL_MS = 15 * 60 * 1000;

export type RegelnContent = { html: string; fetchedAt: number };

let cache: RegelnContent | null = null;
/** When the last fetch was started, successful or not. */
let lastAttempt = 0;

export async function getRegelnHtml(): Promise<RegelnContent | null> {
  if (cache && Date.now() - lastAttempt < TTL_MS) return cache;
  lastAttempt = Date.now();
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
