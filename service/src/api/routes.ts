import { Router } from 'express'
import { randomUUID } from 'node:crypto'
import { config } from '../config.js'
import { getDb } from '../db.js'
import {
  listCriteria,
  refreshCriteriaVersion,
  currentCriteriaVersion,
} from '../util/criteria.js'

const now = () => new Date().toISOString()

/** Proxies to the Python worker, which owns the model. */
const worker = async (path: string, init?: RequestInit) => {
  const res = await fetch(`${config.worker.baseUrl}${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
    signal: AbortSignal.timeout(180_000),
  })
  const body = await res.json().catch(() => ({}))
  return { ok: res.ok, status: res.status, body }
}

export const apiRouter = (): Router => {
  const router = Router()

  // ---- criteria ------------------------------------------------------------

  router.get('/criteria', (_req, res) => {
    const db = getDb()
    res.json({ criteria: listCriteria(db), version: currentCriteriaVersion(db) })
  })

  router.post('/criteria', (req, res) => {
    const { question, threshold, enabled } = req.body ?? {}
    if (typeof question !== 'string' || !question.trim()) {
      res.status(400).json({ error: 'question is required' })
      return
    }
    const db = getDb()
    const max = db.prepare(`SELECT COALESCE(MAX(sort_order), -1) AS m FROM criteria`).get() as {
      m: number
    }
    const id = randomUUID().slice(0, 8)
    db.prepare(
      `INSERT INTO criteria (id, question, enabled, threshold, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      question.trim(),
      enabled === false ? 0 : 1,
      clampThreshold(threshold),
      max.m + 1,
      now(),
      now(),
    )
    res.json({ id, version: refreshCriteriaVersion(db) })
  })

  router.patch('/criteria/:id', (req, res) => {
    const db = getDb()
    const existing = db
      .prepare(`SELECT * FROM criteria WHERE id = ?`)
      .get(req.params.id) as Record<string, unknown> | undefined
    if (!existing) {
      res.status(404).json({ error: 'no such criterion' })
      return
    }
    const { question, threshold, enabled, sort_order } = req.body ?? {}
    db.prepare(
      `UPDATE criteria SET question = ?, threshold = ?, enabled = ?, sort_order = ?, updated_at = ?
       WHERE id = ?`,
    ).run(
      typeof question === 'string' && question.trim() ? question.trim() : existing['question'],
      threshold === undefined ? existing['threshold'] : clampThreshold(threshold),
      enabled === undefined ? existing['enabled'] : enabled ? 1 : 0,
      typeof sort_order === 'number' ? sort_order : existing['sort_order'],
      now(),
      req.params.id,
    )
    res.json({ version: refreshCriteriaVersion(db) })
  })

  router.delete('/criteria/:id', (req, res) => {
    const db = getDb()
    db.prepare(`DELETE FROM criteria WHERE id = ?`).run(req.params.id)
    res.json({ version: refreshCriteriaVersion(db) })
  })

  // ---- decision log --------------------------------------------------------

  router.get('/decisions', (req, res) => {
    const db = getDb()
    const limit = Math.min(Number(req.query['limit'] ?? 50) || 50, 200)
    const offset = Math.max(Number(req.query['offset'] ?? 0) || 0, 0)
    const filter = String(req.query['filter'] ?? 'all')

    const where = decisionFilterClause(filter)

    const rows = db
      .prepare(
        `SELECT p.id, p.uri, p.author_handle, p.author_did, p.text, p.embed_json,
                p.effective_ts, p.status, p.last_error,
                v.hidden, v.per_criterion_json, v.model, v.used_vision, v.latency_ms,
                v.created_at AS judged_at, v.note,
                op.action AS post_override, oa.action AS author_override,
                -- Why a post is hidden despite its own verdict: it points at
                -- something that was hidden. Without this the log would show a
                -- clean verdict for a post the feed is filtering out.
                (SELECT src.uri FROM posts src
                  WHERE src.uri IN (p.reply_parent_uri,
                                    json_extract(p.embed_json, '$.quoted.uri'),
                                    p.uri)
                    AND src.id <> p.id
                    AND COALESCE(
                          (SELECT sv.hidden FROM verdicts sv
                            WHERE sv.post_id = src.id AND sv.criteria_version = @version),
                          (SELECT sv2.hidden FROM verdicts sv2
                            WHERE sv2.post_id = src.id ORDER BY sv2.created_at DESC LIMIT 1)
                        ) = 1
                  LIMIT 1) AS inherited_from,
                CASE
                  WHEN p.reply_parent_uri IS NOT NULL THEN 'reply'
                  WHEN json_extract(p.embed_json, '$.quoted.uri') IS NOT NULL THEN 'quote'
                  ELSE 'repost'
                END AS inherited_kind
           FROM posts p
           LEFT JOIN verdicts  v  ON v.post_id = p.id AND v.criteria_version = @version
           LEFT JOIN overrides op ON op.post_uri = p.uri
           LEFT JOIN overrides oa ON oa.author_did = p.author_did
          WHERE 1 = 1 ${where}
          ORDER BY p.effective_ts DESC, p.id DESC
          LIMIT @limit OFFSET @offset`,
      )
      .all({ version: currentCriteriaVersion(db), limit, offset })

    res.json({ decisions: rows.map(shapeDecision), limit, offset })
  })

  // ---- overrides -----------------------------------------------------------

  router.get('/overrides', (_req, res) => {
    res.json({
      overrides: getDb()
        .prepare(`SELECT * FROM overrides ORDER BY created_at DESC`)
        .all(),
    })
  })

  router.post('/overrides', (req, res) => {
    const { post_uri, author_did, action, note } = req.body ?? {}
    if (action !== 'force_show' && action !== 'force_hide') {
      res.status(400).json({ error: "action must be 'force_show' or 'force_hide'" })
      return
    }
    if (!!post_uri === !!author_did) {
      res.status(400).json({ error: 'provide exactly one of post_uri or author_did' })
      return
    }
    const db = getDb()
    // Re-overriding the same subject replaces the rule rather than erroring, so
    // flipping a decision in the UI is one click.
    const column = post_uri ? 'post_uri' : 'author_did'
    db.prepare(`DELETE FROM overrides WHERE ${column} = ?`).run(post_uri ?? author_did)
    db.prepare(
      `INSERT INTO overrides (post_uri, author_did, action, note, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(post_uri ?? null, author_did ?? null, action, note ?? null, now())
    res.json({ ok: true })
  })

  router.delete('/overrides/:id', (req, res) => {
    getDb().prepare(`DELETE FROM overrides WHERE id = ?`).run(Number(req.params.id))
    res.json({ ok: true })
  })

  // ---- worker passthrough --------------------------------------------------

  router.get('/status', async (_req, res) => {
    const db = getDb()
    const counts = db
      .prepare(
        `SELECT (SELECT COUNT(*) FROM posts) AS posts,
                (SELECT COUNT(*) FROM posts WHERE status = 'pending') AS pending,
                (SELECT COUNT(*) FROM posts WHERE status = 'error') AS errored,
                (SELECT COUNT(*) FROM verdicts WHERE criteria_version = @v) AS judged,
                (SELECT COUNT(*) FROM verdicts WHERE criteria_version = @v AND hidden = 1) AS hidden,
                (SELECT COUNT(*) FROM verdicts WHERE criteria_version = @v
                   AND note = 'context_overflow_pass') AS overflow_passed,
                (SELECT MAX(effective_ts) FROM posts) AS newest_post`,
      )
      .get({ v: currentCriteriaVersion(db) })

    // The worker being down is a status to display, not an error to propagate:
    // the feed still works (fail-open), and the UI should say so plainly.
    let workerStatus: unknown = { ok: false, error: 'unreachable' }
    try {
      const res2 = await fetch(`${config.worker.baseUrl}/health`, {
        signal: AbortSignal.timeout(5000),
      })
      workerStatus = await res2.json()
    } catch (err) {
      workerStatus = { ok: false, error: err instanceof Error ? err.message : String(err) }
    }

    res.json({
      db: counts,
      worker: workerStatus,
      feed: {
        uri: `at://${config.ownerDid}/app.bsky.feed.generator/${config.recordName}`,
        serviceDid: config.serviceDid,
        hostname: config.hostname,
        graceSeconds: config.feed.graceSeconds,
        windowHours: config.feed.windowHours,
        reclassifyWindowHours: config.reclassifyWindowHours,
        retentionDays: config.retentionDays,
      },
      criteriaVersion: currentCriteriaVersion(db),
    })
  })

  router.post('/testbench', async (req, res) => {
    const out = await worker('/classify', { method: 'POST', body: JSON.stringify(req.body ?? {}) })
      .catch((err) => ({ ok: false, status: 503, body: { detail: String(err) } }))
    res.status(out.ok ? 200 : out.status).json(out.body)
  })

  /**
   * Re-queues posts for classification. Never called automatically — a criteria
   * edit only bumps the version, so re-judging is always something you ask for.
   *
   *   stale   the re-classification window (the worker's own default)
   *   feed    everything the feed can serve, i.e. FEED_WINDOW_HOURS
   *   all     no horizon at all, back to the retention limit
   *   errors  retry posts the model previously failed on
   */
  router.post('/requeue', async (req, res) => {
    const scope = parseRequeueScope(String(req.query['scope'] ?? 'stale'))

    const out = await worker(requeuePath(scope, config.feed.windowHours), {
      method: 'POST',
    }).catch((err) => ({
      ok: false,
      status: 503,
      body: { detail: String(err) },
    }))
    res.status(out.ok ? 200 : out.status).json(out.body)
  })

  return router
}

