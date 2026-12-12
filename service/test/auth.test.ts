import './env.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Secp256k1Keypair } from '@atproto/crypto'
import { createServiceJwt } from '@atproto/xrpc-server'
import { verifyRequester, GET_FEED_SKELETON, type GetSigningKey } from '../src/auth.js'

const OWNER = 'did:plc:owner'
const STRANGER = 'did:plc:stranger'
const AUD = 'did:web:bleatsky.test'

const keys = new Map<string, Secp256k1Keypair>()

const keyFor = async (did: string): Promise<Secp256k1Keypair> => {
  let k = keys.get(did)
  if (!k) {
    k = await Secp256k1Keypair.create({ exportable: true })
    keys.set(did, k)
  }
  return k
}

/** Stands in for DID document resolution, returning the did:key we signed with. */
const stubResolver: GetSigningKey = async (did) => {
  const k = keys.get(did.split('#')[0]!)
  if (!k) throw new Error(`unknown did ${did}`)
  return k.did()
}

const mint = async (opts: {
  iss: string
  aud?: string
  lxm?: string | null
  exp?: number
}) =>
  createServiceJwt({
    iss: opts.iss,
    aud: opts.aud ?? AUD,
    lxm: opts.lxm === undefined ? GET_FEED_SKELETON : opts.lxm,
    ...(opts.exp !== undefined ? { exp: opts.exp } : {}),
    keypair: await keyFor(opts.iss),
  })

test('the owner is recognised', async () => {
  const res = await verifyRequester(await mint({ iss: OWNER }), stubResolver)
  assert.deepEqual(res, { kind: 'owner', did: OWNER })
})

test('another real user is a stranger, not an owner', async () => {
  const res = await verifyRequester(await mint({ iss: STRANGER }), stubResolver)
  assert.deepEqual(res, { kind: 'stranger', did: STRANGER })
})

test('a token minted for a different audience is rejected', async () => {
  const res = await verifyRequester(
    await mint({ iss: OWNER, aud: 'did:web:someone-else.example' }),
    stubResolver,
  )
  assert.equal(res.kind, 'invalid')
})

test('a token bound to a different method is rejected', async () => {
  const res = await verifyRequester(
    await mint({ iss: OWNER, lxm: 'app.bsky.feed.getAuthorFeed' }),
    stubResolver,
  )
  assert.equal(res.kind, 'invalid')
})

test('an expired token is rejected', async () => {
  const res = await verifyRequester(
    await mint({ iss: OWNER, exp: Math.floor(Date.now() / 1000) - 60 }),
    stubResolver,
  )
  assert.equal(res.kind, 'invalid')
})

test('a token signed by the wrong key is rejected', async () => {
  // The owner's DID claimed, but signed with the stranger's key.
  const jwt = await createServiceJwt({
    iss: OWNER,
    aud: AUD,
    lxm: GET_FEED_SKELETON,
    keypair: await keyFor(STRANGER),
  })
  const res = await verifyRequester(jwt, stubResolver)
  assert.equal(res.kind, 'invalid')
})

test('garbage is rejected rather than throwing', async () => {
  const res = await verifyRequester('not.a.jwt', stubResolver)
  assert.equal(res.kind, 'invalid')
})
