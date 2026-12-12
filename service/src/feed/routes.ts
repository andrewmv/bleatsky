import { Router } from 'express'
import { authenticate } from '../auth.js'
import { config } from '../config.js'
import { getDb } from '../db.js'
import { currentCriteriaVersion } from '../util/criteria.js'
import { decodeCursor, InvalidCursorError } from '../util/cursor.js'
import { describeFeedGenerator, feedUri } from './describe.js'
import { getSkeleton } from './skeleton.js'
import { shouldWake, wakeWorker } from './wake.js'

export const xrpcRouter = (): Router => {
  const router = Router()

  router.get('/xrpc/app.bsky.feed.describeFeedGenerator', (_req, res) => {
    res.json(describeFeedGenerator())
  })

  router.get('/xrpc/app.bsky.feed.getFeedSkeleton', async (req, res) => {
    const requested = req.query['feed']
    if (typeof requested === 'string' && requested !== feedUri()) {
      res.status(400).json({
        error: 'UnsupportedAlgorithm',
        message: 'this service hosts a single feed',
      })
      return
    }

    const auth = await authenticate(req)
    if (auth.kind !== 'owner') {
      // Deliberately 200-with-empty rather than 401. The feed generator record is
      // public and cannot be hidden, so the goal is for a stranger's client to
      // render a plain empty feed and learn nothing — not to hand back an error
      // that confirms there is something here worth probing.
      if (auth.kind === 'stranger') {
        console.warn(`[feed] non-owner request from ${auth.did}`)
      } else if (auth.kind === 'invalid') {
        console.warn(`[feed] rejected token: ${auth.reason}`)
      }
      res.json({ feed: [] })
      return
    }

    const rawLimit = Number(req.query['limit'] ?? config.feed.defaultLimit)
    const limit = Number.isFinite(rawLimit)
      ? Math.min(Math.max(Math.trunc(rawLimit), 1), config.feed.maxLimit)
      : config.feed.defaultLimit

    let cursor
    try {
      const raw = req.query['cursor']
      cursor = decodeCursor(typeof raw === 'string' ? raw : undefined)
    } catch (err) {
      if (err instanceof InvalidCursorError) {
        res.status(400).json({ error: 'InvalidRequest', message: err.message })
        return
      }
      throw err
    }

    const db = getDb()
    res.json(getSkeleton(db, { limit, cursor, criteriaVersion: currentCriteriaVersion(db) }))

    // After responding, never before: this must not add latency to the skeleton.
    if (shouldWake({ isOwner: true, hasCursor: cursor !== null })) {
      wakeWorker()
    }
  })

  return router
}
