import './env.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { encodeCursor, decodeCursor, InvalidCursorError } from '../src/util/cursor.js'

test('cursor round-trips an at-uri id', () => {
  const c = { ts: '2026-08-21T10:00:00.000Z', id: 'at://did:plc:abc/app.bsky.feed.post/3k2a|' }
  assert.deepEqual(decodeCursor(encodeCursor(c)), c)
})

test('cursor round-trips a repost composite id', () => {
  const c = {
    ts: '2026-08-21T10:00:00.000Z',
    id: 'at://did:plc:abc/app.bsky.feed.post/3k2a|at://did:plc:xyz/app.bsky.feed.repost/9z',
  }
  assert.deepEqual(decodeCursor(encodeCursor(c)), c)
})

test('undefined cursor decodes to null', () => {
  assert.equal(decodeCursor(undefined), null)
})

test('malformed cursors are rejected rather than silently coerced', () => {
  for (const bad of ['not-base64!!', Buffer.from('nosep').toString('base64url'),
                     Buffer.from('::onlyid').toString('base64url'),
                     Buffer.from('notadate::x').toString('base64url')]) {
    assert.throws(() => decodeCursor(bad), InvalidCursorError, `expected reject: ${bad}`)
  }
})
