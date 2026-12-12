import './env.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { migrate } from '../src/db.js'
import { config } from '../src/config.js'
import { decisionFilterClause, DECISION_FILTERS } from '../src/api/routes.js'

const seeded = () => {
  const db = new Database(':memory:')
  migrate(db, config.schemaPath)
  const post = db.prepare(
    `INSERT INTO posts (id, uri, cid, author_did, embed_json, raw_json, effective_ts, ingested_at)
     VALUES (?, ?, 'c', 'did:plc:a', '{}', '{}', '2026-08-21T00:00:00Z', '2026-08-21T00:00:00Z')`,
  )
  const verdict = db.prepare(
    `INSERT INTO verdicts (post_id, criteria_version, hidden, per_criterion_json, model, created_at, note)
     VALUES (?, 'v1', ?, '{}', 'm', '2026-08-21T00:00:00Z', ?)`,
  )
  for (const [id, hidden, note] of [
    ['hid', 1, null],
    ['shown', 0, null],
    ['passed', 0, 'context_overflow_pass'],
  ] as [string, number, string | null][]) {
    post.run(id, `at://${id}`)
    verdict.run(id, hidden, note)
  }
  post.run('pending', 'at://pending') // no verdict
  return db
}

const idsFor = (filter: string): string[] => {
  const db = seeded()
  const rows = db
    .prepare(
      `SELECT p.id FROM posts p
         LEFT JOIN verdicts v ON v.post_id = p.id AND v.criteria_version = @version
        WHERE 1 = 1 ${decisionFilterClause(filter)}
        ORDER BY p.id`,
    )
    // The inherited clause resolves the source post's verdict against the current
    // criteria version, so every caller has to bind it.
    .all({ version: 'v1' }) as { id: string }[]
  db.close()
  return rows.map((r) => r.id)
}

test('each decision-log filter selects only its own rows', () => {
  assert.deepEqual(idsFor('hidden'), ['hid'])
  assert.deepEqual(idsFor('unjudged'), ['pending'])
  assert.deepEqual(idsFor('all'), ['hid', 'passed', 'pending', 'shown'])
})

test('the passed filter shows overflow passes and nothing else', () => {
  // This filter silently returned everything once, which looks like a working
  // filter while misreporting what it is showing.
  assert.deepEqual(idsFor('passed'), ['passed'])
})

test('an overflow pass counts as shown, not hidden', () => {
  assert.deepEqual(idsFor('shown'), ['passed', 'shown'])
})

test('every filter offered by the UI has a distinct predicate', () => {
  const clauses = DECISION_FILTERS.filter((f) => f !== 'all').map(decisionFilterClause)
  assert.equal(new Set(clauses).size, clauses.length, 'no two filters share a predicate')
  assert.ok(!clauses.includes(''), 'no real filter falls through to "everything"')
})

test('the inherited filter selects only posts hidden by inheritance', () => {
  const clause = decisionFilterClause('inherited')
  assert.match(clause, /EXISTS/, 'checks for a hidden source post')
  assert.match(clause, /reply_parent_uri/, 'covers replies')
  assert.match(clause, /quoted\.uri/, 'covers quote posts')
  assert.match(clause, /src\.id <> p\.id/, 'a post must not match itself')
})

test('an inherited-hidden post is selected by the inherited filter, not by chance', () => {
  const db = seeded()
  // A reply whose parent was hidden, but which is clean on its own words.
  db.prepare(
    `INSERT INTO posts (id, uri, cid, author_did, embed_json, raw_json, effective_ts,
                        ingested_at, reply_parent_uri)
     VALUES ('reply', 'at://reply', 'c', 'did:plc:b', '{}', '{}',
             '2026-08-21T00:00:00Z', '2026-08-21T00:00:00Z', 'at://hid')`,
  ).run()
  db.prepare(
    `INSERT INTO verdicts (post_id, criteria_version, hidden, per_criterion_json, model, created_at)
     VALUES ('reply', 'v1', 0, '{}', 'm', '2026-08-21T00:00:00Z')`,
  ).run()

  const ids = db
    .prepare(
      `SELECT p.id FROM posts p
         LEFT JOIN verdicts v ON v.post_id = p.id AND v.criteria_version = @version
        WHERE 1 = 1 ${decisionFilterClause('inherited')} ORDER BY p.id`,
    )
    .all({ version: 'v1' }) as { id: string }[]
  db.close()
  assert.deepEqual(ids.map((r) => r.id), ['reply'])
})
