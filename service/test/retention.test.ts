import './env.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openDb } from '../src/db.js'
import { pruneOldPosts } from '../src/retention.js'

const NOW = new Date('2026-08-21T12:00:00.000Z')
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86400_000).toISOString()

const seed = (ages: number[]) => {
  const db = openDb(':memory:')
  const post = db.prepare(
    `INSERT INTO posts (id, uri, cid, author_did, embed_json, raw_json, effective_ts, ingested_at)
     VALUES (?, ?, 'c', 'did:plc:a', '{}', '{}', ?, ?)`,
  )
  const verdict = db.prepare(
    `INSERT INTO verdicts (post_id, criteria_version, hidden, per_criterion_json, model, created_at)
     VALUES (?, 'v1', 0, '{}', 'm', ?)`,
  )
  ages.forEach((d, i) => {
    post.run(`p${i}`, `at://p${i}`, daysAgo(d), daysAgo(d))
    verdict.run(`p${i}`, daysAgo(d))
  })
  return db
}

const count = (db: ReturnType<typeof openDb>, table: string) =>
  (db.prepare(`SELECT COUNT(*) c FROM ${table}`).get() as { c: number }).c

test('posts older than the horizon are deleted, newer ones kept', () => {
  const db = seed([1, 10, 29, 31, 400])
  const result = pruneOldPosts(db, { retentionDays: 30, now: NOW })
  assert.equal(result.posts, 2)
  assert.equal(count(db, 'posts'), 3)
})

test('verdicts are removed with their posts', () => {
  // Orphaned verdicts would keep the file growing even after the posts went.
  const db = seed([1, 400])
  const result = pruneOldPosts(db, { retentionDays: 30, now: NOW })
  assert.equal(result.verdicts, 1)
  assert.equal(count(db, 'verdicts'), 1, 'only the surviving post keeps its verdict')
})

test('a retention of zero disables pruning entirely', () => {
  const db = seed([1, 4000])
  assert.deepEqual(pruneOldPosts(db, { retentionDays: 0, now: NOW }), { posts: 0, verdicts: 0 })
  assert.equal(count(db, 'posts'), 2)
})

test('pruning is a no-op when nothing is old enough', () => {
  const db = seed([1, 2, 3])
  assert.deepEqual(pruneOldPosts(db, { retentionDays: 30, now: NOW }), { posts: 0, verdicts: 0 })
})

test('author overrides survive the posts that prompted them', () => {
  // An always-hide rule for an account must outlive that account's old posts.
  const db = seed([400])
  db.prepare(
    `INSERT INTO overrides (author_did, action, created_at) VALUES ('did:plc:a', 'force_hide', ?)`,
  ).run(daysAgo(400))
  pruneOldPosts(db, { retentionDays: 30, now: NOW })
  assert.equal(count(db, 'posts'), 0)
  assert.equal(count(db, 'overrides'), 1)
})

test('retention is measured on effective_ts, not ingest time', () => {
  // A backfill run today can pull in week-old posts; they should age out on when
  // they hit the timeline, not on when this service happened to notice them.
  const db = openDb(':memory:')
  db.prepare(
    `INSERT INTO posts (id, uri, cid, author_did, embed_json, raw_json, effective_ts, ingested_at)
     VALUES ('old', 'at://old', 'c', 'did:plc:a', '{}', '{}', ?, ?)`,
  ).run(daysAgo(90), daysAgo(0))
  assert.equal(pruneOldPosts(db, { retentionDays: 30, now: NOW }).posts, 1)
})
