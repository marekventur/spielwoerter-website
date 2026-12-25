# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

Related: [AGENTS.md](./AGENTS.md) has a short general agent briefing; this file is the deeper reference.

## Commands

```bash
npm run dev          # Dev server (Vite HMR + Express) on http://localhost:3004
npm run typecheck    # react-router typegen && tsc -b — run after adding/renaming routes so +types/* regenerate
npm run test:e2e     # Full Playwright suite (~118 tests, ~3 min)
TEST_PORT=3014 npm run test:e2e                   # When 3005 is taken (see below)
npm run test:e2e -- tests/e2e/oversight.spec.ts   # Single spec file
npm run test:e2e -- -g "scheduled removal"        # Single test by title
npm run sync:pull    # Pull wordlists from GitHub into the local SQLite DB
```

Dev login: without `MAILGUN_API_KEY`, the OTP code is printed to the server console. `marekventur@gmail.com` is bootstrapped as admin+moderator on every schema init.

E2E tests boot their own server on port 3005 with a throwaway DB in the OS tmpdir (`tests/global-setup.ts`), blank out MAILGUN/DEEPSEEK keys for offline determinism, read OTP codes directly from the DB (`tests/helpers/auth.ts`), and run with 1 worker (SQLite). CI runs them on every push/PR (`.github/workflows/e2e.yml`).

**On `dev.marekventur.com`, port 3005 is already `wortopia-dev` under pm2**, so the
whole suite aborts with `http://localhost:3005 is already used` before a single test
runs. Override it — `TEST_PORT=3014 npm run test:e2e`. Pick a port that is free on
*both* boxes: vps3 holds 3001-3011 and 3013, dev holds 3003/3004/3005/3012.

