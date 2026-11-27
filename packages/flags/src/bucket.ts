import { createHash } from 'node:crypto'

/**
 * The rollout bucket of a user for a flag: the first 4 bytes of SHA-256(`flagKey:targetingKey`) read as
 * an unsigned big-endian integer, modulo 100. Pure and stable: the same pair gives the same bucket in
 * every process, on every machine and in every release.
 */
export function bucketOf(flagKey: string, targetingKey: string): number {
  return createHash('sha256').update(`${flagKey}:${targetingKey}`, 'utf8').digest().readUInt32BE(0) % 100
}

/** True when the user falls inside a rollout of `percent` percent. */
export function inRollout(flagKey: string, targetingKey: string, percent: number): boolean {
  return bucketOf(flagKey, targetingKey) < percent
}
