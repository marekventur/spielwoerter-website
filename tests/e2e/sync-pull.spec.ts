/** Edits made directly in the list repo reach the words table without a push (lib/sync.ts). */
import { test, expect } from "@playwright/test";
import Database from "better-sqlite3";
import { execFileSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { initSchema } from "../../lib/schema";
import { MIN_ACCEPTED, syncLists } from "../../lib/sync";

const OLD = "a".repeat(40);
const NEW = "b".repeat(40);
const realFetch = globalThis.fetch;
const realEnv = process.env.NODE_ENV;

const entry = (word: string) =>
  JSON.stringify({ word, description: null, base: null, source: null, verified_by: null });
const FILLER = Array.from({ length: MIN_ACCEPTED }, (_, i) => entry(`wort${i}`)).join("\n");

/** Serves the list repo at `commit`; returns the URLs requested. */
function stubGitHub(opts: {
  commit: string;
  accepted: string;
  rejected?: string;
  rejectedLine?: string;
  failOn?: string;
}) {
  const urls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    urls.push(url);
    if (opts.failOn && url.includes(opts.failOn)) return new Response("", { status: 500 });
    if (url.includes("api.github.com")) return new Response(opts.commit);
    if (url.includes("wordlist_accepted")) return new Response(`${FILLER}\n${entry(opts.accepted)}\n`);
    if (url.includes("wordlist_rejected") && opts.rejectedLine) return new Response(opts.rejectedLine);
    if (url.includes("wordlist_rejected") && opts.rejected) return new Response(entry(opts.rejected));
    return new Response("");
  }) as typeof fetch;
  return urls;
}

function newDb() {
  const db = new Database(":memory:");
  initSchema(db);
  db.prepare("INSERT INTO words (word, in_list) VALUES ('altwort', 'accepted')").run();
  db.prepare("INSERT INTO list_version (id, ref) VALUES (1, ?)").run(OLD);
  return db;
}
const listOf = (db: Database.Database, word: string) =>
  (db.prepare("SELECT in_list FROM words WHERE word = ?").get(word) as { in_list: string } | undefined)
    ?.in_list;
const version = (db: Database.Database) =>
  (db.prepare("SELECT ref FROM list_version").get() as { ref: string }).ref;

function approve(db: Database.Database, word: string, action: string, payload?: Record<string, string>) {
  db.prepare("INSERT INTO users (id, email) VALUES (99, 'push@test.example')").run();
  db.prepare(
    "INSERT INTO suggestions (user_id, word, action, payload, status) VALUES (99, ?, ?, ?, 'moderator_approved')"
  ).run(word, action, payload ? JSON.stringify(payload) : null);
}

