import Database from "better-sqlite3";
import { execSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { normalise } from "./normalise.js";

const GITHUB_RAW = "https://raw.githubusercontent.com";

// ── Types ────────────────────────────────────────────────────────────────────

type JsonlWord = {
  word: string;
  description: string | null;
  base: string | null;
  source: string | null;
  verified_by: string | null;
  [key: string]: unknown;
};

type PushSuggestion = {
  id: number;
  word: string;
  action: string;
  payload: string | null;
  user_id: number;
  user_email: string;
};

export type DigestUser = {
  email: string;
  approved: {
    word: string;
    action: string;
    /** True when a moderator corrected the submission before approving. */
    changed: boolean;
    /** Final (possibly corrected) description, present when changed. */
    description: string | null;
    base: string | null;
  }[];
  rejected: { word: string; action: string; comment: string | null }[];
};

// ── Helpers ──────────────────────────────────────────────────────────────────

async function fetchJsonl(url: string): Promise<JsonlWord[]> {
  // raw.githubusercontent caches per file (~5 min); a pull right after a push
  // can read mixed-freshness lists (e.g. a re-added word still in the stale
  // rejected list, which would win the INSERT OR REPLACE). Bust the CDN cache.
  const res = await fetch(`${url}?${Date.now()}`);
  // A 404 is never "empty list": a private or renamed repo answers 404 too,
  // and treating that as empty once wiped the lists (2026-10-25).
  if (!res.ok) throw new Error(`Failed to fetch ${url}: ${res.status}`);
  const text = await res.text();
  return text
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as JsonlWord);
}

/**
 * Lists below this size cannot be real: the accepted list holds ~240k words.
 * Guards both directions of the sync against a truncated or stale download.
 */
export const MIN_ACCEPTED = 100_000;

/**
 * Throws instead of letting a broken download overwrite anything: the repo
 * (syncPush) or the local words table (syncPull). `currentAccepted` is what
 * the words table holds now; a drop of more than 10% against it is refused
 * too, since legitimate removals come in hundreds, not tens of thousands.
 */
export function assertPlausibleLists(accepted: number, currentAccepted: number): void {
  if (accepted < MIN_ACCEPTED) {
    throw new Error(`Refusing to sync: accepted list has only ${accepted} words (minimum ${MIN_ACCEPTED}).`);
  }
  if (currentAccepted > 0 && accepted < currentAccepted * 0.9) {
    throw new Error(
      `Refusing to sync: accepted list shrank from ${currentAccepted} to ${accepted} words.`
    );
  }
}

const acceptedInTable = (db: Database.Database) =>
  (db.prepare("SELECT count(*) AS n FROM words WHERE in_list = 'accepted'").get() as { n: number }).n;

function toJsonl(words: JsonlWord[]): string {
  return words.map((w) => JSON.stringify(w)).join("\n") + "\n";
}

function insertSorted(list: JsonlWord[], entry: JsonlWord): JsonlWord[] {
  const result = [...list];
  const idx = result.findIndex((w) => w.word > entry.word);
  if (idx === -1) result.push(entry);
  else result.splice(idx, 0, entry);
  return result;
}


// ── syncPull ─────────────────────────────────────────────────────────────────

