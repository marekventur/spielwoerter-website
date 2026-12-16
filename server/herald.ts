/**
 * Notifications to the site owner's phone, through Herald (end-to-end encrypted; replaced Pushover).
 *
 * Production only, like every other outward-facing job: the dev box runs with
 * the production .env, and an alert from dev would be a false alarm. Silently
 * skipped when HERALD_TOKEN / HERALD_KEY are unset. Never throws, and gives up
 * after a few seconds: an alert must not break or slow the request that
 * triggered it. HERALD_KEY is this agent's own key (`herald agent key
 * spielwoerter`), not the account key.
 */
import { Herald } from "./vendor/herald-client/index.mjs";

const TIMEOUT_MS = 5_000;

export interface Notice {
  /** One key per thing being reported: the same key updates the item instead of adding another. */
  key: string;
  title: string;
  body?: string;
  priority?: "low" | "normal" | "high" | "critical";
  group?: string;
}

let client: Herald | null | undefined;

function herald(): Herald | null {
  if (client !== undefined) return client;
  const token = process.env.HERALD_TOKEN;
  const key = process.env.HERALD_KEY;
  client =
    process.env.NODE_ENV === "production" && token && key
      ? new Herald({
          url: process.env.HERALD_URL || "https://herald.computerthings.uk",
          token,
          key,
          fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) }),
        })
      : null;
  return client;
}

export async function notify(notice: Notice): Promise<void> {
  const h = herald();
  if (!h) {
    console.log(`[herald] Skipped (not production or not configured): ${notice.title}`);
    return;
  }
  try {
    await h.post({ kind: "notice", priority: "normal", ...notice });
  } catch (err) {
    console.error("[herald] Failed:", err instanceof Error ? err.message : err);
  }
}
