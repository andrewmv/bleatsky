/**
 * Feed cursors are opaque to the AppView, so we choose the encoding.
 *
 * The pair (effective_ts, id) is the sort key, and the id tiebreak is not
 * cosmetic: several posts routinely share an indexedAt to the millisecond, and a
 * timestamp-only cursor would silently drop every item after the first one at a
 * colliding timestamp.
 */
export type Cursor = { ts: string; id: string }

export const encodeCursor = (c: Cursor): string =>
  Buffer.from(`${c.ts}::${c.id}`, 'utf8').toString('base64url')

export const decodeCursor = (raw: string | undefined): Cursor | null => {
  if (!raw) return null
  let decoded: string
  try {
    decoded = Buffer.from(raw, 'base64url').toString('utf8')
  } catch {
    throw new InvalidCursorError(raw)
  }
  // Split on the *first* '::' only — at-uris contain colons but never '::'.
  const sep = decoded.indexOf('::')
  if (sep === -1) throw new InvalidCursorError(raw)
  const ts = decoded.slice(0, sep)
  const id = decoded.slice(sep + 2)
  if (!ts || !id || Number.isNaN(Date.parse(ts))) throw new InvalidCursorError(raw)
  return { ts, id }
}

export class InvalidCursorError extends Error {
  constructor(raw: string) {
    super(`malformed cursor: ${raw.slice(0, 64)}`)
    this.name = 'InvalidCursorError'
  }
}
