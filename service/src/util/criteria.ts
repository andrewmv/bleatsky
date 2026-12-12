import { createHash } from 'node:crypto'
import type { DB } from '../db.js'
import { setMeta, getMeta } from '../db.js'

export type Criterion = {
  id: string
  question: string
  enabled: number
  threshold: number
  sort_order: number
}

export const listCriteria = (db: DB, onlyEnabled = false): Criterion[] =>
  db
    .prepare(
      `SELECT id, question, enabled, threshold, sort_order FROM criteria
       ${onlyEnabled ? 'WHERE enabled = 1' : ''}
       ORDER BY sort_order ASC, id ASC`,
    )
    .all() as Criterion[]

/**
 * Fingerprint of the *enabled* criteria set. Verdicts are keyed on this, so
 * editing a question, changing its threshold, or toggling it off invalidates the
 * affected cache entries by construction — no deletion, and the old verdicts stay
 * readable in the decision log.
 *
 * Disabled criteria are excluded deliberately: toggling one off and back on
 * returns to the previous version and reuses the verdicts already computed.
 */
export const computeCriteriaVersion = (criteria: Criterion[]): string => {
  const payload = criteria
    .filter((c) => c.enabled)
    .map((c) => ({ id: c.id, question: c.question, threshold: c.threshold }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 16)
}

/** Recomputes and stores the version. Call after any write to `criteria`. */
export const refreshCriteriaVersion = (db: DB): string => {
  const version = computeCriteriaVersion(listCriteria(db))
  setMeta(db, 'criteria_version', version)
  return version
}

/** The version the feed and the worker should currently be operating under. */
export const currentCriteriaVersion = (db: DB): string =>
  getMeta(db, 'criteria_version') ?? refreshCriteriaVersion(db)
