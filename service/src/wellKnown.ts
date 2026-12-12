import { Router } from 'express'
import { config } from './config.js'

/**
 * did:web document. The AppView fetches this to learn where to send
 * getFeedSkeleton, so the `#bsky_fg` service id and `BskyFeedGenerator` type are
 * both load-bearing — the AppView looks the endpoint up by exactly those.
 */
export const wellKnownRouter = (): Router => {
  const router = Router()

  router.get('/.well-known/did.json', (_req, res) => {
    if (!config.serviceDid.endsWith(config.hostname)) {
      // A did:plc service DID isn't served from here; only did:web is self-hosted.
      res.sendStatus(404)
      return
    }
    res.json({
      '@context': ['https://www.w3.org/ns/did/v1'],
      id: config.serviceDid,
      service: [
        {
          id: '#bsky_fg',
          type: 'BskyFeedGenerator',
          serviceEndpoint: `https://${config.hostname}`,
        },
      ],
    })
  })

  return router
}
