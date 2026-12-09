import { createHash, createHmac } from 'node:crypto'
import type { DbValue } from '@factoria-js/database/contracts'

/** The columns a row's hash covers, in the order they are hashed. `created_at` is added as epoch milliseconds. */
export const CHAIN_FIELDS = ['log_name', 'description', 'event', 'subject_type', 'subject_id', 'causer_type', 'causer_id', 'properties', 'batch_id'] as const

/** Canonical JSON of a row's chained fields and its creation time in epoch milliseconds. Missing fields count as `null`. */
export function chainBody(values: Readonly<Record<string, DbValue | undefined>>, createdMs: number): string {
  return JSON.stringify([...CHAIN_FIELDS.map((field) => values[field] ?? null), createdMs])
}

/**
 * SHA-256 of the previous hash followed by the row's canonical body, or HMAC-SHA256 with `key` when one is given.
 * The first row of a chain has no previous hash, so it hashes the body alone.
 */
export function chainHash(key: string | undefined, prev: string | null, body: string): string {
  const payload = (prev ?? '') + body
  return key === undefined ? createHash('sha256').update(payload).digest('hex') : createHmac('sha256', key).update(payload).digest('hex')
}
