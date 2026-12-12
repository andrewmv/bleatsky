-- Bleatsky — initial schema.
--
-- Shared by the TypeScript service (writer: posts, criteria, overrides) and the
-- Python worker (writer: verdicts, posts.status). Plain SQL so the two runtimes
-- agree on one definition, and so a later move to Postgres stays cheap.

PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

-- One row per *timeline item*. A post seen both on its own and as a repost is two
-- items, hence the composite id: the AppView renders them as distinct entries and
-- the skeleton has to be able to do the same.
CREATE TABLE IF NOT EXISTS posts (
  id                TEXT PRIMARY KEY,   -- uri || '|' || coalesce(repost_uri, '')
  uri               TEXT NOT NULL,
  cid               TEXT NOT NULL,
  author_did        TEXT NOT NULL,
  author_handle     TEXT,
  text              TEXT NOT NULL DEFAULT '',
  langs             TEXT,               -- JSON array
  reply_parent_uri  TEXT,
  repost_uri        TEXT,               -- at-uri of the repost record, when this is a repost
  repost_by_did     TEXT,
  embed_json        TEXT NOT NULL DEFAULT '{}',  -- normalised: see service/src/ingest/embed.ts
  raw_json          TEXT NOT NULL,      -- the original feedViewPost, for reprocessing
  -- Sole ordering key: reason.indexedAt for reposts, else post.indexedAt.
  -- Idempotent across re-ingest, which is what keeps cursors stable.
  effective_ts      TEXT NOT NULL,      -- ISO8601 UTC
  ingested_at       TEXT NOT NULL,      -- ISO8601 UTC; drives the fail-open grace period
  status            TEXT NOT NULL DEFAULT 'pending'
                      CHECK (status IN ('pending', 'classified', 'error')),
  attempts          INTEGER NOT NULL DEFAULT 0,
  last_error        TEXT
);

-- The skeleton's hot path: order by effective_ts desc, id desc.
CREATE INDEX IF NOT EXISTS posts_order_idx ON posts (effective_ts DESC, id DESC);
-- The worker's claim query: newest pending first.
CREATE INDEX IF NOT EXISTS posts_pending_idx ON posts (status, effective_ts DESC);
CREATE INDEX IF NOT EXISTS posts_uri_idx ON posts (uri);

-- User-authored yes/no questions, e.g. "Is this post promoting <political idea>?"
CREATE TABLE IF NOT EXISTS criteria (
  id          TEXT PRIMARY KEY,
  question    TEXT NOT NULL,
  enabled     INTEGER NOT NULL DEFAULT 1,
  threshold   REAL NOT NULL DEFAULT 0.5,  -- min confidence for a match to hide the post
  sort_order  INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

-- A verdict is cached against the criteria set it was produced under, so editing
-- criteria invalidates by construction rather than by deletion — old verdicts stay
-- readable in the decision log.
CREATE TABLE IF NOT EXISTS verdicts (
  post_id             TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  criteria_version    TEXT NOT NULL,
  hidden              INTEGER NOT NULL,
  per_criterion_json  TEXT NOT NULL,   -- {criterion_id: {match, confidence, reason}}
  model               TEXT NOT NULL,
  used_vision         INTEGER NOT NULL DEFAULT 0,
  latency_ms          INTEGER,
  created_at          TEXT NOT NULL,
  PRIMARY KEY (post_id, criteria_version)
);

CREATE INDEX IF NOT EXISTS verdicts_log_idx ON verdicts (created_at DESC);

-- Manual escape hatches, consulted ahead of verdicts. Exactly one of post_uri /
-- author_did is set; the partial unique indexes below enforce one rule per subject.
CREATE TABLE IF NOT EXISTS overrides (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  post_uri    TEXT,
  author_did  TEXT,
  action      TEXT NOT NULL CHECK (action IN ('force_show', 'force_hide')),
  note        TEXT,
  created_at  TEXT NOT NULL,
  CHECK ((post_uri IS NULL) <> (author_did IS NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS overrides_post_idx
  ON overrides (post_uri) WHERE post_uri IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS overrides_author_idx
  ON overrides (author_did) WHERE author_did IS NOT NULL;

-- Small key/value store for things with exactly one row: the ingester's backfill
-- state, the current criteria_version, whether the first deep backfill has run.
CREATE TABLE IF NOT EXISTS meta (
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL
);
