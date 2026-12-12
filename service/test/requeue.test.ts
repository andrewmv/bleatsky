import './env.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { migrate } from '../src/db.js'
import { config } from '../src/config.js'
import { requeuePath, parseRequeueScope } from '../src/api/routes.js'
import { currentCriteriaVersion, refreshCriteriaVersion } from '../src/util/criteria.js'

test('the feed scope passes the feed window through explicitly', () => {
  assert.equal(requeuePath('feed', 24), '/requeue?scope=feed&window_hours=24')
  assert.equal(requeuePath('feed', 6), '/requeue?scope=feed&window_hours=6')
})

test('a feed window of zero becomes the unbounded scope, not a zero horizon', () => {
  // Passing 0 through would read as "nothing older than now" and requeue nothing,
  // which is the opposite of what FEED_WINDOW_HOURS=0 means.
  assert.equal(requeuePath('feed', 0), '/requeue?scope=all')
})

test('the other scopes are passed through untouched', () => {
  assert.equal(requeuePath('stale', 24), '/requeue?scope=stale')
  assert.equal(requeuePath('all', 24), '/requeue?scope=all')
  assert.equal(requeuePath('errors', 24), '/requeue?scope=errors')
})

test('an unknown scope falls back to the narrowest one', () => {
  // Defaulting to a wide scope would turn a typo into hours of GPU time.
  assert.equal(parseRequeueScope('nonsense'), 'stale')
  assert.equal(parseRequeueScope(''), 'stale')
  assert.equal(parseRequeueScope('feed'), 'feed')
})

test('editing criteria changes the version but queues nothing', () => {
  // The re-judging is always explicit: a criteria edit must not stampede the GPU.
  const db = new Database(':memory:')
  migrate(db, config.schemaPath)
  db.prepare(
    `INSERT INTO posts (id, uri, cid, author_did, embed_json, raw_json, effective_ts,
                        ingested_at, status)
     VALUES ('p1', 'at://p1', 'c', 'did:plc:a', '{}', '{}', ?, ?, 'classified')`,
  ).run(new Date().toISOString(), new Date().toISOString())

  const before = currentCriteriaVersion(db)
  db.prepare(
    `INSERT INTO criteria (id, question, enabled, threshold, sort_order, created_at, updated_at)
     VALUES ('c1', 'Is this an ad?', 1, 0.5, 0, ?, ?)`,
  ).run(new Date().toISOString(), new Date().toISOString())
  const after = refreshCriteriaVersion(db)

  assert.notEqual(before, after, 'the version moved')
  const status = db.prepare(`SELECT status FROM posts WHERE id = 'p1'`).get() as {
    status: string
  }
  assert.equal(status.status, 'classified', 'the post was not re-queued')
})
