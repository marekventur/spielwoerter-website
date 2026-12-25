import type Database from "better-sqlite3";
import { normalise } from "./normalise.js";

export function initSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      is_moderator INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      expires_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS otp_codes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL,
      code TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS words (
      word TEXT PRIMARY KEY,
      description TEXT,
      base TEXT,
      source TEXT,
      verified_by TEXT,
      in_list TEXT NOT NULL,
      normalised TEXT
    );

    CREATE TABLE IF NOT EXISTS suggestions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id),
      word TEXT NOT NULL,
      action TEXT NOT NULL,
      payload TEXT,
      status TEXT NOT NULL DEFAULT 'draft',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_modified_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS rejected_words (
      word TEXT NOT NULL,
      action TEXT NOT NULL,
      PRIMARY KEY (word, action)
    );

    CREATE TABLE IF NOT EXISTS mcp_tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id),
      token TEXT NOT NULL UNIQUE,
      label TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS batches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id),
      message TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS word_comments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      word TEXT NOT NULL,
      user_id INTEGER NOT NULL REFERENCES users(id),
      suggestion_id INTEGER REFERENCES suggestions(id),
      body TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      hidden_at TEXT,
      hidden_by INTEGER REFERENCES users(id)
    );
    CREATE INDEX IF NOT EXISTS idx_word_comments_word ON word_comments(word);

    -- One-off (2026-10): moderators' keep/strike decisions on the dictionary-only
    -- base words of the long-forms expansion (lib/pruefliste.ts, /pruefliste).
    CREATE TABLE IF NOT EXISTS review_decisions (
      word TEXT PRIMARY KEY,
      decision TEXT NOT NULL CHECK (decision IN ('behalten', 'streichen')),
      user_id INTEGER NOT NULL REFERENCES users(id),
      decided_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    -- One-off (2026-10): decisions on ASCII duplicates such as abgiessen next to
    -- abgießen (lib/pruefliste-ss.ts, /pruefliste/ss). word = the ASCII spelling.
    CREATE TABLE IF NOT EXISTS ss_decisions (
      word TEXT PRIMARY KEY,
      decision TEXT NOT NULL CHECK (decision IN ('behalten', 'streichen', 'b_streichen', 'beide')),
      user_id INTEGER NOT NULL REFERENCES users(id),
      decided_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS topics (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id),
      title TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_activity_at TEXT NOT NULL DEFAULT (datetime('now')),
      pinned INTEGER NOT NULL DEFAULT 0,
      locked INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS topic_posts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      topic_id INTEGER NOT NULL REFERENCES topics(id),
      parent_id INTEGER REFERENCES topic_posts(id),
      user_id INTEGER NOT NULL REFERENCES users(id),
      body TEXT NOT NULL,
      raw_body TEXT,
      source TEXT NOT NULL DEFAULT 'web',
      message_id TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      emailed_at TEXT,
      hidden_at TEXT,
      hidden_by INTEGER REFERENCES users(id)
    );
    CREATE INDEX IF NOT EXISTS idx_topic_posts_topic ON topic_posts(topic_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_topic_posts_msgid ON topic_posts(message_id);

    -- Every login-code request and what became of it, for the per-address and
    -- daily caps in lib/mail-limits.ts. Pruned after 7 days by the same code.
    CREATE TABLE IF NOT EXISTS otp_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email_key TEXT NOT NULL,
      has_account INTEGER NOT NULL,
      outcome TEXT NOT NULL CHECK (outcome IN ('sent', 'address_cap', 'global_cap')),
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_otp_requests_key ON otp_requests(email_key, created_at);
    CREATE INDEX IF NOT EXISTS idx_otp_requests_created ON otp_requests(created_at);

    -- One row per (kind, UTC day) an owner alert went out: makes alerts once-a-day.
    CREATE TABLE IF NOT EXISTS daily_alerts (
      kind TEXT NOT NULL,
      day TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (kind, day)
    );

    -- Addresses no mail is sent to any more (hard bounces). email = lower-cased.
    CREATE TABLE IF NOT EXISTS mail_suppressions (
      email TEXT PRIMARY KEY,
      reason TEXT,
      source TEXT NOT NULL CHECK (source IN ('mailgun', 'manual')),
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    -- One row: the list repo's commit the words table was last built from.
    CREATE TABLE IF NOT EXISTS list_version (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      ref TEXT NOT NULL
    );
  `);

  // Migrations: add columns if missing
  const wordCols = (
    db.prepare("SELECT name FROM pragma_table_info('words')").all() as { name: string }[]
  ).map((r) => r.name);
  if (!wordCols.includes("normalised")) {
    db.prepare("ALTER TABLE words ADD COLUMN normalised TEXT").run();
    db.exec("CREATE INDEX IF NOT EXISTS idx_words_normalised ON words(normalised)");
    // Back-fill existing rows
    const rows = db.prepare("SELECT word FROM words").all() as { word: string }[];
    const update = db.prepare("UPDATE words SET normalised = ? WHERE word = ?");
    db.transaction(() => {
      for (const { word } of rows) update.run(normalise(word), word);
    })();
  }

  const userCols = (
    db.prepare("SELECT name FROM pragma_table_info('users')").all() as { name: string }[]
  ).map((r) => r.name);
  if (!userCols.includes("is_admin")) {
    db.prepare("ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0").run();
  }
  if (userCols.includes("license_approved")) {
    db.prepare("ALTER TABLE users DROP COLUMN license_approved").run();
  }
  if (!userCols.includes("display_name")) {
    // Public screen name; NULL renders as the automatic "user-<id>".
    db.prepare("ALTER TABLE users ADD COLUMN display_name TEXT").run();
  }
  if (!userCols.includes("email_diskussion")) {
    // Per-channel mail preference: 'all' | 'mine' | 'none'. See lib/topics.ts.
    db.prepare(
      "ALTER TABLE users ADD COLUMN email_diskussion TEXT NOT NULL DEFAULT 'all'"
    ).run();
  }
  if (!userCols.includes("email_digest")) {
    db.prepare(
      "ALTER TABLE users ADD COLUMN email_digest INTEGER NOT NULL DEFAULT 1"
    ).run();
  }
  if (!userCols.includes("email_messages")) {
    // Mail for word threads the user takes part in (lib/conversations.ts); opt-out on /konto.
    db.prepare(
      "ALTER TABLE users ADD COLUMN email_messages INTEGER NOT NULL DEFAULT 1"
    ).run();
  }

  const topicCols = (
    db.prepare("SELECT name FROM pragma_table_info('topics')").all() as { name: string }[]
  ).map((r) => r.name);
  if (!topicCols.includes("kind")) {
    // 'moderation' = the moderators' board; 'word' = a private thread between
    // the moderation and one user about a word (lib/conversations.ts).
    db.prepare("ALTER TABLE topics ADD COLUMN kind TEXT NOT NULL DEFAULT 'moderation'").run();
  }
  if (!topicCols.includes("word")) {
    db.prepare("ALTER TABLE topics ADD COLUMN word TEXT").run();
  }
  if (!topicCols.includes("suggestion_id")) {
    db.prepare("ALTER TABLE topics ADD COLUMN suggestion_id INTEGER REFERENCES suggestions(id)").run();
  }
  db.exec(`
    -- One thread per suggestion: the button opens the existing one.
    CREATE UNIQUE INDEX IF NOT EXISTS idx_topics_suggestion
      ON topics(suggestion_id) WHERE suggestion_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_topics_word ON topics(word) WHERE word IS NOT NULL;

    -- Who may see a word thread besides the moderators, and who gets its mail.
    -- reply_token is that person's private reply address (gespraech+<token>@);
    -- it is never shown to anyone else.
    CREATE TABLE IF NOT EXISTS topic_participants (
      topic_id INTEGER NOT NULL REFERENCES topics(id),
      user_id INTEGER NOT NULL REFERENCES users(id),
      reply_token TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (topic_id, user_id)
    );
  `);

  const commentCols = (
    db.prepare("SELECT name FROM pragma_table_info('word_comments')").all() as { name: string }[]
  ).map((r) => r.name);
  if (!commentCols.includes("reply_to")) {
    // Was: a moderator's public reply to a comment (2026-10-09, replaced the
    // same day by private word threads, lib/conversations.ts). Unused; kept so
    // the column that exists in production is not a schema surprise.
    db.prepare(
      "ALTER TABLE word_comments ADD COLUMN reply_to INTEGER REFERENCES word_comments(id)"
    ).run();
  }

  const suggCols = (
    db.prepare("SELECT name FROM pragma_table_info('suggestions')").all() as { name: string }[]
  ).map((r) => r.name);
  if (!suggCols.includes("synced_at")) {
    db.prepare("ALTER TABLE suggestions ADD COLUMN synced_at TEXT").run();
  }
  if (!suggCols.includes("notified_at")) {
    db.prepare("ALTER TABLE suggestions ADD COLUMN notified_at TEXT").run();
  }
  if (!suggCols.includes("moderator_fast_track")) {
    db.prepare(
      "ALTER TABLE suggestions ADD COLUMN moderator_fast_track INTEGER NOT NULL DEFAULT 0"
    ).run();
  }
  if (!suggCols.includes("supporters")) {
    db.prepare("ALTER TABLE suggestions ADD COLUMN supporters TEXT").run();
  }
  if (!suggCols.includes("opposers")) {
    db.prepare("ALTER TABLE suggestions ADD COLUMN opposers TEXT").run();
  }
  if (!suggCols.includes("partner_key_label")) {
    db.prepare("ALTER TABLE suggestions ADD COLUMN partner_key_label TEXT").run();
  }
  if (!suggCols.includes("batch_id")) {
    db.prepare("ALTER TABLE suggestions ADD COLUMN batch_id INTEGER REFERENCES batches(id)").run();
  }
  if (!suggCols.includes("moderation_comment")) {
    db.prepare("ALTER TABLE suggestions ADD COLUMN moderation_comment TEXT").run();
  }
  if (!suggCols.includes("original_payload")) {
    // Set when a moderator approves with corrections; stores JSON {word, payload} as submitted.
    db.prepare("ALTER TABLE suggestions ADD COLUMN original_payload TEXT").run();
  }
  if (!suggCols.includes("decided_by")) {
    // Moderator who made the approve/reject decision (display/audit only).
    db.prepare("ALTER TABLE suggestions ADD COLUMN decided_by INTEGER REFERENCES users(id)").run();
  }
  if (!suggCols.includes("decided_at")) {
    db.prepare("ALTER TABLE suggestions ADD COLUMN decided_at TEXT").run();
  }

  // ss_decisions first shipped allowing only behalten/streichen; SQLite cannot
  // widen a CHECK in place, so rebuild it once, keeping the decisions made.
  const ssSql = (
    db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'ss_decisions'").get() as
      | { sql: string }
      | undefined
  )?.sql;
  if (ssSql && !ssSql.includes("b_streichen")) {
    db.transaction(() => {
      db.exec(`
        CREATE TABLE ss_decisions_new (
          word TEXT PRIMARY KEY,
          decision TEXT NOT NULL CHECK (decision IN ('behalten', 'streichen', 'b_streichen', 'beide')),
          user_id INTEGER NOT NULL REFERENCES users(id),
          decided_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        INSERT INTO ss_decisions_new SELECT word, decision, user_id, decided_at FROM ss_decisions;
        DROP TABLE ss_decisions;
        ALTER TABLE ss_decisions_new RENAME TO ss_decisions;
      `);
    })();
  }

  // Ensure bootstrap admin always has full privileges
  db.prepare(
    `INSERT INTO users (email, is_moderator, is_admin)
     VALUES ('marekventur@gmail.com', 1, 1)
     ON CONFLICT(email) DO UPDATE SET is_moderator = 1, is_admin = 1`
  ).run();
}
