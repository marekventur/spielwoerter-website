/**
 * Notifications to the site owner's phone, through Herald (end-to-end encrypted; replaced Pushover).
 *
 * Production only, like every other outward-facing job: the dev box runs with
 * the production .env, and an alert from dev would be a false alarm. Silently
 * skipped when HERALD_TOKEN / HERALD_KEY are unset. Never throws, and gives up
 * after 5 s in all: an alert must not break or slow the request that
 * triggered it. HERALD_KEY is this agent's own key (`herald agent key
 * spielwoerter`), not the account key.
 */
import { Herald } from "./vendor/herald-client/index.mjs";

const TIMEOUT_MS = 5_000;
// The server's limits. A longer title would be refused and the alert lost, so
// it is cut here and given in full at the top of the body instead.
const TITLE_MAX = 200;
const BODY_MAX = 20_000;

export interface Notice {
  /** One key per thing being reported: the same key updates the item instead of adding another. */
  key: string;
  title: string;
  body?: string;
  priority?: "low" | "normal" | "high" | "critical";
  group?: string;
}

function fitted<T extends { title: string; body?: string }>(n: T): T {
  if (n.title.length <= TITLE_MAX) return { ...n, body: n.body?.slice(0, BODY_MAX) };
  const body = n.body ? `${n.title}\n\n${n.body}` : n.title;
  return { ...n, title: `${n.title.slice(0, TITLE_MAX - 1)}…`, body: body.slice(0, BODY_MAX) };
}

/**
 * At most TIMEOUT_MS per notification in all. The client retries a
 * rate-limited post after the server's retry_after (up to a minute), so the
 * per-request abort alone would not bound it; the race does.
 */
export async function notify(notice: Notice): Promise<void> {
  const token = process.env.HERALD_TOKEN;
  const key = process.env.HERALD_KEY;
  if (!(process.env.NODE_ENV === "production" && token && key)) {
    console.log(`[herald] Skipped (not production or not configured): ${notice.title}`);
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = AbortSignal.timeout(TIMEOUT_MS);
    // Built here, inside the try: a malformed HERALD_KEY throws in the
    // constructor, and that must be logged, not become an unhandled rejection.
    const herald = new Herald({
      url: process.env.HERALD_URL || "https://herald.computerthings.uk",
      token,
      key,
      fetch: (url: Parameters<typeof fetch>[0], init?: RequestInit) => fetch(url, { ...init, signal: deadline }),
    });
    await Promise.race([
      herald.post({ kind: "notice", priority: "normal", ...fitted(notice) }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${TIMEOUT_MS} ms`)), TIMEOUT_MS);
      }),
    ]);
  } catch (err) {
    console.error("[herald] Failed:", err instanceof Error ? err.message : err);
  } finally {
    clearTimeout(timer);
  }
}
