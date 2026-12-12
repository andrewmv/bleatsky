import './env.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { shouldWake, resetWakeThrottle } from '../src/feed/wake.js'

const at = (ms: number) => ({ now: ms })

test('opening the feed as the owner wakes the worker', () => {
  resetWakeThrottle()
  assert.equal(shouldWake({ isOwner: true, hasCursor: false, ...at(1_000_000) }), true)
})

test('a stranger can never make us spend GPU time', () => {
  // The feed record is public, so unauthenticated and non-owner requests do reach
  // this endpoint. They must not be able to trigger a model load.
  resetWakeThrottle()
  assert.equal(shouldWake({ isOwner: false, hasCursor: false, ...at(1_000_000) }), false)
})

test('scrolling does not wake it, only opening does', () => {
  // A cursor means the client is paging an already-open feed. Every scroll firing
  // a wake would turn one session into a stream of them.
  resetWakeThrottle()
  assert.equal(shouldWake({ isOwner: true, hasCursor: true, ...at(1_000_000) }), false)
})

test('repeated opens inside the throttle window are dropped', () => {
  resetWakeThrottle()
  assert.equal(shouldWake({ isOwner: true, hasCursor: false, ...at(1_000_000) }), true)
  assert.equal(shouldWake({ isOwner: true, hasCursor: false, ...at(1_010_000) }), false)
})

test('a later open wakes it again', () => {
  resetWakeThrottle()
  assert.equal(shouldWake({ isOwner: true, hasCursor: false, ...at(1_000_000) }), true)
  assert.equal(shouldWake({ isOwner: true, hasCursor: false, ...at(1_040_000) }), true)
})

test('a rejected wake does not consume the throttle slot', () => {
  // A stranger's request arriving first must not suppress the owner's wake.
  resetWakeThrottle()
  assert.equal(shouldWake({ isOwner: false, hasCursor: false, ...at(1_000_000) }), false)
  assert.equal(shouldWake({ isOwner: true, hasCursor: false, ...at(1_000_100) }), true)
})

test('waking an unreachable worker returns instantly and never rejects', async () => {
  // The AppView is waiting on the skeleton response. An unhandled rejection here
  // would take the whole process down; a synchronous throw or an awaited fetch
  // would stall the feed behind a worker that is merely restarting.
  const { wakeWorker } = await import('../src/feed/wake.js')

  let unhandled: unknown = null
  const onUnhandled = (err: unknown) => {
    unhandled = err
  }
  process.on('unhandledRejection', onUnhandled)

  const started = process.hrtime.bigint()
  wakeWorker() // port 3901 is not listening in the test environment
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6

  // Deferred to setImmediate, so not even undici's ~52ms first-call
  // initialisation lands on the request path.
  assert.ok(elapsedMs < 5, `returned in ${elapsedMs.toFixed(1)}ms, must not block`)

  // Give the failed connection time to surface as a rejection if unhandled.
  await new Promise((r) => setTimeout(r, 300))
  process.off('unhandledRejection', onUnhandled)
  assert.equal(unhandled, null, 'the failure was swallowed, not propagated')
})
