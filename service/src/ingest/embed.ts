import type { AppBskyFeedDefs } from '@atproto/api'

/**
 * What the classifier actually needs from a post's embed, flattened out of the
 * lexicon's nested union types.
 *
 * The hydrated timeline view already carries CDN thumbnail URLs, alt text and
 * link-card metadata, so normalising here means the worker never has to resolve
 * blobs or construct cdn.bsky.app URLs itself.
 */
export type NormalizedImage = { url: string; fullsize?: string; alt: string }

export type NormalizedExternal = {
  uri: string
  title: string
  description: string
  thumb?: string
}

export type NormalizedEmbed = {
  images: NormalizedImage[]
  external?: NormalizedExternal
  video?: { thumbnail?: string; alt?: string }
  /** A quote post carries its own text and media, and both matter to the verdict. */
  quoted?: {
    uri: string
    authorHandle?: string
    text: string
    images: NormalizedImage[]
    external?: NormalizedExternal
  }
}

type Unknown = Record<string, unknown>

const asRecord = (v: unknown): Unknown | undefined =>
  v && typeof v === 'object' ? (v as Unknown) : undefined

const str = (v: unknown): string => (typeof v === 'string' ? v : '')

const imagesFrom = (embed: Unknown | undefined): NormalizedImage[] => {
  const list = embed?.['images']
  if (!Array.isArray(list)) return []
  return list.flatMap((raw) => {
    const img = asRecord(raw)
    const url = str(img?.['thumb'])
    if (!url) return []
    const fullsize = str(img?.['fullsize'])
    return [{ url, ...(fullsize ? { fullsize } : {}), alt: str(img?.['alt']) }]
  })
}

const externalFrom = (embed: Unknown | undefined): NormalizedExternal | undefined => {
  const ext = asRecord(embed?.['external'])
  const uri = str(ext?.['uri'])
  if (!uri) return undefined
  const thumb = str(ext?.['thumb'])
  return {
    uri,
    title: str(ext?.['title']),
    description: str(ext?.['description']),
    ...(thumb ? { thumb } : {}),
  }
}

const mediaInto = (target: NormalizedEmbed, media: Unknown | undefined): void => {
  const type = str(media?.['$type'])
  if (type.startsWith('app.bsky.embed.images')) {
    target.images.push(...imagesFrom(media))
  } else if (type.startsWith('app.bsky.embed.external')) {
    const ext = externalFrom(media)
    if (ext) target.external = ext
  } else if (type.startsWith('app.bsky.embed.video')) {
    const thumbnail = str(media?.['thumbnail'])
    const alt = str(media?.['alt'])
    target.video = { ...(thumbnail ? { thumbnail } : {}), ...(alt ? { alt } : {}) }
  }
}

const quotedFrom = (record: Unknown | undefined): NormalizedEmbed['quoted'] => {
  // app.bsky.embed.record#view wraps the quoted post in `.record`, which may
  // instead be a notFound/blocked/detached variant — all of which we skip.
  const view = asRecord(record?.['record'])
  if (!view) return undefined
  const type = str(view['$type'])
  if (type && !type.startsWith('app.bsky.embed.record#viewRecord')) return undefined

  const uri = str(view['uri'])
  if (!uri) return undefined

  const value = asRecord(view['value'])
  const author = asRecord(view['author'])
  const quoted: NonNullable<NormalizedEmbed['quoted']> = {
    uri,
    text: str(value?.['text']),
    images: [],
  }
  const handle = str(author?.['handle'])
  if (handle) quoted.authorHandle = handle

  // A quoted post's own media lives in `embeds`, an array of embed views.
  const embeds = view['embeds']
  if (Array.isArray(embeds)) {
    for (const raw of embeds) {
      const e = asRecord(raw)
      const eType = str(e?.['$type'])
      if (eType.startsWith('app.bsky.embed.images')) {
        quoted.images.push(...imagesFrom(e))
      } else if (eType.startsWith('app.bsky.embed.external')) {
        const ext = externalFrom(e)
        if (ext) quoted.external = ext
      }
    }
  }
  return quoted
}

export const normalizeEmbed = (post: AppBskyFeedDefs.PostView): NormalizedEmbed => {
  const out: NormalizedEmbed = { images: [] }
  const embed = asRecord(post.embed)
  if (!embed) return out

  const type = str(embed['$type'])
  if (type.startsWith('app.bsky.embed.recordWithMedia')) {
    mediaInto(out, asRecord(embed['media']))
    const quoted = quotedFrom(asRecord(embed['record']))
    if (quoted) out.quoted = quoted
  } else if (type.startsWith('app.bsky.embed.record')) {
    const quoted = quotedFrom(embed)
    if (quoted) out.quoted = quoted
  } else {
    mediaInto(out, embed)
  }
  return out
}
