import './env.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { migrate } from '../src/db.js'
import { config } from '../src/config.js'

const schemaDir = config.schemaPath

test('every migration in schema/ applies to a fresh database', () => {
  const db = new Database(':memory:')
  migrate(db, schemaDir)
  const applied = db.prepare(`SELECT name FROM migrations ORDER BY name`).all() as {
    name: string
  }[]
  const files = readdirSync(schemaDir).filter((f) => f.endsWith('.sql')).sort()
  assert.deepEqual(applied.map((r) => r.name), files)
})

test('migrations are idempotent — a second run is a no-op', () => {
  const db = new Database(':memory:')
  migrate(db, schemaDir)
  const before = db.prepare(`SELECT COUNT(*) c FROM migrations`).get() as { c: number }
  migrate(db, schemaDir)
  const after = db.prepare(`SELECT COUNT(*) c FROM migrations`).get() as { c: number }
  assert.equal(before.c, after.c)
})

test('a database already carrying data upgrades without losing it', () => {
  // The case that actually matters: an existing database has 001 applied and
  // thousands of rows in it. A migration that dropped or rebuilt a table would
  // pass every other test here and still lose a week of classifications.
  const dir = mkdtempSync(join(tmpdir(), 'bleatsky-migrate-'))
  const partial = join(dir, 'schema')
  mkdirSync(partial)
  const files = readdirSync(schemaDir).filter((f) => f.endsWith('.sql')).sort()
  const [first, ...rest] = files
  assert.ok(first, 'expected at least one migration')
  writeFileSync(join(partial, first), readFileSync(join(schemaDir, first), 'utf8'))

  const dbPath = join(dir, 'old.db')
  const db = new Database(dbPath)
  migrate(db, partial)

  db.prepare(
    `INSERT INTO posts (id, uri, cid, author_did, embed_json, raw_json, effective_ts, ingested_at)
     VALUES ('p1', 'at://x', 'c', 'did:plc:a', '{}', '{}', '2026-08-21T00:00:00Z', '2026-08-21T00:00:00Z')`,
  ).run()
  db.prepare(
    `INSERT INTO verdicts (post_id, criteria_version, hidden, per_criterion_json, model, created_at)
     VALUES ('p1', 'v1', 1, '{"c1":{"match":true}}', 'old-model', '2026-08-21T00:00:00Z')`,
  ).run()
  db.close()

  // Now apply the full set, as a redeploy would.
  const upgraded = new Database(dbPath)
  migrate(upgraded, schemaDir)

  const verdict = upgraded.prepare(`SELECT * FROM verdicts WHERE post_id = 'p1'`).get() as
    | Record<string, unknown>
    | undefined
  assert.ok(verdict, 'the pre-existing verdict survived')
  assert.equal(verdict['hidden'], 1)
  assert.equal(verdict['model'], 'old-model')
  assert.equal(verdict['note'], null, 'the new column defaults to null on old rows')
  assert.equal(
    (upgraded.prepare(`SELECT COUNT(*) c FROM posts`).get() as { c: number }).c,
    1,
    'posts survived',
  )
  assert.deepEqual(
    (upgraded.prepare(`SELECT name FROM migrations ORDER BY name`).all() as { name: string }[])
      .map((r) => r.name),
    files,
    'the already-applied migration was not re-run',
  )
  upgraded.close()
})

test('rest of the migration set is more than one file', () => {
  const files = readdirSync(schemaDir).filter((f) => f.endsWith('.sql'))
  assert.ok(files.length >= 2, 'this test only means something once 002 exists')
})
