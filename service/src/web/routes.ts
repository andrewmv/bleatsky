import { Router } from 'express'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))

/**
 * Locates web/ from either src/web/ (dev, via tsx) or dist/src/web/ (built).
 * Walking up beats hardcoding a depth, which silently differs between the two.
 */
const findAssetDir = (): string => {
  let dir = here
  for (let i = 0; i < 5; i++) {
    const candidate = join(dir, 'web')
    if (existsSync(join(candidate, 'index.html'))) return candidate
    dir = resolve(dir, '..')
  }
  throw new Error(`could not locate the web/ asset directory from ${here}`)
}

const assetDir = findAssetDir()

// Read once. These are static files and the UI is a single local user.
const assets = new Map<string, string>()
const read = (name: string): string => {
  let cached = assets.get(name)
  if (cached === undefined) {
    cached = readFileSync(join(assetDir, name), 'utf8')
    assets.set(name, cached)
  }
  return cached
}

export const webRouter = (): Router => {
  const router = Router()
  const serve = (path: string, file: string, type: string) =>
    router.get(path, (_req, res) => res.type(type).send(read(file)))

  serve('/', 'index.html', 'html')
  serve('/app.css', 'app.css', 'css')
  serve('/app.js', 'app.js', 'js')

  return router
}
