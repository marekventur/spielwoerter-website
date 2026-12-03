/**
 * A description/base change for a word that was removed from the list is
 * refused. The sync applies such changes only to listed words, so it used to
 * be approved, shown in the change log and have no effect.
 */
import { test, expect } from "@playwright/test";
import { cleanDb, seedWords, seedUser } from "../helpers/seed";
import { loginViaApi } from "../helpers/auth";
import { getTestDb } from "../helpers/db";
import { TEST_MOD_EMAIL } from "../helpers/test-config";

test.beforeEach(() => {
  cleanDb();
  seedWords(); // "falsch" is rejected, "hund" accepted, "xyz" uncertain
});

const count = (word: string) =>
  (getTestDb().prepare("SELECT count(*) AS n FROM suggestions WHERE word = ?").get(word) as { n: number }).n;

test("single suggestion: refused for a removed word, with a hint to re-add", async ({ request }) => {
  seedUser(TEST_MOD_EMAIL, { isModerator: true });
  const headers = { Cookie: `session=${await loginViaApi(TEST_MOD_EMAIL)}` };
  const change = (word: string) =>
    request.post("/api/suggestions", { headers, data: { word, action: "change_description", payload: { description: "neu" } } });

  const refused = await change("falsch");
  expect(refused.status()).toBe(400);
  expect((await refused.json()).error).toContain("Bitte schlage es neu vor");
  expect(count("falsch")).toBe(0);

  // listed and uncertain words still take changes
  expect((await change("hund")).status()).toBe(200);
  expect((await change("xyz")).status()).toBe(200);
});

test("batch: one change on a removed word refuses the whole batch", async ({ request }) => {
  seedUser(TEST_MOD_EMAIL, { isModerator: true });
  const headers = { Cookie: `session=${await loginViaApi(TEST_MOD_EMAIL)}` };
  const res = await request.post("/api/batch", {
    headers,
    data: { changes: [
      { word: "hund", type: "change_description", payload: { description: "neu" } },
      { word: "falsch", type: "change_description", payload: { description: "neu" } },
    ] },
  });
  expect(res.status()).toBe(400);
  const error = (await res.json()).error as string;
  expect(error).toContain("FALSCH");
  // batches cannot re-add a removed word, so the hint points to the word page
  expect(error).toContain("auf seiner Wortseite");
  expect(count("hund") + count("falsch")).toBe(0);
});

test("partner API: an upsert for a removed word proposes it again instead of a lost change", async ({ request }) => {
  const res = await request.post("/api/partner/suggestions", {
    headers: { "x-api-key": "test_partner-key" },
    data: { suggestions: [
      { word: "falsch", action: "upsert", author_email: "partner-user@example.test", payload: { description: "neu" } },
      { word: "hund", action: "upsert", author_email: "partner-user@example.test", payload: { description: "neu" } },
    ] },
  });
  expect(res.status()).toBe(200);
  const actions = getTestDb()
    .prepare("SELECT word, action FROM suggestions WHERE word IN ('falsch', 'hund') ORDER BY word")
    .all();
  expect(actions).toEqual([
    { word: "falsch", action: "add" },
    { word: "hund", action: "change_description" },
  ]);
});

test("partner API: re-proposing a removed word is never auto-approved", async ({ request }) => {
  seedUser(TEST_MOD_EMAIL, { isModerator: true });
  const post = (word: string, author: string, supporters: string[]) =>
    request.post("/api/partner/suggestions", {
      headers: { "x-api-key": "test_partner-key" },
      data: { suggestions: [{ word, action: "upsert", author_email: author, supporters, payload: { description: "neu" } }] },
    });
  const status = (word: string) =>
    (getTestDb().prepare("SELECT status FROM suggestions WHERE word = ?").get(word) as { status: string }).status;

  // two supporters would normally auto-approve
  await post("falsch", "partner-user@example.test", ["a@example.test", "b@example.test"]);
  expect(status("falsch")).toBe("pending_review");

  // so would a moderator as author
  cleanDb();
  seedWords();
  seedUser(TEST_MOD_EMAIL, { isModerator: true });
  await post("falsch", TEST_MOD_EMAIL, []);
  expect(status("falsch")).toBe("pending_review");

  // an ordinary change with two supporters is still auto-approved
  await post("hund", "partner-user@example.test", ["a@example.test", "b@example.test"]);
  expect(status("hund")).toBe("moderator_approved");
});