/** `ref` is a branch or a commit; it is stored as what the words table was built from. */
export async function syncPull(
  db: Database.Database,
  githubRepo: string,
  ref = "main"
): Promise<void> {
  const base = `${GITHUB_RAW}/${githubRepo}/${ref}`;

  console.log(`Fetching wordlists from github.com/${githubRepo}…`);

  const [accepted, uncertain, rejected] = await Promise.all([
    fetchJsonl(`${base}/wordlist_accepted.jsonl`),
    fetchJsonl(`${base}/wordlist_uncertain.jsonl`),
    fetchJsonl(`${base}/wordlist_rejected.jsonl`),
  ]);

  console.log(
    `  accepted: ${accepted.length}, uncertain: ${uncertain.length}, rejected: ${rejected.length}`
  );
  assertPlausibleLists(accepted.length, acceptedInTable(db));

  const insert = db.prepare(
    `INSERT OR REPLACE INTO words (word, description, base, source, verified_by, in_list, normalised)
     VALUES (@word, @description, @base, @source, @verified_by, @in_list, @normalised)`
  );

  const insertRejectedWord = db.prepare(
    `INSERT OR IGNORE INTO rejected_words (word, action) VALUES (?, 'remove')`
  );

  // A hand-written line may leave out optional fields; better-sqlite3 throws on
  // a missing named parameter, which would block every pull.
  const optional = { description: null, base: null, source: null, verified_by: null };
  const insertWord = (w: JsonlWord, in_list: string) =>
    insert.run({ ...optional, ...w, in_list, normalised: normalise(w.word) });

  db.transaction(() => {
    db.prepare("DELETE FROM words").run();
    // Only 'remove' rows are re-derived from the rejected wordlist below;
    // blocklist entries from rejected add/change suggestions must survive.
    db.prepare("DELETE FROM rejected_words WHERE action = 'remove'").run();

    for (const w of accepted) insertWord(w, "accepted");
    for (const w of uncertain) insertWord(w, "uncertain");
    for (const w of rejected) {
      insertWord(w, "rejected");
      insertRejectedWord.run(w.word);
    }
    db.prepare("INSERT OR REPLACE INTO list_version (id, ref) VALUES (1, ?)").run(ref);
  })();

  console.log(
    `Done. ${accepted.length + uncertain.length + rejected.length} words loaded.`
  );
}

/**
 * Pulls only when the list repo's main has a commit the words table was not
 * built from: our own push, or an edit made directly on GitHub.
 */
export async function syncPullIfChanged(
  db: Database.Database,
  githubRepo: string,
  githubToken: string
): Promise<boolean> {
  const res = await fetch(`https://api.github.com/repos/${githubRepo}/commits/main`, {
    headers: {
      Accept: "application/vnd.github.sha",
      Authorization: `Bearer ${githubToken}`,
    },
  });
  if (!res.ok) throw new Error(`Failed to read the latest list commit: ${res.status}`);
  const latest = (await res.text()).trim();
  if (!/^[0-9a-f]{40}$/.test(latest)) throw new Error("Unexpected answer for the latest list commit");

  const current = db.prepare("SELECT ref FROM list_version WHERE id = 1").get() as
    | { ref: string }
    | undefined;
  if (current?.ref === latest) return false;
  await syncPull(db, githubRepo, latest);
  return true;
}

// ── syncPush ─────────────────────────────────────────────────────────────────

