import Database from 'better-sqlite3'
import { readdirSync, readFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { config } from './config.js'

export type DB = Database.Database

let handle: DB | null = null

/**
 * Opens the shared SQLite file and applies any migrations in schema/.
 *
 * The Python worker opens the same file concurrently, so WAL plus a generous
 * busy_timeout is load-bearing, not decoration: WAL lets the skeleton query read
 * while the worker writes verdicts, and busy_timeout absorbs the brief moments
 * where two writers collide.
 */
export const openDb = (path: string = config.dbPath): DB => {
  mkdirSync(dirname(path), { recursive: true })
  const db = new Database(path)
  db.pragma('journal_mode = WAL')
  db.pragma('busy_timeout = 5000')
  db.pragma('foreign_keys = ON')
  db.pragma('synchronous = NORMAL')
  migrate(db)
  return db
}

export const getDb = (): DB => {
  if (!handle) handle = openDb()
  return handle
}

export const migrate = (db: DB, schemaDir: string = config.schemaPath): void => {
  db.exec(`CREATE TABLE IF NOT EXISTS migrations (
    name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)`)
  const applied = new Set<string>(
    db.prepare(`SELECT name FROM migrations`).all().map((r) => (r as { name: string }).name),
  )
  const files = readdirSync(schemaDir).filter((f) => f.endsWith('.sql')).sort()
  for (const file of files) {
    if (applied.has(file)) continue
    const sql = readFileSync(join(schemaDir, file), 'utf8')
    // PRAGMA statements inside the file are fine; better-sqlite3 exec runs them all.
    db.exec(sql)
    db.prepare(`INSERT INTO migrations (name, applied_at) VALUES (?, ?)`).run(
      file,
      new Date().toISOString(),
    )
  }
}

export const getMeta = (db: DB, key: string): string | null => {
  const row = db.prepare(`SELECT value FROM meta WHERE key = ?`).get(key) as
    | { value: string }
    | undefined
  return row?.value ?? null
}

export const setMeta = (db: DB, key: string, value: string): void => {
  db.prepare(
    `INSERT INTO meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(key, value)
}
