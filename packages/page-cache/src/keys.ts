import { createHash, randomUUID } from 'node:crypto'
import type { CacheStore } from '@factoria-js/cache'

/** Key of the generation that `clear()` bumps. */
export const ALL_GENERATION = 'page-cache:gen:all'

/** SHA-256 of `value` as hex: keeps keys short and free of characters a store may dislike. */
export const digest = (value: string): string => createHash('sha256').update(value).digest('hex')

/** Key of the generation of one path, bumped by `forget()`. */
export const pathGeneration = (path: string): string => `page-cache:gen:path:${digest(path)}`

/** Key of the generation of one tag, bumped by `flushTag()`. */
export const tagGeneration = (tag: string): string => `page-cache:gen:tag:${digest(tag)}`

/** Key under which a page is stored, from the material that tells pages apart. */
export const entryKey = (material: readonly unknown[]): string => `page-cache:entry:${digest(JSON.stringify(material))}`

/**
 * The current generation token. A missing token (first use, or a store that evicted it) is replaced by a
 * fresh random one, so entries written under an older token are never reachable again.
 */
export async function readGeneration(store: CacheStore, key: string): Promise<string> {
  const current = await store.get<string>(key)
  if (typeof current === 'string') return current
  await store.add(key, randomUUID())
  const made = await store.get<string>(key)
  // Still missing: no entry can match a token nobody holds, so this request is simply not served from cache.
  return typeof made === 'string' ? made : randomUUID()
}

/** Replaces a generation token, which makes every key built from the old one unreachable. */
export async function bumpGeneration(store: CacheStore, key: string): Promise<void> {
  await store.put(key, randomUUID())
}
