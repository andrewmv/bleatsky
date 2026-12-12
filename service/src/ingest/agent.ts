import { AtpAgent } from '@atproto/api'
import { config } from '../config.js'

let agent: AtpAgent | null = null

/**
 * Bluesky auth, deliberately confined to this one module.
 *
 * App passwords are deprecated in favour of OAuth but remain functional for
 * personal scripts. Keeping every credential concern behind `getAgent()` means the
 * eventual OAuth migration touches this file and nothing else.
 */
export const getAgent = async (): Promise<AtpAgent> => {
  if (agent) return agent
  const { service, identifier, appPassword } = config.bsky
  if (!identifier || !appPassword) {
    throw new Error('BSKY_IDENTIFIER and BSKY_APP_PASSWORD must be set to ingest the timeline')
  }
  const next = new AtpAgent({ service })
  await next.login({ identifier, password: appPassword })
  agent = next
  return agent
}

/** Drops the cached session so the next call re-logs-in. */
export const resetAgent = (): void => {
  agent = null
}
