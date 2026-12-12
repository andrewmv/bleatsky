import type { DB } from './db.js'
import { config } from './config.js'

export type PruneResult = { posts: number; verdicts: number }

/**
 * Deletes posts older than the retention horizon.
 *
 * Distinct from the feed window on purpose. The feed window only decides what is
 * *served*, so widening it later brings older posts back; this deletes them, and
 * nothing brings them back. Retention therefore has to stay comfortably wider than
 * any feed window you might reasonably widen to.
 *
 * Verdicts go with their posts via ON DELETE CASCADE. Overrides are keyed by uri
 * and author rather than post id and are deliberately left alone: an author-level
 * rule should outlive the posts that prompted it.
 */
export const pruneOldPosts = (
  db: DB,
  opts: { retentionDays?: number; now?: Date } = {},
): PruneResult => {
  const retentionDays = opts.retentionDays ?? config.retentionDays
  if (retentionDays <= 0) return { posts: 0, verdicts: 0 }

  const now = opts.now ?? new Date()
  const cutoff = new Date(now.getTime() - retentionDays * 86400 * 1000).toISOString()

  const doomed = db
    .prepare(`SELECT COUNT(*) c FROM posts WHERE effective_ts < ?`)
    .get(cutoff) as { c: number }
  if (doomed.c === 0) return { posts: 0, verdicts: 0 }

  const verdicts = db
    .prepare(
      `SELECT COUNT(*) c FROM verdicts
        WHERE post_id IN (SELECT id FROM posts WHERE effective_ts < ?)`,
    )
    .get(cutoff) as { c: number }

  db.prepare(`DELETE FROM posts WHERE effective_ts < ?`).run(cutoff)
  return { posts: doomed.c, verdicts: verdicts.c }
}

/** Runs the prune on an interval. Returns a stop function. */
export const startRetentionSweep = (db: DB): (() => void) => {
  if (config.retentionDays <= 0) {
    console.log('[retention] disabled — the database will grow without bound')
    return () => {}
  }

  let stopped = false
  const intervalMs = Math.max(config.retentionSweepMinutes, 1) * 60_000

  const sweep = () => {
    if (stopped) return
    try {
      const result = pruneOldPosts(db)
      if (result.posts > 0) {
        console.log(
          `[retention] pruned ${result.posts} post(s) and ${result.verdicts} verdict(s) ` +
            `older than ${config.retentionDays}d`,
        )
      }
    } catch (err) {
      console.error('[retention] sweep failed:', err)
    }
  }

  sweep()
  const timer = setInterval(sweep, intervalMs)
  console.log(
    `[retention] keeping ${config.retentionDays}d, sweeping every ${config.retentionSweepMinutes}m`,
  )

  return () => {
    stopped = true
    clearInterval(timer)
  }
}
