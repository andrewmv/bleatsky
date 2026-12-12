import './env.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openDb } from '../src/db.js'
import { getSkeleton } from '../src/feed/skeleton.js'
import { decodeCursor } from '../src/util/cursor.js'

const NOW = new Date('2026-08-21T12:00:00.000Z')
const iso = (minutesAgo: number) => new Date(NOW.getTime() - minutesAgo * 60_000).toISOString()

const VERSION = 'v1'

type Seed = {
  n: number
  minutesAgo: number
  ingestedMinutesAgo?: number
  repost?: string
  author?: string
  verdict?: boolean // true = hidden
}

const seed = (rows: Seed[]) => {
  const db = openDb(':memory:')
  const insert = db.prepare(
    `INSERT INTO posts (id, uri, cid, author_did, text, embed_json, raw_json,
                        effective_ts, ingested_at, status)
     VALUES (@id, @uri, @cid, @author, '', '{}', '{}', @ts, @ingested, @status)`,
  )
  const verdict = db.prepare(
    `INSERT INTO verdicts (post_id, criteria_version, hidden, per_criterion_json,
                           model, created_at)
     VALUES (?, ?, ?, '{}', 'test', ?)`,
  )
  for (const r of rows) {
    const uri = `at://did:plc:a/app.bsky.feed.post/${r.n}`
    const id = `${uri}|${r.repost ?? ''}`
    insert.run({
      id,
      uri,
      cid: `cid${r.n}`,
      author: r.author ?? 'did:plc:a',
      ts: iso(r.minutesAgo),
      ingested: iso(r.ingestedMinutesAgo ?? r.minutesAgo),
      status: r.verdict === undefined ? 'pending' : 'classified',
    })
    if (r.repost) {
      db.prepare(`UPDATE posts SET repost_uri = ? WHERE id = ?`).run(r.repost, id)
    }
    if (r.verdict !== undefined) verdict.run(id, VERSION, r.verdict ? 1 : 0, iso(0))
  }
  return db
}

const run = (db: ReturnType<typeof openDb>, limit = 10, cursor = null) =>
  getSkeleton(db, {
    limit,
    cursor,
    criteriaVersion: VERSION,
    now: NOW,
    windowHours: 0, // these tests are about visibility rules, not the window
  })

test('allowed posts appear newest first, hidden ones do not', () => {
  const db = seed([
    { n: 1, minutesAgo: 10, verdict: false },
    { n: 2, minutesAgo: 20, verdict: true },
    { n: 3, minutesAgo: 30, verdict: false },
  ])
  const { feed } = run(db)
  assert.deepEqual(
    feed.map((f) => f.post),
    ['at://did:plc:a/app.bsky.feed.post/1', 'at://did:plc:a/app.bsky.feed.post/3'],
  )
})

test('an unclassified post is held back inside the grace period', () => {
  const db = seed([{ n: 1, minutesAgo: 1 }])
  assert.equal(run(db).feed.length, 0)
})

test('an unclassified post fails open once the grace period elapses', () => {
  // Grace is 300s; this post was ingested 10 minutes ago and never classified.
  const db = seed([{ n: 1, minutesAgo: 10 }])
  assert.equal(run(db).feed.length, 1)
})

test('a post the worker gave up on fails open too', () => {
  const db = seed([{ n: 1, minutesAgo: 10 }])
  db.prepare(`UPDATE posts SET status = 'error'`).run()
  assert.equal(run(db).feed.length, 1)
})

test('a verdict under a different criteria version does not count', () => {
  const db = seed([{ n: 1, minutesAgo: 1, verdict: true }])
  // Held back: the stale verdict is invisible, and grace has not elapsed.
  assert.equal(getSkeleton(db, {
    limit: 10, cursor: null, criteriaVersion: 'v2', now: NOW, windowHours: 0,
  }).feed.length, 0)
})

test('reposts carry skeletonReasonRepost', () => {
  const repost = 'at://did:plc:b/app.bsky.feed.repost/xyz'
  const db = seed([{ n: 1, minutesAgo: 10, repost, verdict: false }])
  const { feed } = run(db)
  assert.deepEqual(feed[0]?.reason, {
    $type: 'app.bsky.feed.defs#skeletonReasonRepost',
    repost,
  })
})

