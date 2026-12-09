import path from "path";
import fs from "fs";
import { Storage } from "@google-cloud/storage";
import { getDb } from "../lib/db.js";
import { promoteEligibleDrafts } from "../lib/promotion.js";
import { syncPull, syncPush } from "../lib/sync.js";
import { applyPermanentFailures } from "../lib/mail-limits.js";
import { fetchPermanentFailures, sendDigestEmails } from "./mailgun.js";
import { sweepUnmailedPosts } from "./topic-mail.js";

// Jobs with external side effects (GitHub push, digest emails, GCS backup) must
// only run on the production instance. A local `npm run dev` (NODE_ENV=development)
// loads the same .env credentials, so without this guard it would clobber the
// production backup and push community changes to the real repo.
const IS_PRODUCTION = process.env.NODE_ENV === "production";

let promotionJobStarted = false;

export function startPromotionJob() {
  if (promotionJobStarted) return;
  promotionJobStarted = true;

  const run = () => {
    const { toModeratorApproved, toPendingReview } = promoteEligibleDrafts(getDb());
    if (toModeratorApproved > 0) {
      console.log(
        `[promotion] ${toModeratorApproved} draft(s) → moderator_approved (moderator edits)`
      );
    }
    if (toPendingReview > 0) {
      console.log(`[promotion] ${toPendingReview} draft(s) → pending_review`);
    }
  };

  run();
  setInterval(run, 10 * 60 * 1000);
}

let syncJobStarted = false;

export function startSyncJob() {
  if (!IS_PRODUCTION) {
    console.log("[sync job] Skipped (not production).");
    return;
  }
  if (syncJobStarted) return;
  syncJobStarted = true;

  const run = async () => {
    // Independent of the GitHub sync below: retry any /diskussion post whose
    // immediate send failed. Runs even when GitHub credentials are missing.
    try {
      await sweepUnmailedPosts(getDb());
    } catch (err) {
      console.error("[diskussion] Sweep error:", err instanceof Error ? err.message : err);
    }

    // Before the digest below, so this run already skips new hard bounces.
    try {
      const added = applyPermanentFailures(getDb(), await fetchPermanentFailures());
      if (added > 0) console.log(`[mail] ${added} address(es) suppressed after permanent failures`);
    } catch (err) {
      console.error("[mail] Bounce poll error:", err instanceof Error ? err.message : err);
    }

    const githubRepo = process.env.SPIELWOERTER_GITHUB_REPO;
    const githubToken = process.env.GITHUB_TOKEN;
    if (!githubRepo || !githubToken) return;

    try {
      const { pushed, digestUsers } = await syncPush(getDb(), githubRepo, githubToken);
      if (pushed > 0) await syncPull(getDb(), githubRepo);
      await sendDigestEmails(digestUsers);
    } catch (err) {
      console.error("[sync job] Error:", err instanceof Error ? err.message : err);
    }
  };

  run();
  setInterval(run, 60 * 60 * 1000);
}

let backupJobStarted = false;

export async function startBackupJob() {
  if (!IS_PRODUCTION) {
    console.log("[backup] Skipped (not production).");
    return;
  }
  if (backupJobStarted) return;
  backupJobStarted = true;

  const run = async () => {
    const keyJson = process.env.GCP_SERVICE_ACCOUNT_KEY;
    const bucketName = process.env.GCP_BACKUP_BUCKET;
    if (!keyJson || !bucketName) return;

    try {
      // Beside the database, not in /tmp: data/ is the one directory the
      // app's user owns (0700). /tmp is world-readable, and on the server it
      // is RAM. The name is fixed, so a copy left by a run that was killed is
      // overwritten by the next run, not left for good.
      const tmpPath = path.join(path.dirname(getDb().name), ".backup-spielwoerter.db");

      try {
        // Safe snapshot of live WAL-mode DB
        await getDb().backup(tmpPath);

        const storage = new Storage({ credentials: JSON.parse(keyJson) });
        await storage.bucket(bucketName).upload(tmpPath, { destination: "app.db" });
        console.log(`[backup] Uploaded to gs://${bucketName}/app.db`);
      } finally {
        // The copy is a full copy of the data: remove it however this ended.
        fs.rmSync(tmpPath, { force: true });
      }
    } catch (err) {
      console.error("[backup] Error:", err instanceof Error ? err.message : err);
    }
  };

  await run();
  setInterval(run, 24 * 60 * 60 * 1000);
}
