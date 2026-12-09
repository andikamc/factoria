import { AssertionError } from 'node:assert'
import { mkdtemp, rm } from '@factoria-js/support/fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FactoriaError } from '@factoria-js/core'
import type { Disk, FakeFilesystem, Filesystem, StorageConfig, StorageManager } from './contracts.ts'
import { filesystem } from './filesystem.ts'
import { local } from './local.ts'

/** Typed helper for `storage({ ... })` config. */
export function defineStorageConfig<const C extends StorageConfig>(config: C): C {
  return config
}

export function createStorageManager(config: StorageConfig): StorageManager {
  if (!Object.hasOwn(config.disks, config.default)) {
    throw new FactoriaError('FCT_E105', `Storage default disk "${config.default}" is not configured.`, { meta: { disk: config.default } })
  }
  // The disk each name currently resolves to: `fake()` swaps an entry, `cleanup()` swaps it back.
  const active = new Map<string, Disk>(Object.entries(config.disks))
  // One Filesystem per disk object, so `disk(name)` returns the same wrapper every time.
  const wrappers = new WeakMap<Disk, Filesystem>()
  const wrap = (disk: Disk): Filesystem => {
    const existing = wrappers.get(disk)
    if (existing !== undefined) return existing
    const created = filesystem(disk)
    wrappers.set(disk, created)
    return created
  }
  const resolve = (name: string | undefined): { wanted: string; disk: Disk } => {
    const wanted = name ?? config.default
    const disk = active.get(wanted)
    if (disk === undefined) throw new FactoriaError('FCT_E105', `Storage disk "${wanted}" is not configured.`, { meta: { disk: wanted } })
    return { wanted, disk }
  }

  return {
    names: Object.keys(config.disks),
    disk(name?: string): Filesystem {
      return wrap(resolve(name).disk)
    },
    async fake(name?: string): Promise<FakeFilesystem> {
      const { wanted, disk: original } = resolve(name)
      const root = await mkdtemp(join(tmpdir(), 'factoria-storage-fake-'))
      const fakeDisk = local({ root })
      active.set(wanted, fakeDisk)
      const fake = wrap(fakeDisk)
      const missingOf = async (paths: string | readonly string[]): Promise<string[]> => {
        const missing: string[] = []
        for (const path of typeof paths === 'string' ? [paths] : paths) {
          if (await fake.missing(path)) missing.push(path)
        }
        return missing
      }
      const assertions = {
        async assertExists(paths: string | readonly string[]): Promise<void> {
          const missing = await missingOf(paths)
          if (missing.length > 0) throw new AssertionError({ message: `Expected to exist on disk "${wanted}": ${missing.join(', ')}` })
        },
        async assertMissing(paths: string | readonly string[]): Promise<void> {
          const present = (await Promise.all((typeof paths === 'string' ? [paths] : paths).map(async (path) => ((await fake.missing(path)) ? undefined : path)))).filter((path) => path !== undefined)
          if (present.length > 0) throw new AssertionError({ message: `Expected to be missing from disk "${wanted}": ${present.join(', ')}` })
        },
        async cleanup(): Promise<void> {
          active.set(wanted, original)
          await rm(root, { recursive: true, force: true })
        },
      }
      return { ...fake, ...assertions }
    },
  }
}
