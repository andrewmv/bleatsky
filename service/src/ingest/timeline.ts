import type { AppBskyFeedDefs } from '@atproto/api'
import type { DB } from '../db.js'
import { getMeta, setMeta } from '../db.js'
import { config } from '../config.js'
import { getAgent, resetAgent } from './agent.js'
import { normalizeEmbed } from './embed.js'

const INITIAL_BACKFILL_DONE = 'initial_backfill_done'

export type PostRow = {
  id: string
  uri: string
  cid: string
  author_did: string
  author_handle: string | null
  text: string
  langs: string | null
  reply_parent_uri: string | null
  repost_uri: string | null
  repost_by_did: string | null
  embed_json: string
  raw_json: string
  effective_ts: string
  ingested_at: string
}

const asRecord = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' ? (v as Record<string, unknown>) : undefined

const repostReason = (item: AppBskyFeedDefs.FeedViewPost) => {
  const reason = asRecord(item.reason)
  if (!reason || typeof reason['$type'] !== 'string') return null
  if (!reason['$type'].startsWith('app.bsky.feed.defs#reasonRepost')) return null
  const by = asRecord(reason['by'])
  return {
    uri: typeof reason['uri'] === 'string' ? reason['uri'] : null,
    byDid: typeof by?.['did'] === 'string' ? (by['did'] as string) : null,
    indexedAt: typeof reason['indexedAt'] === 'string' ? (reason['indexedAt'] as string) : null,
  }
}

/**
 * Flattens one timeline item into a row.
 *
 * `effective_ts` — the repost's indexedAt when there is one, else the post's — is
 * the feed's sole ordering key. It has to be derived from the item itself rather
 * than assigned locally, because re-ingesting the same item (on restart, or when a
 * backfill walks back over ground already covered) must produce the same value or
 * live cursors would start skipping items.
 */
export const toRow = (item: AppBskyFeedDefs.FeedViewPost, now: Date): PostRow | null => {
  const post = item.post
  if (!post?.uri || !post.cid) return null

  const reason = repostReason(item)
  // ReasonRepost.uri is optional in the lexicon. Without it we cannot emit a
  // skeletonReasonRepost, but the item is still a distinct timeline entry, so it
  // needs a discriminator of its own or it would collide with the original post.
  const repostKey = reason ? (reason.uri ?? `repost:${reason.byDid ?? '?'}:${reason.indexedAt ?? '?'}`) : ''

  const record = asRecord(post.record)
  const reply = asRecord(item.reply)
  const parent = asRecord(reply?.['parent'])
  const langs = Array.isArray(record?.['langs']) ? (record['langs'] as unknown[]) : null

  return {
    id: `${post.uri}|${repostKey}`,
    uri: post.uri,
    cid: post.cid,
    author_did: post.author.did,
    author_handle: post.author.handle ?? null,
    text: typeof record?.['text'] === 'string' ? (record['text'] as string) : '',
    langs: langs ? JSON.stringify(langs) : null,
    reply_parent_uri: typeof parent?.['uri'] === 'string' ? (parent['uri'] as string) : null,
    repost_uri: reason?.uri ?? null,
    repost_by_did: reason?.byDid ?? null,
    embed_json: JSON.stringify(normalizeEmbed(post)),
    raw_json: JSON.stringify(item),
    effective_ts: reason?.indexedAt ?? post.indexedAt,
    ingested_at: now.toISOString(),
  }
}

/**
 * Inserts, ignoring items already present.
 *
 * The `DO NOTHING` is what makes the backfill walk terminate-able: re-seeing a
 * post is free and, crucially, does not reset its `ingested_at` (which the
 * fail-open grace period is measured from) or clobber an existing verdict.
 */
export const insertRows = (db: DB, rows: PostRow[]): number => {
  const stmt = db.prepare(
    `INSERT INTO posts (id, uri, cid, author_did, author_handle, text, langs,
                        reply_parent_uri, repost_uri, repost_by_did, embed_json,
                        raw_json, effective_ts, ingested_at, status)
     VALUES (@id, @uri, @cid, @author_did, @author_handle, @text, @langs,
             @reply_parent_uri, @repost_uri, @repost_by_did, @embed_json,
             @raw_json, @effective_ts, @ingested_at, 'pending')
     ON CONFLICT(id) DO NOTHING`,
  )
  const run = db.transaction((batch: PostRow[]) => {
    let inserted = 0
    for (const row of batch) inserted += stmt.run(row).changes
    return inserted
  })
  return run(rows)
}

export type PollResult = { pages: number; seen: number; inserted: number }

/**
 * One pass over the timeline, newest first.
 *
 * Walks back page by page and stops as soon as a whole page contains nothing new,
 * which is the common case after the first run. The page cap bounds the work when
 * the service has been down long enough that the gap exceeds it — the feed loses
 * the middle of the gap rather than spending an unbounded amount of time chasing
 * it, and normal polling resumes immediately.
 */
export const pollOnce = async (db: DB, maxPages: number): Promise<PollResult> => {
  const agent = await getAgent()
  const now = new Date()
  let cursor: string | undefined
  let pages = 0
  let seen = 0
  let inserted = 0

  while (pages < maxPages) {
    const res = await agent.getTimeline({
      limit: config.ingest.pageSize,
      ...(cursor ? { cursor } : {}),
    })
    pages++
    const items = res.data.feed
    seen += items.length
    if (items.length === 0) break

    const rows = items.flatMap((item) => {
      const row = toRow(item, now)
      return row ? [row] : []
    })
    const added = insertRows(db, rows)
    inserted += added

    // Nothing new on a full page means we have caught up with what we already have.
    if (added === 0) break
    if (!res.data.cursor) break
    cursor = res.data.cursor
  }

  return { pages, seen, inserted }
}

export const startIngester = async (db: DB): Promise<() => void> => {
  let stopped = false
  let timer: NodeJS.Timeout | null = null
  let consecutiveFailures = 0

  const tick = async () => {
    if (stopped) return
    const firstRun = getMeta(db, INITIAL_BACKFILL_DONE) !== 'true'
    const maxPages = firstRun
      ? config.ingest.initialBackfillPages
      : config.ingest.maxBackfillPages
    try {
      const result = await pollOnce(db, maxPages)
      if (firstRun) setMeta(db, INITIAL_BACKFILL_DONE, 'true')
      consecutiveFailures = 0
      if (result.inserted > 0) {
        console.log(
          `[ingest] +${result.inserted} new from ${result.seen} items over ${result.pages} page(s)`,
        )
      }
    } catch (err) {
      consecutiveFailures++
      console.error(`[ingest] poll failed (${consecutiveFailures}):`, err)
      // A stale or revoked session surfaces as an auth error; force a fresh login
      // on the next tick rather than looping on a dead agent.
      if (consecutiveFailures >= 2) resetAgent()
    } finally {
      if (!stopped) {
        // Back off on repeated failure so an outage at Bluesky's end does not turn
        // into a tight retry loop, capped so recovery is still prompt.
        const delay = Math.min(
          config.ingest.pollIntervalMs * Math.max(1, 2 ** Math.min(consecutiveFailures, 5)),
          15 * 60_000,
        )
        timer = setTimeout(() => void tick(), consecutiveFailures ? delay : config.ingest.pollIntervalMs)
      }
    }
  }

  console.log(`[ingest] polling every ${config.ingest.pollIntervalMs}ms`)
  void tick()

  return () => {
    stopped = true
    if (timer) clearTimeout(timer)
  }
}