/** Runs `fn` with github.com redirected to a local list repo holding `accepted` and `rejected`. */
async function withListRepo(accepted: string, rejected: string, fn: (head: () => string) => Promise<void>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sync-pull-test-"));
  const origin = path.join(dir, "test", "none.git");
  const git = (...args: string[]) => execFileSync("git", args, { stdio: "pipe" }).toString().trim();
  const gitConfig = {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `url.file://${dir}/.insteadOf`,
    GIT_CONFIG_VALUE_0: "https://x-access-token:token@github.com/",
  };
  try {
    git("init", "-q", "-b", "main", origin);
    fs.writeFileSync(path.join(origin, "wordlist_accepted.jsonl"), `${FILLER}\n${entry(accepted)}\n`);
    fs.writeFileSync(path.join(origin, "wordlist_uncertain.jsonl"), "\n");
    fs.writeFileSync(path.join(origin, "wordlist_rejected.jsonl"), `${entry(rejected)}\n`);
    git("-C", origin, "add", ".");
    git("-C", origin, "-c", "user.name=t", "-c", "user.email=t@test.example", "commit", "-qm", "lists");
    Object.assign(process.env, gitConfig);
    await fn(() => git("-C", origin, "rev-parse", "main"));
  } finally {
    for (const key of Object.keys(gitConfig)) delete process.env[key];
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Runs a sync and reports how often the digest sender was called. */
async function sync(db: Database.Database) {
  let digests = 0;
  const result = await syncLists(db, "test/none", "token", async () => {
    digests++;
  });
  return { ...result, digests };
}

// The sync only runs in production. GitHub is stubbed in every test here, and
// the one test that reaches git redirects github.com to a local repo.
test.beforeEach(() => {
  process.env.NODE_ENV = "production";
});

test.afterEach(() => {
  globalThis.fetch = realFetch;
  process.env.NODE_ENV = realEnv;
});

test("nothing pushed, list changed: pulls exactly that commit, once", async () => {
  const db = newDb();
  const urls = stubGitHub({ commit: NEW, accepted: "neuwort", rejected: "altwort" });

  expect(await sync(db)).toEqual({ pushed: 0, digests: 1 });
  expect(listOf(db, "neuwort")).toBe("accepted");
  expect(listOf(db, "altwort")).toBe("rejected");
  expect(version(db)).toBe(NEW);
  expect(urls.filter((u) => u.includes(`/test/none/${NEW}/wordlist_`))).toHaveLength(3);

  urls.length = 0;
  await sync(db);
  expect(urls).toEqual(["https://api.github.com/repos/test/none/commits/main"]);
});

test("a failed pull keeps the old words, still sends digests, and is retried", async () => {
  const db = newDb();
  stubGitHub({ commit: NEW, accepted: "neuwort", failOn: "wordlist_rejected" });
  expect((await sync(db)).digests).toBe(1);
  expect(listOf(db, "altwort")).toBe("accepted");
  expect(version(db)).toBe(OLD);

  stubGitHub({ commit: NEW, accepted: "neuwort" });
  await sync(db);
  expect(listOf(db, "neuwort")).toBe("accepted");
});

test("a failed push skips the pull and leaves the approved change waiting", async () => {
  const db = newDb();
  approve(db, "altwort", "remove");
  // As delete_word in the MCP server does: the change is on the site before the push.
  db.prepare("UPDATE words SET in_list = 'rejected' WHERE word = 'altwort'").run();
  const urls = stubGitHub({ commit: NEW, accepted: "altwort", failOn: "/main/wordlist_" });

  // The failing download stops syncPush before git.
  await expect(sync(db)).rejects.toThrow(/Failed to fetch/);
  expect(listOf(db, "altwort")).toBe("rejected");
  expect(urls.some((u) => u.includes("api.github.com"))).toBe(false);
  expect(db.prepare("SELECT synced_at FROM suggestions").get()).toEqual({ synced_at: null });
});

test("an approved change that a direct edit already made is marked synced without a commit", async () => {
  const db = newDb();
  approve(db, "altwort", "remove");
  stubGitHub({ commit: NEW, accepted: "neuwort", rejected: "altwort" });
  await withListRepo("neuwort", "altwort", async (head) => {
    const before = head();
    expect(await sync(db)).toEqual({ pushed: 1, digests: 1 });
    expect(head()).toBe(before);
  });
  expect(db.prepare("SELECT synced_at FROM suggestions").get()).not.toEqual({ synced_at: null });
  expect(listOf(db, "altwort")).toBe("rejected");
  expect(version(db)).toBe(NEW);
});

test("an approved description change for a word no longer listed is logged by name", async () => {
  const db = newDb();
  approve(db, "wegwort", "change_description", { description: "neu" });
  stubGitHub({ commit: NEW, accepted: "neuwort", rejected: "altwort" });
  const warnings: string[] = [];
  const realWarn = console.warn;
  console.warn = (msg: string) => void warnings.push(msg);
  try {
    await withListRepo("neuwort", "altwort", async () => {
      expect(await sync(db)).toEqual({ pushed: 1, digests: 1 });
    });
  } finally {
    console.warn = realWarn;
  }
  expect(warnings).toEqual([expect.stringContaining('"wegwort" dropped')]);
  expect(listOf(db, "neuwort")).toBe("accepted");
});

test("a hand-written line without the optional fields does not block the pull", async () => {
  const db = newDb();
  stubGitHub({ commit: NEW, accepted: "neuwort", rejectedLine: '{"word":"kurzwort"}' });
  await sync(db);
  expect(listOf(db, "kurzwort")).toBe("rejected");
  expect(version(db)).toBe(NEW);
});

test("outside production nothing is pulled", async () => {
  process.env.NODE_ENV = "development";
  const db = newDb();
  const urls = stubGitHub({ commit: NEW, accepted: "neuwort" });
  expect(await sync(db)).toEqual({ pushed: 0, digests: 1 });
  expect(urls).toEqual([]);
  expect(listOf(db, "altwort")).toBe("accepted");
});
