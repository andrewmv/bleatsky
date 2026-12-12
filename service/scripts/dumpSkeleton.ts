/**
 * Prints the feed skeleton straight from the database, bypassing auth.
 *
 * The HTTP endpoint requires a service-auth JWT signed by a real repo key, which
 * makes it awkward to assert on in an offline test. This exercises the same
 * `getSkeleton` query the endpoint uses, so an integration test can check what the
 * feed would actually serve.
 */
import { openDb } from '../src/db.js'
import { getSkeleton } from '../src/feed/skeleton.js'
import { currentCriteriaVersion } from '../src/util/criteria.js'
import { config } from '../src/config.js'

const db = openDb(config.dbPath)
const skeleton = getSkeleton(db, {
  limit: Number(process.argv[2] ?? 50),
  cursor: null,
  criteriaVersion: currentCriteriaVersion(db),
})
console.log(JSON.stringify(skeleton, null, 2))
