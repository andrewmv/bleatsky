import express from 'express'
import { config } from './config.js'
import { getDb } from './db.js'
import { xrpcRouter } from './feed/routes.js'
import { wellKnownRouter } from './wellKnown.js'
import { startIngester } from './ingest/timeline.js'
import { apiRouter } from './api/routes.js'
import { webRouter } from './web/routes.js'
import { startRetentionSweep } from './retention.js'

const main = async () => {
  const db = getDb()
  console.log(`[bleatsky] db ${config.dbPath}`)

  const app = express()
  app.set('trust proxy', true)
  app.use(express.json({ limit: '1mb' }))

  app.get('/health', (_req, res) => res.json({ ok: true, service: config.serviceDid }))
  app.use(wellKnownRouter())
  app.use(xrpcRouter())
  app.use('/api', apiRouter())
  app.use('/', webRouter())

  const server = app.listen(config.port, config.listenHost, () => {
    console.log(`[bleatsky] listening on ${config.listenHost}:${config.port}`)
    console.log(`[bleatsky] service did ${config.serviceDid}`)
  })

  const stopIngester = config.ingest.enabled ? await startIngester(db) : () => {}
  if (!config.ingest.enabled) console.log('[bleatsky] ingester disabled')
  const stopRetention = startRetentionSweep(db)
  console.log(
    `[bleatsky] feed window ${config.feed.windowHours}h, ` +
      `reclassify window ${config.reclassifyWindowHours}h`,
  )

  const shutdown = () => {
    console.log('[bleatsky] shutting down')
    stopIngester()
    stopRetention()
    server.close(() => {
      db.close()
      process.exit(0)
    })
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

main().catch((err) => {
  console.error('[bleatsky] fatal', err)
  process.exit(1)
})
