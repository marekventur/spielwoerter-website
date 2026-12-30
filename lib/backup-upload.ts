import fs from "fs";
import type { Bucket } from "@google-cloud/storage";
import type Database from "better-sqlite3";

const OBJECT = "app.db";

/**
 * Uploads `file`, a copy of `db`, as the backup, unless it looks like a fresh one.
 *
 * The backup runs at every start, so a server that comes up with an empty
 * database would replace the good backup at once. Size alone does not show it
 * for long: the sync pulls the word lists again, and the next copy is large. So
 * the backup carries its number of users and suggestions, which no sync brings
 * back. With less than half of either, the copy goes beside the good backup and
 * this throws. If it is right, set BACKUP_ALLOW_SMALLER=yes for one start.
 */
export async function uploadBackup(bucket: Bucket, db: Database.Database, file: string): Promise<void> {
  // Counted in `db`: opening the copy would leave -shm and -wal files beside it.
  const count = (table: string) => db.prepare(`SELECT count(*) FROM ${table}`).pluck().get() as number;
  const now: Record<string, number> = { users: count("users"), suggestions: count("suggestions") };
  const metadata = { metadata: { users: String(now.users), suggestions: String(now.suggestions) } };

  const last = bucket.file(OBJECT);
  if ((await last.exists())[0] && process.env.BACKUP_ALLOW_SMALLER !== "yes") {
    const [info] = await last.getMetadata();
    const before: Record<string, number> = {};
    for (const key of Object.keys(now)) {
      if (info.metadata?.[key] !== undefined) before[key] = Number(info.metadata[key]);
    }
    // Backups from before December 2026 have no counts.
    if (Object.keys(before).length === 0) {
      now.bytes = fs.statSync(file).size;
      before.bytes = Number(info.size);
    }
    const lost = Object.keys(before).filter((key) => now[key] < before[key] / 2);
    if (lost.length > 0) {
      await bucket.upload(file, { destination: `${OBJECT}.too-small`, metadata });
      const what = lost.map((key) => `${now[key]} ${key}, the last backup has ${before[key]}`).join("; ");
      throw new Error(`${what}: kept that one, uploaded this as ${OBJECT}.too-small`);
    }
  }

  await bucket.upload(file, { destination: OBJECT, metadata });
}