test('a post-level force_show beats a hide verdict', () => {
  const db = seed([{ n: 1, minutesAgo: 10, verdict: true }])
  db.prepare(
    `INSERT INTO overrides (post_uri, action, created_at) VALUES (?, 'force_show', ?)`,
  ).run('at://did:plc:a/app.bsky.feed.post/1', iso(0))
  assert.equal(run(db).feed.length, 1)
})

test('an author-level force_hide beats an allow verdict', () => {
  const db = seed([{ n: 1, minutesAgo: 10, author: 'did:plc:noisy', verdict: false }])
  db.prepare(
    `INSERT INTO overrides (author_did, action, created_at) VALUES (?, 'force_hide', ?)`,
  ).run('did:plc:noisy', iso(0))
  assert.equal(run(db).feed.length, 0)
})

test('a post-level override beats an author-level one', () => {
  const db = seed([{ n: 1, minutesAgo: 10, author: 'did:plc:noisy', verdict: false }])
  db.prepare(
    `INSERT INTO overrides (author_did, action, created_at) VALUES (?, 'force_hide', ?)`,
  ).run('did:plc:noisy', iso(0))
  db.prepare(
    `INSERT INTO overrides (post_uri, action, created_at) VALUES (?, 'force_show', ?)`,
  ).run('at://did:plc:a/app.bsky.feed.post/1', iso(0))
  assert.equal(run(db).feed.length, 1)
})

test('paging with the returned cursor neither duplicates nor skips', () => {
  // Every post shares one timestamp: the case a timestamp-only cursor gets wrong.
  const db = seed(
    Array.from({ length: 25 }, (_, i) => ({ n: i, minutesAgo: 60, verdict: false })),
  )
  const collected: string[] = []
  let cursor: ReturnType<typeof decodeCursor> = null
  for (let page = 0; page < 10; page++) {
    const res = getSkeleton(db, { limit: 10, cursor, criteriaVersion: VERSION, now: NOW })
    collected.push(...res.feed.map((f) => f.post))
    if (!res.cursor) break
    cursor = decodeCursor(res.cursor)
  }
  assert.equal(collected.length, 25, 'every post is returned exactly once')
  assert.equal(new Set(collected).size, 25, 'no duplicates across pages')
})

test('the last page omits the cursor', () => {
  const db = seed([{ n: 1, minutesAgo: 10, verdict: false }])
  assert.equal(run(db, 10).cursor, undefined)
})

// ---------------------------------------------------------------------------
// Feed window: how far back the feed serves.
// ---------------------------------------------------------------------------

const windowed = (db: ReturnType<typeof openDb>, windowHours: number) =>
  getSkeleton(db, {
    limit: 50,
    cursor: null,
    criteriaVersion: VERSION,
    now: NOW,
    windowHours,
  })

test('the feed window excludes posts older than it', () => {
  const db = seed([
    { n: 1, minutesAgo: 10, verdict: false },
    { n: 2, minutesAgo: 45, verdict: false },
    { n: 3, minutesAgo: 90, verdict: false },
    { n: 4, minutesAgo: 60 * 26, verdict: false },
  ])
  assert.deepEqual(
    windowed(db, 1).feed.map((f) => f.post.slice(-1)),
    ['1', '2'],
    'one hour keeps only the two most recent',
  )
  assert.equal(windowed(db, 24).feed.length, 3, 'a day keeps everything but the 26h post')
})

test('a window of zero means no cutoff', () => {
  const db = seed([
    { n: 1, minutesAgo: 10, verdict: false },
    { n: 2, minutesAgo: 60 * 24 * 30, verdict: false },
  ])
  assert.equal(windowed(db, 0).feed.length, 2)
})

test('windowed-out posts are excluded, not deleted', () => {
  // Widening the window later has to bring them back — that is the whole reason
  // the serving window is separate from retention.
  const db = seed([{ n: 1, minutesAgo: 300, verdict: false }])
  assert.equal(windowed(db, 1).feed.length, 0)
  assert.equal(windowed(db, 24).feed.length, 1, 'still there, just not served')
  assert.equal(
    (db.prepare(`SELECT COUNT(*) c FROM posts`).get() as { c: number }).c,
    1,
    'the row was never removed',
  )
})

// ---------------------------------------------------------------------------
// Stale verdicts: what a post outside the re-classification window falls back to.
// ---------------------------------------------------------------------------

