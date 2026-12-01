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
  expect((await res.json()).error).toContain("FALSCH");
  expect(count("hund") + count("falsch")).toBe(0);
});
