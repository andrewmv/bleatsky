import { verifyJwt } from '@atproto/xrpc-server'
import { IdResolver, MemoryCache } from '@atproto/identity'
import type { Request } from 'express'
import { config } from './config.js'

const didCache = new MemoryCache()
export const idResolver = new IdResolver({ didCache })

export const GET_FEED_SKELETON = 'app.bsky.feed.getFeedSkeleton'

export type AuthResult =
  | { kind: 'owner'; did: string }
  | { kind: 'stranger'; did: string }
  | { kind: 'anonymous' }
  | { kind: 'invalid'; reason: string }

/** Resolves the signing key for a service-auth `iss`, which may carry a `#key` fragment. */
export type GetSigningKey = (did: string, forceRefresh: boolean) => Promise<string>

const resolveSigningKey: GetSigningKey = (did, forceRefresh) =>
  idResolver.did.resolveAtprotoKey(did.split('#')[0]!, forceRefresh)

/**
 * Verifies an AppView service-auth token and classifies the caller.
 *
 * The token is signed by the *requesting user's* repo signing key, so `iss` is
 * that user's DID and cannot be forged without their key. Comparing `iss` to the
 * configured owner DID is the entire privacy mechanism — the feed generator record
 * itself is public and cannot be hidden, so the gate has to live here.
 *
 * `getSigningKey` is injectable so the gate can be tested without a live DID.
 */
export const verifyRequester = async (
  jwt: string,
  getSigningKey: GetSigningKey = resolveSigningKey,
): Promise<AuthResult> => {
  let payload
  try {
    payload = await verifyJwt(
      jwt,
      config.serviceDid, // aud must be us
      GET_FEED_SKELETON, // lxm must bind the token to this method
      getSigningKey,
    )
  } catch (err) {
    return { kind: 'invalid', reason: err instanceof Error ? err.message : String(err) }
  }
  const did = payload.iss.split('#')[0]!
  return did === config.ownerDid ? { kind: 'owner', did } : { kind: 'stranger', did }
}

export const authenticate = async (req: Request): Promise<AuthResult> => {
  const header = req.headers.authorization
  if (!header?.startsWith('Bearer ')) return { kind: 'anonymous' }
  return verifyRequester(header.slice('Bearer '.length).trim())
}
