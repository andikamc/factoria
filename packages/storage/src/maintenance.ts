import { createHash, randomBytes } from 'node:crypto'
import { FactoriaError, mapConcurrent } from '@factoria-js/core'
import type { Disk } from './contracts.ts'
import { normalizePath } from './paths.ts'

/** Options of `setVisibilityMany`. */
export interface SetVisibilityManyOptions {
  /** The visibility every path should have. */
  readonly visibility: 'public' | 'private'
  /** Paths handled at once. Default 8. */
  readonly concurrency?: number
  /** Only count the paths that would change; `setVisibility` is never called. Default true. */
  readonly dryRun?: boolean
  /** Stops starting new paths; the call then rejects with `signal.reason`. */
  readonly signal?: AbortSignal
}

/** What `setVisibilityMany` did, or would do on a dry run. */
export interface VisibilityReport {
  /** Paths whose current visibility was read. */
  readonly checked: number
  /** Paths whose visibility was changed (always 0 on a dry run). */
  readonly changed: number
  /** Paths that differ from the requested visibility: counted on a dry run; on a real run, the paths that were changed. */
  readonly wouldChange: number
  /** Paths that could not be read or changed, in input order. The other paths carry on. */
  readonly failed: readonly { readonly path: string; readonly error: unknown }[]
}

/** Options of `quarantine`. */
export interface QuarantineOptions {
  /** Folder that holds the runs. Default `quarantine`. */
  readonly folder?: string
  /** Name of this run's folder, one path segment. Default: the UTC time `yyyyMMddTHHmmssZ`, then `-` and 6 random hex digits. */
  readonly runId?: string
  /** JSON-serialisable data stored with each entry of the manifest, computed from the path. */
  readonly data?: (path: string) => unknown
  /** Writes the copies and the manifest, then deletes the originals. Default false: returns the plan only. */
  readonly apply?: boolean
  /** Checked before each file; when aborted, the copies made so far are removed and no original is deleted. */
  readonly signal?: AbortSignal
}

/** One quarantined file in a manifest. */
export interface QuarantineEntry {
  /** The original path on the disk. */
  readonly path: string
  /** Where the copy lives: `<folder>/<runId>/<path>`. */
  readonly quarantined: string
  /** Size in bytes of the original, verified against the copy. */
  readonly size: number
  /** Lowercase hex SHA-256 of the original, when the copy was verified by checksum. */
  readonly checksum?: string
  /** Original visibility of the file, recorded when the disk has `getVisibility`. */
  readonly visibility?: 'public' | 'private'
  /** The value of `options.data` for this path, when given. */
  readonly data?: unknown
}

/** The `manifest.json` written at the root of a quarantine run. */
export interface QuarantineManifest {
  /** Format version; only 1 is read. */
  readonly version: 1
  /** The run's folder name. */
  readonly runId: string
  /** ISO-8601 UTC time the manifest was written. */
  readonly createdAt: string
  /** One entry per quarantined file. */
  readonly entries: readonly QuarantineEntry[]
}

/** What `quarantine` did, or would do on a dry run. */
export interface QuarantineReport {
  /** The run's folder name. */
  readonly runId: string
  /** Where the manifest is (or would be) written. `undefined` when nothing is, or would be, quarantined. */
  readonly manifestPath: string | undefined
  /** Originals moved to quarantine. With `apply: false`, the plan: what would move. */
  readonly moved: readonly { readonly path: string; readonly quarantined: string }[]
  /** Paths that do not exist, so there is nothing to quarantine. */
  readonly skipped: readonly { readonly path: string; readonly reason: 'missing' }[]
  /** Paths whose copy failed verification or could not be made; their originals are kept. */
  readonly failed: readonly { readonly path: string; readonly error: unknown }[]
}

