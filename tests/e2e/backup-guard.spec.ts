/** A server that starts with an empty database must not replace the good backup (lib/backup-upload.ts). */
import { test, expect } from "@playwright/test";
import type { Bucket } from "@google-cloud/storage";
import Database from "better-sqlite3";
import fs from "fs";
import os from "os";
import path from "path";
import { uploadBackup } from "../../lib/backup-upload";
import { initSchema } from "../../lib/schema";

type Stored = { size: number; metadata?: Record<string, string> };

/** The three calls uploadBackup makes, on a plain object. */
function fakeBucket(stored: Record<string, Stored>) {
  return {
    file: (name: string) => ({
      exists: async () => [name in stored],
      getMetadata: async () => [stored[name]],
    }),
    upload: async (file: string, opts: { destination: string; metadata: { metadata: Record<string, string> } }) => {
      stored[opts.destination] = { size: fs.statSync(file).size, metadata: opts.metadata.metadata };
    },
  } as unknown as Bucket;
}

let dir: string;
test.beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "backup-guard-test-"));
});
test.afterEach(() => {
  delete process.env.BACKUP_ALLOW_SMALLER;
  fs.rmSync(dir, { recursive: true, force: true });
});

function newDb(name: string, users: number, suggestions: number) {
  const file = path.join(dir, name);
  const db = new Database(file);
  db.pragma("journal_mode = WAL");
  initSchema(db);
  db.transaction(() => {
    for (let i = 0; i < users; i++) db.prepare("INSERT INTO users (email) VALUES (?)").run(`u${i}@test.example`);
    for (let i = 0; i < suggestions; i++) {
      db.prepare("INSERT INTO suggestions (user_id, word, action) VALUES (1, ?, 'add')").run(`vorschlag${i}`);
    }
  })();
  db.close();
  return file;
}
/** As the backup job does: a copy, uploaded and removed. Nothing may be left behind. */
async function backup(bucket: Bucket, file: string) {
  const db = new Database(file);
  const copy = path.join(dir, ".copy.db");
  try {
    await db.backup(copy);
    await uploadBackup(bucket, db, copy);
  } finally {
    fs.rmSync(copy, { force: true });
    db.close();
    expect(fs.readdirSync(dir).filter((name) => name.startsWith(".copy"))).toEqual([]);
  }
}

/** What the sync does after an empty start. */
function pullLists(file: string) {
  const db = new Database(file);
  const insert = db.prepare("INSERT INTO words (word, in_list) VALUES (?, 'accepted')");
  db.transaction(() => {
    for (let i = 0; i < 20_000; i++) insert.run(`wort${i}`);
  })();
  db.close();
}

test("empty start, lists pulled again, second backup: the good one stays", async () => {
  const stored: Record<string, Stored> = {};
  const bucket = fakeBucket(stored);
  await backup(bucket, newDb("good.db", 20, 100));
  const good = { ...stored["app.db"] };

  const fresh = newDb("fresh.db", 0, 0);
  await expect(backup(bucket, fresh)).rejects.toThrow("too-small");
  expect(stored["app.db"]).toEqual(good);

  pullLists(fresh);
  expect(fs.statSync(fresh).size).toBeGreaterThan(good.size); // size alone would let it through
  await expect(backup(bucket, fresh)).rejects.toThrow("too-small");
  expect(stored["app.db"]).toEqual(good);
  expect(stored["app.db.too-small"].metadata?.suggestions).toBe("0");

  process.env.BACKUP_ALLOW_SMALLER = "yes";
  await backup(bucket, fresh);
  expect(stored["app.db"].metadata?.suggestions).toBe("0");
});

test("losing only the users is noticed too", async () => {
  const bucket = fakeBucket({});
  await backup(bucket, newDb("good.db", 20, 100));
  await expect(backup(bucket, newDb("lost.db", 1, 100))).rejects.toThrow("2 users, the last backup has 21");
});

test("a backup without counts is compared by size, and the next one has counts", async () => {
  const stored: Record<string, Stored> = { "app.db": { size: 50_000_000 } };
  const bucket = fakeBucket(stored);
  const file = newDb("db.db", 20, 100);
  await expect(backup(bucket, file)).rejects.toThrow("bytes");
  stored["app.db"] = { size: fs.statSync(file).size };
  await backup(bucket, file);
  expect(stored["app.db"].metadata).toEqual({ users: "21", suggestions: "100" });
});
