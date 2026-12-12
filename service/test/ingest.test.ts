import './env.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { AppBskyFeedDefs } from '@atproto/api'
import { openDb } from '../src/db.js'
import { toRow, insertRows } from '../src/ingest/timeline.js'
import { normalizeEmbed } from '../src/ingest/embed.js'

const NOW = new Date('2026-08-21T12:00:00.000Z')

const post = (over: Record<string, unknown> = {}) =>
  ({
    uri: 'at://did:plc:author/app.bsky.feed.post/abc',
    cid: 'bafycid',
    author: { did: 'did:plc:author', handle: 'author.bsky.social' },
    record: { text: 'hello world', langs: ['en'] },
    indexedAt: '2026-08-21T11:00:00.000Z',
    ...over,
  }) as unknown as AppBskyFeedDefs.PostView

test('a plain post takes its own indexedAt as the ordering key', () => {
  const row = toRow({ post: post() } as AppBskyFeedDefs.FeedViewPost, NOW)
  assert.equal(row?.effective_ts, '2026-08-21T11:00:00.000Z')
  assert.equal(row?.repost_uri, null)
  assert.equal(row?.text, 'hello world')
  assert.equal(row?.langs, '["en"]')
})

test('a repost takes the repost indexedAt, so it sorts where the client shows it', () => {
  const row = toRow(
    {
      post: post(),
      reason: {
        $type: 'app.bsky.feed.defs#reasonRepost',
        by: { did: 'did:plc:reposter', handle: 'r.bsky.social' },
        uri: 'at://did:plc:reposter/app.bsky.feed.repost/999',
        indexedAt: '2026-08-21T11:45:00.000Z',
      },
    } as unknown as AppBskyFeedDefs.FeedViewPost,
    NOW,
  )
  assert.equal(row?.effective_ts, '2026-08-21T11:45:00.000Z')
  assert.equal(row?.repost_uri, 'at://did:plc:reposter/app.bsky.feed.repost/999')
  assert.equal(row?.repost_by_did, 'did:plc:reposter')
})

test('an original and a repost of it are distinct rows', () => {
  const original = toRow({ post: post() } as AppBskyFeedDefs.FeedViewPost, NOW)
  const reposted = toRow(
    {
      post: post(),
      reason: {
        $type: 'app.bsky.feed.defs#reasonRepost',
        by: { did: 'did:plc:reposter' },
        uri: 'at://did:plc:reposter/app.bsky.feed.repost/999',
        indexedAt: '2026-08-21T11:45:00.000Z',
      },
    } as unknown as AppBskyFeedDefs.FeedViewPost,
    NOW,
  )
  assert.notEqual(original?.id, reposted?.id)
  assert.equal(original?.uri, reposted?.uri)
})

test('a repost with no uri still gets a distinct id', () => {
  // ReasonRepost.uri is optional in the lexicon; without a discriminator this
  // item would collide with the original post and be dropped by the insert.
  const row = toRow(
    {
      post: post(),
      reason: {
        $type: 'app.bsky.feed.defs#reasonRepost',
        by: { did: 'did:plc:reposter' },
        indexedAt: '2026-08-21T11:45:00.000Z',
      },
    } as unknown as AppBskyFeedDefs.FeedViewPost,
    NOW,
  )
  assert.equal(row?.repost_uri, null, 'no repost uri to attribute')
  assert.notEqual(row?.id, 'at://did:plc:author/app.bsky.feed.post/abc|')
})

test('an item with no usable post is skipped', () => {
  assert.equal(toRow({} as AppBskyFeedDefs.FeedViewPost, NOW), null)
})

test('re-ingesting does not reset ingested_at', () => {
  // ingested_at drives the fail-open grace period. If a backfill walk reset it,
  // a long-pending post would have its clock restarted on every pass and could
  // be held back indefinitely.
  const db = openDb(':memory:')
  const row = toRow({ post: post() } as AppBskyFeedDefs.FeedViewPost, NOW)!
  assert.equal(insertRows(db, [row]), 1)
  const later = { ...row, ingested_at: '2026-08-21T13:00:00.000Z' }
  assert.equal(insertRows(db, [later]), 0, 'second insert is a no-op')
  const stored = db.prepare(`SELECT ingested_at FROM posts WHERE id = ?`).get(row.id) as {
    ingested_at: string
  }
  assert.equal(stored.ingested_at, NOW.toISOString())
})

test('image embeds keep thumbnails and alt text', () => {
  const embed = normalizeEmbed(
    post({
      embed: {
        $type: 'app.bsky.embed.images#view',
        images: [
          { thumb: 'https://cdn/t1', fullsize: 'https://cdn/f1', alt: 'a protest sign' },
          { thumb: 'https://cdn/t2', alt: '' },
        ],
      },
    }),
  )
  assert.equal(embed.images.length, 2)
  assert.equal(embed.images[0]?.alt, 'a protest sign')
  assert.equal(embed.images[0]?.fullsize, 'https://cdn/f1')
})

test('external embeds keep the link card metadata', () => {
  const embed = normalizeEmbed(
    post({
      embed: {
        $type: 'app.bsky.embed.external#view',
        external: {
          uri: 'https://example.com/story',
          title: 'Headline',
          description: 'Standfirst',
          thumb: 'https://cdn/card',
        },
      },
    }),
  )
  assert.equal(embed.external?.title, 'Headline')
  assert.equal(embed.external?.thumb, 'https://cdn/card')
})

test('a quote post surfaces the quoted text and its media', () => {
  const embed = normalizeEmbed(
    post({
      embed: {
        $type: 'app.bsky.embed.record#view',
        record: {
          $type: 'app.bsky.embed.record#viewRecord',
          uri: 'at://did:plc:other/app.bsky.feed.post/q',
          author: { did: 'did:plc:other', handle: 'other.bsky.social' },
          value: { text: 'the quoted claim' },
          embeds: [
            { $type: 'app.bsky.embed.images#view', images: [{ thumb: 'https://cdn/q1', alt: 'chart' }] },
          ],
        },
      },
    }),
  )
  assert.equal(embed.quoted?.text, 'the quoted claim')
  assert.equal(embed.quoted?.authorHandle, 'other.bsky.social')
  assert.equal(embed.quoted?.images[0]?.alt, 'chart')
})

test('recordWithMedia keeps both the quote and the attached media', () => {
  const embed = normalizeEmbed(
    post({
      embed: {
        $type: 'app.bsky.embed.recordWithMedia#view',
        media: {
          $type: 'app.bsky.embed.images#view',
          images: [{ thumb: 'https://cdn/m1', alt: 'meme' }],
        },
        record: {
          $type: 'app.bsky.embed.record#view',
          record: {
            $type: 'app.bsky.embed.record#viewRecord',
            uri: 'at://did:plc:other/app.bsky.feed.post/q',
            author: { handle: 'other.bsky.social' },
            value: { text: 'quoted' },
          },
        },
      },
    }),
  )
  assert.equal(embed.images[0]?.alt, 'meme')
  assert.equal(embed.quoted?.text, 'quoted')
})

test('a blocked or missing quote target degrades to no quote', () => {
  const embed = normalizeEmbed(
    post({
      embed: {
        $type: 'app.bsky.embed.record#view',
        record: { $type: 'app.bsky.embed.record#viewBlocked', uri: 'at://x', blocked: true },
      },
    }),
  )
  assert.equal(embed.quoted, undefined)
})
