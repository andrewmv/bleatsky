import { config as loadEnv } from 'dotenv'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// The service and the worker share one .env at the repo root, but scripts are run
// from service/. Load from the cwd first, then walk up for a root .env, so
// `cd service && npm run publishFeed` picks up the same file the container does.
//
// Tests opt out entirely: a developer's real .env leaking in makes them pass or
// fail depending on whose machine they run on.
if (process.env['BLEATSKY_SKIP_DOTENV'] !== '1') {
  loadEnv({ quiet: true })
  let dir = dirname(fileURLToPath(import.meta.url))
  for (let i = 0; i < 5; i++) {
    const candidate = join(dir, '.env')
    if (existsSync(candidate)) {
      loadEnv({ path: candidate, quiet: true })
      break
    }
    dir = resolve(dir, '..')
  }
}

const req = (name: string): string => {
  const v = process.env[name]
  if (!v) throw new Error(`missing required env var ${name}`)
  return v
}

const num = (name: string, fallback: number): number => {
  const v = process.env[name]
  if (v === undefined || v === '') return fallback
  const n = Number(v)
  if (!Number.isFinite(n)) throw new Error(`env var ${name} must be a number, got ${v}`)
  return n
}

const bool = (name: string, fallback: boolean): boolean => {
  const v = process.env[name]
  if (v === undefined || v === '') return fallback
  return v === '1' || v.toLowerCase() === 'true'
}

/** The public hostname Bluesky's AppView reaches us on; also our did:web identity. */
const hostname = req('FEEDGEN_HOSTNAME')

export const config = {
  hostname,
  /** did:web derives directly from the hostname — no separate registration step. */
  serviceDid: process.env['FEEDGEN_SERVICE_DID'] || `did:web:${hostname}`,
  listenHost: process.env['FEEDGEN_LISTENHOST'] || '0.0.0.0',
  port: num('FEEDGEN_PORT', 3000),

  /** Only this DID gets a non-empty feed. Everyone else is served an empty one. */
  ownerDid: req('BLEATSKY_OWNER_DID'),

  /** Record name (rkey) of the app.bsky.feed.generator record in the owner's repo. */
  recordName: process.env['FEEDGEN_RECORD_NAME'] || 'bleatsky',

  dbPath: resolve(process.env['BLEATSKY_DB_PATH'] || '../data/bleatsky.db'),
  schemaPath: resolve(process.env['BLEATSKY_SCHEMA_PATH'] || '../schema'),

  bsky: {
    service: process.env['BSKY_SERVICE'] || 'https://bsky.social',
    identifier: process.env['BSKY_IDENTIFIER'] || '',
    appPassword: process.env['BSKY_APP_PASSWORD'] || '',
  },

  ingest: {
    enabled: bool('INGEST_ENABLED', true),
    pollIntervalMs: num('INGEST_POLL_INTERVAL_MS', 30_000),
    pageSize: num('INGEST_PAGE_SIZE', 100),
    /** Pages to walk back on a normal poll before giving up on catching the gap. */
    maxBackfillPages: num('INGEST_MAX_BACKFILL_PAGES', 10),
    /** Deeper walk on the very first run, to give scroll-back some history. */
    initialBackfillPages: num('INGEST_INITIAL_BACKFILL_PAGES', 20),
  },

  feed: {
    /**
     * How long an unclassified post is held back before it is shown anyway.
     * This is the fail-open valve: a stalled GPU degrades the feed to unfiltered
     * rather than blank.
     */
    graceSeconds: num('FEED_GRACE_SECONDS', 300),
    /**
     * How far back the feed serves. Posts older than this are not returned, but
     * are NOT deleted — widening this later brings them back, which is the whole
     * point of keeping it separate from retention.
     */
    windowHours: num('FEED_WINDOW_HOURS', 24),
    /**
     * Hide a post when the post it points at is hidden — its reply parent, the
     * post it quotes, or another timeline item carrying the same post.
     *
     * Judged at serve time rather than baked into a verdict: it then cannot depend
     * on the order things were classified in, and hiding something retroactively
     * takes its replies with it.
     */
    inheritHidden: bool('FEED_INHERIT_HIDDEN', true),
    defaultLimit: num('FEED_DEFAULT_LIMIT', 50),
    maxLimit: num('FEED_MAX_LIMIT', 100),
  },

  /**
   * How far back a criteria edit invalidates verdicts. Posts older than this keep
   * the verdict they already have, judged against the criteria as they stood at
   * the time — deliberately accepted as the price of not re-running the whole
   * history on every edit.
   */
  reclassifyWindowHours: num('RECLASSIFY_WINDOW_HOURS', 1),

  /**
   * Rows older than this are deleted outright. Distinct from the feed window: this
   * is the disk ceiling, and it has to stay comfortably wider than any feed window
   * you might want to widen to, or the history is simply gone.
   */
  retentionDays: num('RETENTION_DAYS', 30),
  retentionSweepMinutes: num('RETENTION_SWEEP_MINUTES', 60),

  worker: {
    /** Used by the test bench and the health display in the UI. */
    baseUrl: process.env['WORKER_BASE_URL'] || 'http://127.0.0.1:3001',
  },

  demandWake: {
    /**
     * Ask the worker to classify when the owner opens the feed. The model is
     * unloaded between runs to leave the GPU free, so without this the feed would
     * only ever be as fresh as the last scheduled run.
     */
    enabled: bool('DEMAND_WAKE_ENABLED', true),
  },
} as const

export type Config = typeof config