/** Options of `restoreQuarantine`. */
export interface RestoreOptions {
  /** Copies the files back and deletes the quarantined copies. Default false: returns the plan only. */
  readonly apply?: boolean
  /** Overrides the visibility recorded in the manifest when restoring each file. */
  readonly visibility?: 'public' | 'private'
}

/** What `restoreQuarantine` did, or would do on a dry run. */
export interface RestoreReport {
  /** Paths written back. With `apply: false`, the plan: what would be restored. */
  readonly restored: readonly string[]
  /** Paths whose original exists again, so they are left alone. */
  readonly skipped: readonly { readonly path: string; readonly reason: 'exists' }[]
  /** Paths whose restored copy failed verification or could not be copied; the quarantined copy is kept. */
  readonly failed: readonly { readonly path: string; readonly error: unknown }[]
}

function unsafe(reason: string, cause?: unknown): never {
  throw new FactoriaError('FCT_E104', `Unsafe quarantine request: ${reason}.`, { meta: { reason }, expose: false, ...(cause === undefined ? {} : { cause }) })
}

/** The disk's own function for `key`, bound to it. FCT_E140 naming the operation when the disk lacks it. */
function operation<K extends keyof Disk>(disk: Disk, key: K): NonNullable<Disk[K]> {
  const value: unknown = disk[key]
  if (typeof value !== 'function') throw new FactoriaError('FCT_E140', `The storage disk does not support "${String(key)}".`, { meta: { operation: String(key) } })
  return value.bind(disk) as NonNullable<Disk[K]>
}

/**
 * Changes the visibility of many paths, with at most `concurrency` in flight. A path that cannot be read or changed
 * is recorded in `failed` and the others carry on. With `dryRun` (the default) nothing is changed. Needs
 * `getVisibility` and `setVisibility` on the disk (FCT_E140 otherwise).
 */
export async function setVisibilityMany(disk: Disk, paths: readonly string[], options: SetVisibilityManyOptions): Promise<VisibilityReport> {
  const getVisibility = operation(disk, 'getVisibility')
  const setVisibility = operation(disk, 'setVisibility')
  const dryRun = options.dryRun ?? true
  type Outcome = { readonly read: boolean; readonly change: 'none' | 'would' | 'changed' | 'failed'; readonly error?: unknown }
  const outcomes = await mapConcurrent(
    paths,
    options.concurrency ?? 8,
    async (path): Promise<Outcome> => {
      let current: 'public' | 'private'
      try {
        current = await getVisibility(path)
      } catch (error) {
        return { read: false, change: 'failed', error }
      }
      if (current === options.visibility) return { read: true, change: 'none' }
      if (dryRun) return { read: true, change: 'would' }
      try {
        await setVisibility(path, options.visibility, options.signal === undefined ? undefined : { signal: options.signal })
        return { read: true, change: 'changed' }
      } catch (error) {
        return { read: true, change: 'failed', error }
      }
    },
    { signal: options.signal },
  )
  const report = { checked: 0, changed: 0, wouldChange: 0, failed: [] as { path: string; error: unknown }[] }
  outcomes.forEach((outcome, index) => {
    if (outcome.read) report.checked++
    if (outcome.change === 'changed') report.changed++
    if (outcome.change === 'would') report.wouldChange++
    if (outcome.change === 'failed') report.failed.push({ path: paths[index] ?? '', error: outcome.error })
  })
  return report
}

/** `yyyyMMddTHHmmssZ-xxxxxx`: the UTC time and 6 random hex digits. */
function defaultRunId(now: Date = new Date()): string {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')
  return `${stamp}-${randomBytes(3).toString('hex')}`
}

