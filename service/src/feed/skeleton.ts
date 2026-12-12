import type { DB } from '../db.js'
import { config } from '../config.js'
import { encodeCursor, type Cursor } from '../util/cursor.js'

export type SkeletonItem = {
  post: string
  reason?: { $type: 'app.bsky.feed.defs#skeletonReasonRepost'; repost: string }
}

export type Skeleton = { cursor?: string; feed: SkeletonItem[] }

type Row = {
  id: string
  uri: string
  repost_uri: string | null
  effective_ts: string
}

/**
 * The only hot path in the service. The AppView is waiting on this, so it must be
 * a single indexed query with no LLM work anywhere near it.
 *
 * Visibility precedence, encoded in the CASE below:
 *   1. a post-level override
 *   2. an author-level override
 *   3. inheritance — the post this one points at is hidden
 *   4. the verdict under the current criteria version
 *   5. the post's most recent verdict, whatever version produced it
 *   6. fail-open — an unclassified post appears once the grace period has elapsed
 *
 * Rule 4 is what makes a bounded re-classification window workable. Editing a
 * criterion changes the version, so every older post loses its rule-3 match; if it
 * fell straight to rule 5 the entire history would revert to unfiltered until the
 * backlog re-ran. Falling back to the stale verdict instead means an old post keeps
 * being judged by the criteria as they stood when it was classified — worse than
 * re-judging it, far better than showing it unfiltered.
 *
 * Rule 3 sits above the post's own verdict deliberately. A reply or quote is judged
 * on its own words, and "couldn't have said it better myself" is not itself promoting
 * anything — the post it quotes is. Once that parent is hidden, the reply is part of a conversation that has already been filtered out,
 * whatever it says in isolation. It also covers reposts: an original and its repost
 * are separate rows classified independently, which can otherwise produce
 * contradictory verdicts over byte-identical content.
 *
 * Inheritance is one level deep, matching "a direct reply". It only ever hides:
 * pointing at a post that was shown, or at one not yet judged, leaves a post to be
 * judged on its own merits.
 *
 * Rule 6 still catches genuinely unjudged posts, so a stalled GPU degrades the feed
 * to an unfiltered mirror rather than to an empty one.
 */
export const getSkeleton = (
  db: DB,
  opts: {
    limit: number
    cursor: Cursor | null
    criteriaVersion: string
    now?: Date
    /** Overrides config; used by tests and by the dump script. */
    windowHours?: number
    inheritHidden?: boolean
  },
): Skeleton => {
  const now = opts.now ?? new Date()
  const failOpenBefore = new Date(now.getTime() - config.feed.graceSeconds * 1000).toISOString()
  const windowHours = opts.windowHours ?? config.feed.windowHours
  // A window of 0 or less means "no cutoff", so the feed can be opened right up.
  const windowFloor =
    windowHours > 0
      ? new Date(now.getTime() - windowHours * 3600 * 1000).toISOString()
      : null

  const rows = db
    .prepare(
      `SELECT p.id, p.uri, p.repost_uri, p.effective_ts
         FROM posts p
         LEFT JOIN verdicts  v  ON v.post_id    = p.id AND v.criteria_version = @version
         LEFT JOIN overrides op ON op.post_uri  = p.uri
         LEFT JOIN overrides oa ON oa.author_did = p.author_did
        WHERE (@windowFloor IS NULL OR p.effective_ts >= @windowFloor)
          AND (@cursorTs IS NULL
               OR p.effective_ts < @cursorTs
               OR (p.effective_ts = @cursorTs AND p.id < @cursorId))
          AND CASE
                WHEN op.action IS NOT NULL THEN op.action = 'force_show'
                WHEN oa.action IS NOT NULL THEN oa.action = 'force_show'
                WHEN @inheritHidden AND EXISTS (
                       SELECT 1 FROM posts src
                        WHERE src.uri IN (
                                p.reply_parent_uri,
                                json_extract(p.embed_json, '$.quoted.uri'),
                                p.uri
                              )
                          AND src.id <> p.id
                          -- Resolve the source's verdict exactly as rules 4 and 5
                          -- resolve this post's: current version if there is one,
                          -- otherwise its most recent. Matching on any hidden
                          -- verdict would inherit from a criterion since disabled,
                          -- hiding a reply while the feed still shows its parent.
                          AND COALESCE(
                                (SELECT sv.hidden FROM verdicts sv
                                  WHERE sv.post_id = src.id
                                    AND sv.criteria_version = @version),
                                (SELECT sv2.hidden FROM verdicts sv2
                                  WHERE sv2.post_id = src.id
                                  ORDER BY sv2.created_at DESC LIMIT 1)
                              ) = 1
                     ) THEN 0
                WHEN v.post_id IS NOT NULL THEN v.hidden = 0
                ELSE COALESCE(
                       -- The newest verdict from any criteria version.
                       (SELECT vs.hidden = 0 FROM verdicts vs
                         WHERE vs.post_id = p.id
                         ORDER BY vs.created_at DESC LIMIT 1),
                       -- Never classified at all: fail open once grace has elapsed.
                       p.ingested_at < @failOpenBefore
                     )
              END
        ORDER BY p.effective_ts DESC, p.id DESC
        LIMIT @limit`,
    )
    .all({
      version: opts.criteriaVersion,
      cursorTs: opts.cursor?.ts ?? null,
      cursorId: opts.cursor?.id ?? null,
      windowFloor,
      failOpenBefore,
      inheritHidden: (opts.inheritHidden ?? config.feed.inheritHidden) ? 1 : 0,
      limit: opts.limit,
    }) as Row[]

  const feed: SkeletonItem[] = rows.map((r) =>
    r.repost_uri
      ? {
          post: r.uri,
          reason: {
            $type: 'app.bsky.feed.defs#skeletonReasonRepost' as const,
            repost: r.repost_uri,
          },
        }
      : { post: r.uri },
  )

  const last = rows[rows.length - 1]
  // Omit the cursor when the page came up short: that tells the client it has
  // reached the end rather than leaving it to poll a cursor that never advances.
  const cursor =
    last && rows.length === opts.limit
      ? encodeCursor({ ts: last.effective_ts, id: last.id })
      : undefined

  return cursor ? { cursor, feed } : { feed }
}
