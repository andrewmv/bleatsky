import { config } from '../config.js'

/**
 * Asks the worker to classify now, because the owner just opened the feed.
 *
 * Two rules govern this, both load-bearing:
 *
 * It is strictly fire-and-forget. The AppView is waiting on the skeleton response
 * and times out in seconds, so a worker that is down, slow, or mid-restart must not
 * be able to delay or fail the feed. Nothing here is awaited by the caller and every
 * error is swallowed.
 *
 * It cannot freshen the view that triggered it. Loading the model and classifying
 * takes minutes; this makes the *next* refresh clean. Holding the response open
 * until classification finished would simply break the feed.
 */

let lastSent = 0

/** Cheap local rate limit. The worker debounces authoritatively; this just avoids
 * pointless HTTP when the AppView calls us several times around one feed open. */
const MIN_INTERVAL_MS = 30_000

export const resetWakeThrottle = (): void => {
  lastSent = 0
}

export const shouldWake = (opts: {
  isOwner: boolean
  hasCursor: boolean
  now?: number
}): boolean => {
  if (!config.demandWake.enabled) return false
  // A stranger must never be able to make us spend GPU time.
  if (!opts.isOwner) return false
  // A cursor means scrolling an already-open feed, not opening it.
  if (opts.hasCursor) return false
  const now = opts.now ?? Date.now()
  if (now - lastSent < MIN_INTERVAL_MS) return false
  lastSent = now
  return true
}

export const wakeWorker = (): void => {
  // Deferred to the next tick so even fetch's synchronous setup lands after the
  // response has been flushed. Node initialises undici lazily on the first call,
  // measured at ~52ms; every later call is ~1ms. Neither belongs on a request path
  // the AppView is timing.
  setImmediate(() => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 2000)
    void fetch(`${config.worker.baseUrl}/wake?source=demand`, {
      method: 'POST',
      signal: controller.signal,
    })
      .then((res) => {
        if (!res.ok) console.warn(`[wake] worker returned ${res.status}`)
      })
      .catch((err) => {
        // Expected whenever the worker is restarting. Not the feed's problem.
        console.warn(`[wake] could not reach worker: ${err instanceof Error ? err.message : err}`)
      })
      .finally(() => clearTimeout(timer))
  })
}