**Playwright's browser install refuses on Ubuntu 26.04.** `npx playwright install
chromium` fails with `Playwright does not support chromium on ubuntu26.04-x64`. This is
a hardcoded platform allowlist in the pinned 1.58.2, not a real incompatibility — the
browser runs fine once present. Install it with the platform override (the arch suffix
is required; `ubuntu24.04` alone fails):

```bash
PLAYWRIGHT_HOST_PLATFORM_OVERRIDE=ubuntu24.04-x64 npx playwright install chromium
```

Install-time only — `npm run test:e2e` then needs no env var. Bumping `@playwright/test`
to >=1.62 removes the need entirely (that version knows ubuntu26.04), but it is a
dependency bump on a repo that deploys from `main`. CI is unaffected: `ubuntu-latest`.

**Deploy: every push to `main` auto-deploys to the production VPS** (`.github/workflows/deploy.yml` → rsync to `/var/www/spielwoerter.de`, excluding `data/`).

## Architecture

React Router v7 (framework mode) mounted as middleware in an Express app (`server/app.ts`). Route loaders get `context.db` (better-sqlite3, raw SQL) and `context.user`. Client-side mutations go through REST endpoints under `/api/*` (`server/routes/*.ts`) — there are no React Router actions. UI copy is German.

### The words table is a cache, not the source of truth

The wordlists live in the separate **spielwoerter** GitHub repo (3 JSONL files: accepted/uncertain/rejected, plus REGELN.md). An hourly production job (`server/jobs.ts` → `lib/sync.ts`) **pushes** approved suggestions to that repo and, whenever that repo's `main` has a new commit (its own push or a direct edit on GitHub; `list_version` holds the last one pulled), **pulls** the lists back, which *deletes and rebuilds* the local `words` table and re-derives the `remove`-action blocklist rows in `rejected_words`. Consequence: never edit `words.in_list` directly to make a permanent change — it will be overwritten within the hour. All permanent changes flow through `suggestions` rows.

### Suggestion lifecycle

```
draft ──(idle, lib/promotion.ts job)──► pending_review ──► needs_moderator ──► moderator_approved / moderator_rejected
   └──(moderator_fast_track=1)────────► moderator_approved directly
```

- Idle promotion: 60 min for everything **except moderator removals, which wait 72 h** (`FAST_TRACK_REMOVE_HOURS`). Waiting removals show as "geplant" on `/aenderungen` (and in word-page history), where a *different* moderator can approve early (`/api/moderation/scheduled/:id/approve`) or object with a mandatory comment (`.../object` → status `needs_moderator` + a `word_comments` row); `/moderation` shows only a count pointer.
- Decisions: `moderateOne` / `undoModeration` in `lib/moderate.ts`, with `decided_by`/`decided_at` audit columns. Once `synced_at` is set the suggestion is published to GitHub and undo is refused — the only fix is a counter-suggestion.
- Blocklist: `rejected_words(word, action)` answers add/remove resubmission with `409 {requiresConfirmation: true, prior}` for all users; moderators additionally get it when reverting a recent deliberate opposite decision (`lib/prior-decisions.ts`), and adds of ae/oe/ue/ss-spellings whose umlaut sibling exists (`normalised` collision) get the same treatment. The client re-sends with `force: true` and a mandatory comment that is stored as a `word_comments` row. Client helper: `app/components/suggestion-api.ts`. Regular users' forced re-proposals stay on the normal (non-fast-track) review path.
- `lib/removal-hints.ts` produces advisory warnings on removal flows for likely rule-permitted special forms (Dativ-e, e-Tilgung, etc.) — heuristic, never blocking.

### Public identity rule

**Emails must never render in any UI, moderator pages included.** Every user has a screen name — `display_name` (unique, validated, no `@`) or the automatic `Besucher-<id>` (`lib/screen-name.ts`). The only exceptions: a user's own email on their own `/konto` page and NavBar, and the admin-only `/admin` user management. `lib/history.ts` builds the public event stream (suggestions + `word_comments`) for the word-page history expander and the `/aenderungen` changelog; its `forModerator` flag only reveals hidden comments.

### Mail guards

`lib/mail-limits.ts`. Login codes are capped at 5 per address per rolling 24 h and 30 per UTC day to addresses without an account (counted in `otp_requests`, so restarts don't reset them, and applied in every environment — dev sends codes through the production Mailgun domain). A capped request answers exactly like a real send. The first global-cap trip of the day posts a Herald alert (`server/herald.ts`, production only, `HERALD_TOKEN`/`HERALD_KEY`: the `spielwoerter` agent's own key, never the account key). `mailgunSend` drops mail to `mail_suppressions`; the hourly job fills that table from Mailgun's permanent failures, and `npm run mail:suppressions -- list|pull|add|remove` manages it by hand. Codes are only logged outside production. Tests that request more than 5 codes for one address in one test will hit the cap.

### Schema migrations

`lib/schema.ts` runs on every startup: `CREATE TABLE IF NOT EXISTS` plus pragma-guarded `ALTER TABLE ADD COLUMN` blocks. Add new columns the same way. When adding a table with a foreign key, also add it to `cleanDb()` in `tests/helpers/seed.ts` *before* its referenced tables (FK delete order).

### Production does not run as root

On vps3, `pm2-root` starts the app as its own system user, `spielwoerter-de` (pm2 `uid`/`gid`; `app-deploy`, in the `vps-setup` repo, creates the user and sets ownership on every deploy):

| What | Owner and mode | The app can |
|---|---|---|
| code, `node_modules`, `build` | `root:root` | read |
| `data/` (`app.db` and its WAL) | `spielwoerter-de` `700` | read and write |
| `.env` | `root:spielwoerter-de` `640` | read |

- Anything the app writes goes under `data/` (or a private folder in `/tmp`, as the sync job's git clone does). The backup's temporary copy is in `data/`, not `/tmp`.
- The deploy key can only upload, send `.env` and release this one app. The workflow makes `.env` from the Actions secrets; the server installs it with the release. The build runs in a sandbox and sees neither `.env` nor `data/`.
- What the server does (port, build command) is set in `vps-setup`, `app-deploy/apps/spielwoerter.de.conf`, not in `app.config`.
- The deploy fails if the app is not running as that user afterwards, does not answer on its port, or answers with a 5xx.
- Scripts that open the live database (`npm run sync:pull`, `mail:suppressions`) must run as the app user: `runuser -u spielwoerter-de -- env HOME="$PWD/data" NODE_ENV=production npm run <script>`. `lib/db.ts` refuses root whenever the folder holding the database belongs to another user.

## Conventions

- `Button` (`app/components/ui/button.tsx`) accepts a `to` prop for React Router links — don't wrap it in `<Link>`.
- Timestamps are SQLite UTC strings; format them with string slicing (`formatTimestamp` in `app/components/WordHistoryList.tsx`), not `Date.toLocale*`, to avoid SSR/client hydration mismatches.
- Prefer minimal, task-focused diffs; don't refactor unrelated code.