/** A run id must be one path segment, so it cannot reach another folder. */
function runSegment(runId: string): string {
  const clean = normalizePath(runId)
  if (clean !== runId || clean.includes('/')) unsafe('the run id must be a single path segment')
  return clean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Validates a manifest read from the run folder `base` in full, before any file is touched. */
function parseManifest(bytes: Uint8Array, base: string): QuarantineManifest {
  let value: unknown
  try {
    value = JSON.parse(new TextDecoder().decode(bytes))
  } catch (cause) {
    unsafe('the manifest is not valid JSON', cause)
  }
  if (!isRecord(value) || value.version !== 1 || typeof value.runId !== 'string' || typeof value.createdAt !== 'string' || !Array.isArray(value.entries)) {
    unsafe('the manifest has an unknown format')
  }
  if (value.runId !== base.slice(base.lastIndexOf('/') + 1)) unsafe('the manifest runId does not match its folder')
  const entries = value.entries.map((entry: unknown): QuarantineEntry => {
    if (!isRecord(entry) || typeof entry.path !== 'string' || typeof entry.quarantined !== 'string' || typeof entry.size !== 'number' || !Number.isSafeInteger(entry.size) || entry.size < 0) {
      unsafe('an entry is malformed')
    }
    if (entry.checksum !== undefined && typeof entry.checksum !== 'string') unsafe('an entry checksum is not a string')
    if (entry.visibility !== undefined && entry.visibility !== 'public' && entry.visibility !== 'private') unsafe('an entry visibility is invalid')
    const path = normalizePath(entry.path)
    if (entry.quarantined !== `${base}/${path}`) unsafe('an entry points outside the run folder of its manifest')
    return { path, quarantined: entry.quarantined, size: entry.size, checksum: entry.checksum, ...(entry.visibility === undefined ? {} : { visibility: entry.visibility }), data: entry.data }
  })
  return { version: 1, runId: value.runId, createdAt: value.createdAt, entries }
}

/**
 * Moves files out of the way without losing them. Each file is copied to `<folder>/<runId>/<path>`, and the copy is
 * verified against the original by size and SHA-256. Only after every verified copy is listed in `manifest.json` is
 * each original deleted. A file whose copy does not verify keeps its original. With `apply: false` nothing is
 * written and the plan is returned. Needs `copy`, `stat`, `stream` and `put` on the disk (FCT_E140 otherwise).
 */
export async function quarantine(disk: Disk, paths: readonly string[], options: QuarantineOptions = {}): Promise<QuarantineReport> {
  const folder = normalizePath(options.folder ?? 'quarantine')
  const runId = options.runId === undefined ? defaultRunId() : runSegment(options.runId)
  const base = `${folder}/${runId}`
  const manifestPath = `${base}/manifest.json`
  const exists = operation(disk, 'exists')
  const stat = operation(disk, 'stat')
  const stream = operation(disk, 'stream')
  const copy = operation(disk, 'copy')
  const put = operation(disk, 'put')
  const remove = operation(disk, 'delete')
  const getVisibility = typeof disk.getVisibility === 'function' ? disk.getVisibility.bind(disk) : undefined

  const fingerprint = async (path: string): Promise<{ size: number; checksum: string }> => {
    const size = (await stat(path)).size
    const hash = createHash('sha256')
    for await (const chunk of await stream(path)) hash.update(chunk)
    return { size, checksum: hash.digest('hex') }
  }

  const unique = [...new Set(paths.map((path) => normalizePath(path)))]
  const skipped: { path: string; reason: 'missing' }[] = []
  const plan: { path: string; quarantined: string }[] = []
  for (const path of unique) {
    if (await exists(path)) plan.push({ path, quarantined: `${base}/${path}` })
    else skipped.push({ path, reason: 'missing' })
  }
  if (options.apply !== true) return { runId, manifestPath: plan.length > 0 ? manifestPath : undefined, moved: plan, skipped, failed: [] }

  const failed: { path: string; error: unknown }[] = []
  const verified: QuarantineEntry[] = []
  const moved: { path: string; quarantined: string }[] = []
  try {
    for (const item of plan) {
      options.signal?.throwIfAborted()
      try {
        const source = await fingerprint(item.path)
        const visibility = getVisibility === undefined ? undefined : await getVisibility(item.path)
        await copy(item.path, item.quarantined)
        const copied = await fingerprint(item.quarantined)
        if (copied.size !== source.size || copied.checksum !== source.checksum) throw new Error(`the copy of ${item.path} does not match the original`)
        verified.push({
          path: item.path,
          quarantined: item.quarantined,
          size: source.size,
          checksum: source.checksum,
          ...(visibility === undefined ? {} : { visibility }),
          ...(options.data === undefined ? {} : { data: options.data(item.path) }),
        })
      } catch (error) {
        // The copy is in this run's folder only, so removing it never touches an original.
        failed.push({ path: item.path, error })
        await remove(item.quarantined).catch(() => undefined)
      }
    }
    if (verified.length === 0) return { runId, manifestPath: undefined, moved, skipped, failed }
    const manifest: QuarantineManifest = { version: 1, runId, createdAt: new Date().toISOString(), entries: verified }
    await put(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { contentType: 'application/json' })
  } catch (error) {
    // No original has been deleted yet: remove this run's copies and rethrow.
    for (const entry of verified) await remove(entry.quarantined).catch(() => undefined)
    throw error
  }

  for (const entry of verified) {
    try {
      await remove(entry.path)
      moved.push({ path: entry.path, quarantined: entry.quarantined })
    } catch (error) {
      failed.push({ path: entry.path, error })
    }
  }
  return { runId, manifestPath, moved, skipped, failed }
}

/**
 * Puts back what `quarantine` moved, from the manifest at `manifestPath`. The manifest is validated in full first
 * (version 1, every entry under its own run folder, every path normalised), so a tampered manifest is refused with
 * FCT_E104 before any file is touched. A path whose original exists again is skipped. A restored file is checked
 * against the manifest before its quarantined copy is deleted. With `apply: false` nothing is written.
 */
export async function restoreQuarantine(disk: Disk, manifestPath: string, options: RestoreOptions = {}): Promise<RestoreReport> {
  const manifestKey = normalizePath(manifestPath)
  const suffix = '/manifest.json'
  if (!manifestKey.endsWith(suffix)) unsafe('the manifest is not named manifest.json')
  const base = manifestKey.slice(0, -suffix.length)
  const manifest = parseManifest(await operation(disk, 'get')(manifestKey), base)

  const exists = operation(disk, 'exists')
  const stat = operation(disk, 'stat')
  const stream = operation(disk, 'stream')
  const copy = operation(disk, 'copy')
  const remove = operation(disk, 'delete')
  const fingerprint = async (path: string): Promise<{ size: number; checksum: string }> => {
    const size = (await stat(path)).size
    const hash = createHash('sha256')
    for await (const chunk of await stream(path)) hash.update(chunk)
    return { size, checksum: hash.digest('hex') }
  }

  const restored: string[] = []
  const skipped: { path: string; reason: 'exists' }[] = []
  const failed: { path: string; error: unknown }[] = []
  for (const entry of manifest.entries) {
    if (await exists(entry.path)) {
      skipped.push({ path: entry.path, reason: 'exists' })
      continue
    }
    if (options.apply !== true) {
      restored.push(entry.path)
      continue
    }
    let written = false
    try {
      const visibility = options.visibility ?? entry.visibility
      await copy(entry.quarantined, entry.path, visibility === undefined ? undefined : { visibility })
      written = true
      const actual = await fingerprint(entry.path)
      if (actual.size !== entry.size || (entry.checksum !== undefined && actual.checksum !== entry.checksum)) {
        throw new Error(`the restored ${entry.path} does not match the manifest`)
      }
      await remove(entry.quarantined)
      restored.push(entry.path)
    } catch (error) {
      failed.push({ path: entry.path, error })
      // Only a file this call wrote and could not verify is removed; the quarantined copy is kept.
      if (written) await remove(entry.path).catch(() => undefined)
    }
  }
  return { restored, skipped, failed }
}
