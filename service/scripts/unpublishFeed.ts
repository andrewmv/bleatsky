/** Deletes the feed generator record. The service and its database are untouched. */
import { AtpAgent } from '@atproto/api'
import { config } from '../src/config.js'

const main = async () => {
  const { service, identifier, appPassword } = config.bsky
  if (!identifier || !appPassword) {
    throw new Error('set BSKY_IDENTIFIER and BSKY_APP_PASSWORD before unpublishing')
  }
  const agent = new AtpAgent({ service })
  await agent.login({ identifier, password: appPassword })
  await agent.com.atproto.repo.deleteRecord({
    repo: agent.session!.did,
    collection: 'app.bsky.feed.generator',
    rkey: config.recordName,
  })
  console.log(`deleted app.bsky.feed.generator/${config.recordName}`)
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
})
