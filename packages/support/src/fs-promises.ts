/**
 * `@factoria-js/support/fs/promises`: `node:fs/promises` unchanged, plus the async helpers of `@factoria-js/support/fs`. Every
 * export of `node:fs/promises` is re-exported as it is, so swapping the specifier is the whole migration.
 */
export * from 'node:fs/promises'
export { default } from 'node:fs/promises'
export {
  copy,
  emptyDir,
  ensureDir,
  ensureFile,
  ensureLink,
  ensureSymlink,
  expandGlob,
  makeTempDir,
  move,
  pathExists,
  readJsonFile,
  readTextFile,
  remove,
  resolveInside,
  unwrapDir,
  walk,
  withFileLock,
  withTempDir,
  writeFileAtomic,
  writeJsonFile,
  writeStreamAtomic,
  writeTextFile,
} from './fs.ts'
export type { FsAtomicWriteOptions, FsCopyOptions, FsGlobOptions, FsJsonWriteOptions, FsLockOptions, FsMoveOptions, FsPathExistsOptions, FsResolveInsideOptions, FsStreamSource, FsStreamWriteOptions, FsTempDir, FsTempDirOptions, FsTextWriteOptions, FsWalkEntry, FsWalkOptions } from './fs.ts'