const withStaleVerdict = (hidden: boolean) => {
  const db = seed([{ n: 1, minutesAgo: 30 }])
  db.prepare(
    `INSERT INTO verdicts (post_id, criteria_version, hidden, per_criterion_json, model, created_at)
     VALUES (?, 'OLD_VERSION', ?, '{}', 'test', ?)`,
  ).run('at://did:plc:a/app.bsky.feed.post/1|', hidden ? 1 : 0, iso(30))
  db.prepare(`UPDATE posts SET status = 'classified'`).run()
  return db
}

test('a post judged under older criteria stays hidden rather than reverting to unfiltered', () => {
  // This is the behaviour that makes a bounded re-classification window usable:
  // without it, editing a criterion would unfilter the entire history at once.
  const db = withStaleVerdict(true)
  assert.equal(run(db).feed.length, 0)
})

test('a stale verdict that allowed the post still shows it', () => {
  assert.equal(run(withStaleVerdict(false)).feed.length, 1)
})

test('a current-version verdict wins over a stale one', () => {
  const db = withStaleVerdict(true)
  db.prepare(
    `INSERT INTO verdicts (post_id, criteria_version, hidden, per_criterion_json, model, created_at)
     VALUES (?, ?, 0, '{}', 'test', ?)`,
  ).run('at://did:plc:a/app.bsky.feed.post/1|', VERSION, iso(0))
  assert.equal(run(db).feed.length, 1, 're-judged as allowed, so shown')
})

test('the newest stale verdict wins when several versions exist', () => {
  const db = seed([{ n: 1, minutesAgo: 30 }])
  const id = 'at://did:plc:a/app.bsky.feed.post/1|'
  const insert = db.prepare(
    `INSERT INTO verdicts (post_id, criteria_version, hidden, per_criterion_json, model, created_at)
     VALUES (?, ?, ?, '{}', 'test', ?)`,
  )
  insert.run(id, 'v_oldest', 0, iso(200))
  insert.run(id, 'v_newer', 1, iso(100))
  assert.equal(run(db).feed.length, 0, 'the most recent judgement applies')
})

test('an override still beats a stale verdict', () => {
  const db = withStaleVerdict(true)
  db.prepare(
    `INSERT INTO overrides (post_uri, action, created_at) VALUES (?, 'force_show', ?)`,
  ).run('at://did:plc:a/app.bsky.feed.post/1', iso(0))
  assert.equal(run(db).feed.length, 1)
})

test('a post with no verdict at all still fails open after the grace period', () => {
  // The stale fallback must not swallow the fail-open valve.
  const db = seed([{ n: 1, minutesAgo: 30 }])
  assert.equal(run(db).feed.length, 1)
})

test('a self-repost appears alongside the original, as it does in Following', () => {
  // getTimeline returns an author's repost of their own post as a separate
  // timeline item, so the mirror emits the same post URI twice — once bare, once
  // with a repost reason. That reads like a paging duplicate and is not one; the
  // feed item is the (post, reason) pair, not the URI.
  const uri = 'at://did:plc:a/app.bsky.feed.post/1'
  const repost = 'at://did:plc:a/app.bsky.feed.repost/xyz'
  const db = seed([
    { n: 1, minutesAgo: 40, verdict: false },
    { n: 1, minutesAgo: 10, repost, verdict: false },
  ])

  const { feed } = run(db)
  assert.equal(feed.length, 2, 'both timeline entries are served')
  assert.deepEqual(feed.map((f) => f.post), [uri, uri])

  const keys = feed.map((f) => `${f.post}|${f.reason?.repost ?? ''}`)
  assert.equal(new Set(keys).size, 2, 'they are distinct feed items')
  assert.equal(feed.filter((f) => f.reason).length, 1, 'exactly one carries the repost reason')
})

// ---------------------------------------------------------------------------
// Inheritance: a post that points at something hidden is hidden too.
// ---------------------------------------------------------------------------