export async function syncPush(
  db: Database.Database,
  githubRepo: string,
  githubToken: string,
  branch = "main",
  opts: { allowNonProduction?: boolean } = {}
): Promise<{ pushed: number; digestUsers: DigestUser[] }> {
  // Writes to the real spielwoerter repo, so it is production-only by default.
  // The dev box runs the same .env with real GitHub credentials; without this,
  // a moderator hitting /api/sync/push on dev.spielwoerter.de would commit to
  // the live wordlists. scripts/sync-push.ts opts in explicitly.
  if (process.env.NODE_ENV !== "production" && !opts.allowNonProduction) {
    console.log("[sync push] Skipped (not production).");
    return { pushed: 0, digestUsers: [] };
  }

  const unsynced = db
    .prepare(
      `SELECT s.id, s.word, s.action, s.payload, s.user_id, u.email AS user_email
       FROM suggestions s
       JOIN users u ON u.id = s.user_id
       WHERE s.status = 'moderator_approved' AND s.synced_at IS NULL`
    )
    .all() as PushSuggestion[];

  if (unsynced.length > 0) {
    console.log(`[sync push] Pushing ${unsynced.length} suggestion(s)…`);

    const base = `${GITHUB_RAW}/${githubRepo}/main`;
    let [accepted, uncertain, rejected] = await Promise.all([
      fetchJsonl(`${base}/wordlist_accepted.jsonl`),
      fetchJsonl(`${base}/wordlist_uncertain.jsonl`),
      fetchJsonl(`${base}/wordlist_rejected.jsonl`),
    ]);
    // Never commit lists built on a broken download (see assertPlausibleLists).
    assertPlausibleLists(accepted.length, acceptedInTable(db));

    // Apply changes
    for (const s of unsynced) {
      const payload = s.payload
        ? (JSON.parse(s.payload) as Record<string, string>)
        : null;

      if (s.action === "add") {
        // Re-admission of a previously removed word: drop it from the rejected
        // list (which would otherwise win on the next pull) and keep its old
        // description/base if the suggestion doesn't provide new ones.
        const prior = rejected.find((w) => w.word === s.word);
        rejected = rejected.filter((w) => w.word !== s.word);
        if (!accepted.find((w) => w.word === s.word)) {
          accepted = insertSorted(accepted, {
            word: s.word,
            description: payload?.description ?? prior?.description ?? null,
            base: payload?.base ?? prior?.base ?? null,
            source: "community",
            verified_by: "moderator",
          });
        }
      } else if (s.action === "remove") {
        const entry = accepted.find((w) => w.word === s.word);
        accepted = accepted.filter((w) => w.word !== s.word);
        uncertain = uncertain.filter((w) => w.word !== s.word);
        if (!rejected.find((w) => w.word === s.word)) {
          rejected = insertSorted(rejected, entry ?? {
            word: s.word,
            description: null,
            base: null,
            source: "community",
            verified_by: "moderator",
          });
        }
      } else if (s.action === "change_description" && payload) {
        const hasDesc = payload.description !== undefined;
        const hasBase = payload.base !== undefined;
        if (!hasDesc && !hasBase) continue;
        if (!accepted.some((w) => w.word === s.word) && !uncertain.some((w) => w.word === s.word)) {
          console.warn(`[sync push] Change to "${s.word}" dropped: not in the accepted or uncertain list.`);
          continue;
        }
        const apply = (list: JsonlWord[]): JsonlWord[] => {
          const i = list.findIndex((w) => w.word === s.word);
          if (i === -1) return list;
          const cur = list[i];
          const next: JsonlWord = { ...cur };
          if (hasDesc) {
            next.description =
              String(payload.description).trim() === ""
                ? null
                : String(payload.description).trim();
          }
          if (hasBase) {
            next.base =
              String(payload.base).trim() === ""
                ? null
                : String(payload.base).trim().toLowerCase();
          }
          const copy = [...list];
          copy[i] = next;
          return copy;
        };
        accepted = apply(accepted);
        uncertain = apply(uncertain);
      }
    }

    // Commit changed files via local git clone + push
    const cloneUrl = `https://x-access-token:${githubToken}@github.com/${githubRepo}.git`;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "spielwoerter-push-"));
    try {
      const git = (cmd: string) =>
        execSync(`git ${cmd}`, { cwd: tmpDir, stdio: "pipe" });

      git(`clone --depth 1 ${cloneUrl} .`);
      if (branch !== "main") {
        git(`checkout -b ${branch}`);
      }
      git(`config user.email "bot@spielwoerter.de"`);
      git(`config user.name "Spielwoerter Bot"`);

      fs.writeFileSync(path.join(tmpDir, "wordlist_accepted.jsonl"), toJsonl(accepted));
      fs.writeFileSync(path.join(tmpDir, "wordlist_uncertain.jsonl"), toJsonl(uncertain));
      fs.writeFileSync(path.join(tmpDir, "wordlist_rejected.jsonl"), toJsonl(rejected));

      const added = unsynced.filter((s) => s.action === "add").length;
      const removed = unsynced.filter((s) => s.action === "remove").length;
      const changed = unsynced.filter((s) => s.action === "change_description").length;
      const parts = [
        added > 0 ? `${added} added` : "",
        removed > 0 ? `${removed} removed` : "",
        changed > 0 ? `${changed} updated` : "",
      ].filter(Boolean).join(", ");
      const msg = `community: ${parts}`;
      git(`add wordlist_accepted.jsonl wordlist_uncertain.jsonl wordlist_rejected.jsonl`);
      // Nothing staged: a direct edit already made these changes (or their word is
      // gone, logged above), and an empty commit would fail. The suggestions are
      // done, so mark them synced below.
      if (git("diff --cached --name-only").toString().trim()) {
        git(`commit -m ${JSON.stringify(msg)}`);
        git(`push origin HEAD:${branch}`);
        console.log(`[sync push] Committed ${unsynced.length} change(s).`);
      } else {
        console.log(`[sync push] ${unsynced.length} change(s) left the lists as they are.`);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // Mark as synced
    const now = new Date().toISOString();
    // Status guard: an undo landing mid-push must not leave a reverted
    // suggestion marked as synced.
    const markSynced = db.prepare(
      "UPDATE suggestions SET synced_at = ? WHERE id = ? AND status = 'moderator_approved'"
    );
    db.transaction(() => {
      for (const s of unsynced) markSynced.run(now, s.id);
    })();
  } else {
    console.log("[sync push] Nothing to push.");
  }

  // Collect unnotified decided suggestions for digest
  const unnotified = db
    .prepare(
      `SELECT s.id, s.word, s.action, s.status, s.payload, u.email AS user_email,
              u.email_digest, s.moderation_comment, s.original_payload
       FROM suggestions s
       JOIN users u ON u.id = s.user_id
       WHERE s.status IN ('moderator_approved', 'moderator_rejected')
         AND s.notified_at IS NULL`
    )
    .all() as {
    id: number;
    word: string;
    action: string;
    status: string;
    payload: string | null;
    user_email: string;
    email_digest: number;
    moderation_comment: string | null;
    original_payload: string | null;
  }[];

  const byUser = new Map<string, DigestUser>();
  for (const s of unnotified) {
    // Opted out of the digest on /konto. Still selected above, so notified_at
    // is stamped and the row does not pile up in every later run.
    if (!s.email_digest) continue;
    if (!byUser.has(s.user_email)) {
      byUser.set(s.user_email, { email: s.user_email, approved: [], rejected: [] });
    }
    const u = byUser.get(s.user_email)!;
    if (s.status === "moderator_approved") {
      const changed = s.original_payload !== null;
      const payload = s.payload
        ? (JSON.parse(s.payload) as Record<string, string>)
        : null;
      u.approved.push({
        word: s.word,
        action: s.action,
        changed,
        description: changed ? (payload?.description ?? null) : null,
        base: changed ? (payload?.base ?? null) : null,
      });
    } else {
      u.rejected.push({
        word: s.word,
        action: s.action,
        comment: s.moderation_comment,
      });
    }
  }

  if (unnotified.length > 0) {
    const now = new Date().toISOString();
    const markNotified = db.prepare(
      "UPDATE suggestions SET notified_at = ? WHERE id = ?"
    );
    db.transaction(() => {
      for (const s of unnotified) markNotified.run(now, s.id);
    })();
  }

  return { pushed: unsynced.length, digestUsers: Array.from(byUser.values()) };
}

// ── Full sync ────────────────────────────────────────────────────────────────

/**
 * Push, pull, digest emails. A failed push throws before the pull, so approved
 * changes already visible on the site are not reset; they stay unsynced and are
 * retried next time. A failed pull is only logged: syncPush has already marked
 * the digests as sent, so they must still go out. Outside production there is no
 * pull, just as syncPush does nothing there; `npm run sync:pull` does it by hand.
 */
export async function syncLists(
  db: Database.Database,
  githubRepo: string,
  githubToken: string,
  sendDigests: (users: DigestUser[]) => Promise<unknown>
): Promise<{ pushed: number }> {
  const { pushed, digestUsers } = await syncPush(db, githubRepo, githubToken);
  if (process.env.NODE_ENV === "production") {
    try {
      await syncPullIfChanged(db, githubRepo, githubToken);
    } catch (err) {
      console.error("[sync pull] Error:", err instanceof Error ? err.message : err);
    }
  }
  await sendDigests(digestUsers);
  return { pushed };
}
