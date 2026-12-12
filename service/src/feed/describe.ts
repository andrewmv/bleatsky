import { config } from '../config.js'

export const feedUri = (): string =>
  `at://${config.ownerDid}/app.bsky.feed.generator/${config.recordName}`

export const describeFeedGenerator = () => ({
  did: config.serviceDid,
  feeds: [{ uri: feedUri() }],
})
