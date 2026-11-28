/**
 * Content-addressed PNG cache for build-time OG cards (review / tool cards). A card is rendered again
 * only when its SVG or render settings change. Stored under node_modules/.cache, which Vercel restores
 * between builds; a cold cache just renders everything, as before.
 */
import { createHash } from 'crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'

const DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'node_modules', '.cache', 'onda-og-cards')
mkdirSync(DIR, { recursive: true })
export const pngCacheStats = { hits: 0, misses: 0 }

export async function cachedPng(svg: string, settings: string, render: () => Promise<Buffer>): Promise<Buffer> {
  const file = join(DIR, `${createHash('sha1').update(settings).update('\0').update(svg).digest('hex')}.png`)
  if (existsSync(file)) { pngCacheStats.hits++; return readFileSync(file) }
  const png = await render()
  writeFileSync(file, png)
  pngCacheStats.misses++
  return png
}