/** Seeds a source post with a verdict, and something pointing at it. */
const pointingAt = (opts: {
  sourceHidden: boolean | null
  link: 'reply' | 'quote' | 'repost'
}) => {
  const db = openDb(':memory:')
  const srcUri = 'at://did:plc:src/app.bsky.feed.post/parent'
  const insert = db.prepare(
    `INSERT INTO posts (id, uri, cid, author_did, text, embed_json, raw_json,
                        effective_ts, ingested_at, status, reply_parent_uri, repost_uri)
     VALUES (@id, @uri, 'c', @author, '', @embed, '{}', @ts, @ts, 'classified', @parent, @repost)`,
  )
  const verdict = db.prepare(
    `INSERT INTO verdicts (post_id, criteria_version, hidden, per_criterion_json, model, created_at)
     VALUES (?, ?, ?, '{}', 'test', ?)`,
  )

  insert.run({
    id: `${srcUri}|`, uri: srcUri, author: 'did:plc:src', embed: '{}',
    ts: iso(30), parent: null, repost: null,
  })
  if (opts.sourceHidden !== null) {
    verdict.run(`${srcUri}|`, VERSION, opts.sourceHidden ? 1 : 0, iso(30))
  }

  // The pointing post is judged clean on its own words — that is the case that
  // matters, since inheritance has to override its own verdict.
  const own = 'at://did:plc:other/app.bsky.feed.post/child'
  if (opts.link === 'repost') {
    // A repost is the *same* post arriving again as a separate timeline item.
    insert.run({
      id: `${srcUri}|at://did:plc:r/app.bsky.feed.repost/1`, uri: srcUri,
      author: 'did:plc:src', embed: '{}', ts: iso(10), parent: null,
      repost: 'at://did:plc:r/app.bsky.feed.repost/1',
    })
    verdict.run(`${srcUri}|at://did:plc:r/app.bsky.feed.repost/1`, VERSION, 0, iso(10))
  } else {
    insert.run({
      id: `${own}|`, uri: own, author: 'did:plc:other', ts: iso(10),
      embed: opts.link === 'quote' ? JSON.stringify({ quoted: { uri: srcUri } }) : '{}',
      parent: opts.link === 'reply' ? srcUri : null,
      repost: null,
    })
    verdict.run(`${own}|`, VERSION, 0, iso(10))
  }
  return db
}

const shown = (db: ReturnType<typeof openDb>) => run(db).feed.length

test('a reply to a hidden post is hidden, whatever it says itself', () => {
  assert.equal(shown(pointingAt({ sourceHidden: true, link: 'reply' })), 0)
})

test('a quote of a hidden post is hidden', () => {
  // e.g. "couldn't have said it better myself" quoting a post that was hidden as
  // political promotion. The quote promotes nothing by itself, so the model shows
  // it — correctly, in isolation.
  assert.equal(shown(pointingAt({ sourceHidden: true, link: 'quote' })), 0)
})

test('a repost of a hidden post is hidden', () => {
  // An original and its repost are separate rows classified independently, so
  // they could disagree about identical content.
  assert.equal(shown(pointingAt({ sourceHidden: true, link: 'repost' })), 0)
})

test('replies to a post that was NOT hidden are still shown', () => {
  // The rule only ever hides. Pointing at a clean post must not filter anything.
  assert.equal(shown(pointingAt({ sourceHidden: false, link: 'reply' })), 2)
  assert.equal(shown(pointingAt({ sourceHidden: false, link: 'quote' })), 2)
})

test('pointing at a post that has not been judged yet changes nothing', () => {
  // sourceHidden null = no verdict. The pointing post keeps its own verdict; the
  // unjudged source fails open on its own timer.
  assert.equal(shown(pointingAt({ sourceHidden: null, link: 'reply' })), 2)
})

test('a post-level force_show still beats inheritance', () => {
  const db = pointingAt({ sourceHidden: true, link: 'quote' })
  db.prepare(
    `INSERT INTO overrides (post_uri, action, created_at) VALUES (?, 'force_show', ?)`,
  ).run('at://did:plc:other/app.bsky.feed.post/child', iso(0))
  assert.equal(shown(db), 1, 'the manual rule wins')
})

test('inheritance can be turned off', () => {
  const db = pointingAt({ sourceHidden: true, link: 'reply' })
  assert.equal(
    getSkeleton(db, {
      limit: 10, cursor: null, criteriaVersion: VERSION, now: NOW,
      windowHours: 0, inheritHidden: false,
    }).feed.length,
    1,
  )
})

