// Imported first by every test file. ESM evaluates dependencies in declaration
// order, so setting these here lands before src/config.ts reads process.env.
//
// The dotenv opt-out keeps the suite hermetic: without it, whatever happens to be
// in the developer's .env decides whether these tests pass.
process.env['BLEATSKY_SKIP_DOTENV'] = '1'
process.env['FEEDGEN_HOSTNAME'] = 'bleatsky.test'
process.env['BLEATSKY_OWNER_DID'] = 'did:plc:owner'
process.env['BLEATSKY_DB_PATH'] = ':memory:'
process.env['FEED_GRACE_SECONDS'] = '300'
process.env['INGEST_ENABLED'] = '0'
process.env['BLEATSKY_SCHEMA_PATH'] = new URL('../../schema', import.meta.url).pathname
