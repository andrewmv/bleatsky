/**
 * Creates or updates the app.bsky.feed.generator record in the owner's repo.
 *
 * This record is what makes the feed addressable — and it is unavoidably public.
 * Privacy comes from the DID check in the skeleton handler, not from here: anyone
 * can find and add this feed, they just get nothing back.
 *
 * Safe to re-run; it overwrites display metadata in place.
 */
import { readFileSync } from 'node:fs'
import { AtpAgent, type BlobRef } from '@atproto/api'
import { config } from '../src/config.js'

const displayName = process.env['FEEDGEN_DISPLAY_NAME'] || 'Bleatsky'
const description =
  process.env['FEEDGEN_DESCRIPTION'] ||
  'Private filtered mirror of my following timeline. Not useful to anyone else.'
const avatarPath = process.env['FEEDGEN_AVATAR_PATH']

const main = async () => {
  const { service, identifier, appPassword } = config.bsky
  if (!identifier || !appPassword) {
    throw new Error('set BSKY_IDENTIFIER and BSKY_APP_PASSWORD before publishing')
  }

  const agent = new AtpAgent({ service })
  await agent.login({ identifier, password: appPassword })

  if (agent.session?.did !== config.ownerDid) {
    throw new Error(
      `logged in as ${agent.session?.did} but BLEATSKY_OWNER_DID is ${config.ownerDid}. ` +
        'The record must live in the owner\'s repo or the feed will resolve to nothing.',
    )
  }

  let avatar: BlobRef | undefined
  if (avatarPath) {
    const bytes = readFileSync(avatarPath)
    const ext = avatarPath.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg'
    const res = await agent.com.atproto.repo.uploadBlob(bytes, { encoding: ext })
    avatar = res.data.blob
  }

  await agent.com.atproto.repo.putRecord({
    repo: agent.session.did,
    collection: 'app.bsky.feed.generator',
    rkey: config.recordName,
    record: {
      did: config.serviceDid,
      displayName,
      description,
      ...(avatar ? { avatar } : {}),
      createdAt: new Date().toISOString(),
    },
  })

  console.log(`published at://${agent.session.did}/app.bsky.feed.generator/${config.recordName}`)
  console.log(`pointing at ${config.serviceDid} (https://${config.hostname})`)
  console.log(`view: https://bsky.app/profile/${agent.session.did}/feed/${config.recordName}`)
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
})