test('a post does not hide itself', () => {
  // The uri match has to exclude the row's own id, or every hidden post would
  // trivially satisfy its own inheritance check — harmless here, but it would
  // mask bugs in the other branches.
  const db = openDb(':memory:')
  db.prepare(
    `INSERT INTO posts (id, uri, cid, author_did, text, embed_json, raw_json,
                        effective_ts, ingested_at, status)
     VALUES ('at://solo|', 'at://solo', 'c', 'did:plc:a', '', '{}', '{}', ?, ?, 'classified')`,
  ).run(iso(10), iso(10))
  db.prepare(
    `INSERT INTO verdicts (post_id, criteria_version, hidden, per_criterion_json, model, created_at)
     VALUES ('at://solo|', ?, 0, '{}', 'test', ?)`,
  ).run(VERSION, iso(10))
  assert.equal(shown(db), 1)
})

test('inheritance follows the same verdict precedence as the post itself', () => {
  // The source was hidden under criteria that have since been changed, and is
  // judged CLEAN under the current ones. The feed shows the source, so it must
  // show the reply too. Matching any hidden verdict would hide a reply whose
  // parent is on screen — which is how this first shipped, and it would have
  // hidden 119 posts under a criterion that had been disabled.
  const db = openDb(':memory:')
  const srcUri = 'at://did:plc:src/app.bsky.feed.post/p'
  db.prepare(
    `INSERT INTO posts (id, uri, cid, author_did, text, embed_json, raw_json,
                        effective_ts, ingested_at, status, reply_parent_uri)
     VALUES (@id, @uri, 'c', 'did:plc:a', '', '{}', '{}', @ts, @ts, 'classified', @parent)`,
  ).run({ id: `${srcUri}|`, uri: srcUri, ts: iso(30), parent: null })
  db.prepare(
    `INSERT INTO posts (id, uri, cid, author_did, text, embed_json, raw_json,
                        effective_ts, ingested_at, status, reply_parent_uri)
     VALUES ('reply|', 'at://reply', 'c', 'did:plc:b', '', '{}', '{}', ?, ?, 'classified', ?)`,
  ).run(iso(10), iso(10), srcUri)

  const verdict = db.prepare(
    `INSERT INTO verdicts (post_id, criteria_version, hidden, per_criterion_json, model, created_at)
     VALUES (?, ?, ?, '{}', 'test', ?)`,
  )
  verdict.run(`${srcUri}|`, 'OLD_VERSION', 1, iso(300)) // hidden under old criteria
  verdict.run(`${srcUri}|`, VERSION, 0, iso(20)) //        cleared under current ones
  verdict.run('reply|', VERSION, 0, iso(10))

  assert.equal(run(db).feed.length, 2, 'both the source and its reply are shown')
})

test('inheritance does use a stale verdict when there is no current one', () => {
  // Consistency the other way: with no current-version verdict the feed falls back
  // to the source's most recent one and hides it, so the reply must follow.
  const db = openDb(':memory:')
  const srcUri = 'at://did:plc:src/app.bsky.feed.post/p'
  db.prepare(
    `INSERT INTO posts (id, uri, cid, author_did, text, embed_json, raw_json,
                        effective_ts, ingested_at, status, reply_parent_uri)
     VALUES (@id, @uri, 'c', 'did:plc:a', '', '{}', '{}', @ts, @ts, 'classified', @parent)`,
  ).run({ id: `${srcUri}|`, uri: srcUri, ts: iso(30), parent: null })
  db.prepare(
    `INSERT INTO posts (id, uri, cid, author_did, text, embed_json, raw_json,
                        effective_ts, ingested_at, status, reply_parent_uri)
     VALUES ('reply|', 'at://reply', 'c', 'did:plc:b', '', '{}', '{}', ?, ?, 'classified', ?)`,
  ).run(iso(10), iso(10), srcUri)
  db.prepare(
    `INSERT INTO verdicts (post_id, criteria_version, hidden, per_criterion_json, model, created_at)
     VALUES (?, 'OLD_VERSION', 1, '{}', 'test', ?)`,
  ).run(`${srcUri}|`, iso(300))
  db.prepare(
    `INSERT INTO verdicts (post_id, criteria_version, hidden, per_criterion_json, model, created_at)
     VALUES ('reply|', ?, 0, '{}', 'test', ?)`,
  ).run(VERSION, iso(10))

  assert.equal(run(db).feed.length, 0, 'source hidden by fallback, reply follows')
})