/**
 * Maps a decision-log filter to its SQL predicate.
 *
 * Exported so the mapping is testable: an unrecognised filter falling through to
 * an empty predicate silently means "show everything", which reads as a working
 * filter that is quietly lying about what it is showing.
 */
export const REQUEUE_SCOPES = ['stale', 'feed', 'all', 'errors'] as const
export type RequeueScope = (typeof REQUEUE_SCOPES)[number]

export const parseRequeueScope = (raw: string): RequeueScope =>
  REQUEUE_SCOPES.find((s) => s === raw) ?? 'stale'

/**
 * Builds the worker call for a requeue scope.
 *
 * The service owns the feed window, so `feed` passes the horizon explicitly rather
 * than teaching the worker a second window it would have to keep in step with. A
 * feed window of 0 means "no cutoff", which is exactly what `all` already does —
 * passing 0 through as a horizon would instead mean "nothing older than now".
 */
export const requeuePath = (scope: RequeueScope, feedWindowHours: number): string => {
  if (scope !== 'feed') return `/requeue?scope=${scope}`
  return feedWindowHours > 0
    ? `/requeue?scope=feed&window_hours=${feedWindowHours}`
    : '/requeue?scope=all'
}

export const decisionFilterClause = (filter: string): string => {
  switch (filter) {
    case 'hidden':
      return 'AND v.hidden = 1'
    case 'shown':
      return 'AND v.hidden = 0'
    case 'unjudged':
      return 'AND v.post_id IS NULL'
    case 'passed':
      return "AND v.note = 'context_overflow_pass'"
    case 'inherited':
      // Same verdict resolution as the skeleton: current criteria version if there
      // is one, else the most recent. Matching any hidden verdict would list posts
      // the feed is not actually hiding.
      return `AND EXISTS (SELECT 1 FROM posts src
                           WHERE src.uri IN (p.reply_parent_uri,
                                             json_extract(p.embed_json, '$.quoted.uri'),
                                             p.uri)
                             AND src.id <> p.id
                             AND COALESCE(
                                   (SELECT sv.hidden FROM verdicts sv
                                     WHERE sv.post_id = src.id
                                       AND sv.criteria_version = @version),
                                   (SELECT sv2.hidden FROM verdicts sv2
                                     WHERE sv2.post_id = src.id
                                     ORDER BY sv2.created_at DESC LIMIT 1)
                                 ) = 1)`
    case 'all':
      return ''
    default:
      return ''
  }
}

export const DECISION_FILTERS = ['all', 'hidden', 'shown', 'unjudged', 'passed', 'inherited'] as const

const clampThreshold = (v: unknown): number => {
  const n = Number(v)
  if (!Number.isFinite(n)) return 0.5
  return Math.min(Math.max(n, 0), 1)
}

const shapeDecision = (raw: unknown) => {
  const r = raw as Record<string, unknown>
  let embed: unknown = {}
  try {
    embed = JSON.parse(String(r['embed_json'] ?? '{}'))
  } catch {
    embed = {}
  }
  let perCriterion: unknown = null
  if (r['per_criterion_json']) {
    try {
      perCriterion = JSON.parse(String(r['per_criterion_json']))
    } catch {
      perCriterion = null
    }
  }
  const { embed_json: _e, per_criterion_json: _p, ...rest } = r
  return { ...rest, embed, perCriterion }
}
