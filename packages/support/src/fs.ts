/**
 * `@factoria-js/support/fs`: `node:fs` unchanged, plus extra-fs style helpers. Every export of `node:fs` is re-exported as
 * it is, so this module is a drop-in: swapping the specifier is the whole migration. No addition reuses a `node:fs`
 * name. Async helpers take the bare name and their `Sync` twin ends in `Sync`; `pathExists` replaces `exists`, which
 * `node:fs` still exports with callback semantics. Inspired by @nodef/extra-fs and @std/fs (MIT).
 */
import { randomUUID } from 'node:crypto'
import { accessSync, chmodSync, closeSync, constants as fsConstants, cpSync, fchmodSync, fchownSync, fsyncSync, globSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync, type Stats } from 'node:fs'
import { access, chmod, cp, glob, lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, stat, symlink, link, utimes, writeFile, type FileHandle } from 'node:fs/promises'
import { EOL, hostname, tmpdir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { Readable } from 'node:stream'

export * from 'node:fs'
export { default } from 'node:fs'

/** Options for {@link pathExists}. Every option given must hold for the result to be `true`. */
export interface FsPathExistsOptions {
  /** Require a regular file. */
  isFile?: boolean
  /** Require a directory. */
  isDirectory?: boolean
  /** Require the path to be readable by this process. */
  isReadable?: boolean
}

/** Options for {@link copy} and {@link copySync}. */
export interface FsCopyOptions {
  /** Replace what is at the destination. Default `false`: an existing destination is an `EEXIST` error. */
  overwrite?: boolean
  /** Keep the source's access and modification times. Default `false`. */
  preserveTimestamps?: boolean
}

/** Options for {@link move} and {@link moveSync}. */
export interface FsMoveOptions {
  /** Replace what is at the destination. Default `false`: an existing destination is an `EEXIST` error. */
  overwrite?: boolean
}

/** One item yielded by {@link walk} and {@link expandGlob}. */
export interface FsWalkEntry {
  /** The path: joined from the walked root for `walk`, as `glob` returned it for `expandGlob`. */
  path: string
  /** The last segment of `path`. */
  name: string
  /** `true` for a regular file. A symlink is never a file unless `followSymlinks` is set. */
  isFile: boolean
  /** `true` for a directory. A symlink is never a directory unless `followSymlinks` is set. */
  isDirectory: boolean
  /** `true` for a symbolic link, whether or not it was followed. */
  isSymlink: boolean
}

/** Options for {@link walk} and {@link walkSync}. */
export interface FsWalkOptions {
  /** How many levels below the root to read: `1` yields only the root's direct children. Default unlimited. */
  maxDepth?: number
  /** Yield non-directory entries. Default `true`. */
  includeFiles?: boolean
  /** Yield directories. Default `true`. Directories are still read when this is `false`. */
  includeDirs?: boolean
  /** Descend into symlinked directories and report their targets. Cycles are detected. Default `false`. */
  followSymlinks?: boolean
  /** Yield only non-directory entries whose extension is listed, with the dot: `['.ts', '.mjs']`. */
  exts?: readonly string[]
  /** Yield only entries whose path matches at least one of these patterns. Walking is not affected. */
  match?: readonly RegExp[]
  /** Neither yield nor read entries whose path matches any of these patterns. */
  skip?: readonly RegExp[]
}

/** Options for {@link expandGlob} and {@link expandGlobSync}. */
export interface FsGlobOptions {
  /** The directory the patterns are relative to. Default the process working directory. */
  cwd?: string
  /** Glob patterns for paths to leave out. */
  exclude?: readonly string[]
}

/** Options for {@link writeTextFile} and {@link writeTextFileSync}. */
export interface FsTextWriteOptions {
  /** Line ending written to the file. Default the operating system's `EOL`. */
  eol?: '\n' | '\r\n'
}

/** Options for {@link writeJsonFile} and {@link writeJsonFileSync}. */
export interface FsJsonWriteOptions {
  /** Indentation passed to `JSON.stringify`. Default `2`. */
  spaces?: number
  /** Create the parent directory first. Default `false`. */
  ensureDir?: boolean
}

/** Options for {@link writeFileAtomic} and {@link writeFileAtomicSync}. */
export interface FsAtomicWriteOptions {
  /** Create the parent directory first. Default `false`. */
  ensureDir?: boolean
  /**
   * Permission bits of the written file. Default: the mode of the file being replaced, or the umask default for a new file.
   * It is applied with `chmod`, so the umask cannot narrow it.
   */
  mode?: number
  /**
   * Flush the data to disk before the rename and the parent directory after it, so the write survives a power loss.
   * Default `false` (faster): after a crash soon following the write, the new name can point at empty or missing data.
   */
  fsync?: boolean
}

/** Options for {@link writeStreamAtomic}. */
export interface FsStreamWriteOptions extends FsAtomicWriteOptions {
  /** Abort the write: the temporary file is removed, the target is left as it was, and the call rejects with `signal.reason`. */
  signal?: AbortSignal
}

/** Options for {@link resolveInside} and {@link resolveInsideSync}. */
export interface FsResolveInsideOptions {
  /** Require the target to exist: a missing path is an `ENOENT` error. Default `false`. */
  mustExist?: boolean
}

/** Options for {@link withFileLock}. */
export interface FsLockOptions {
  /** Attempts to make after the first one fails. Default `0`: fail at once. */
  retries?: number
  /** Base wait between attempts in milliseconds, jittered to between half and one and a half of it. Default `50`. */
  retryDelayMs?: number
  /**
   * A lock whose modification time is older than this many milliseconds is stale and is taken over, once per attempt.
   * The holder refreshes the lock every half of this while it works. Default: a lock is never taken over.
   */
  staleMs?: number
  /** Stop waiting for the lock when this aborts; the call rejects with `signal.reason`. */
  signal?: AbortSignal
}

/** Options for {@link makeTempDir}, {@link makeTempDirSync}, {@link withTempDir} and {@link withTempDirSync}. */
export interface FsTempDirOptions {
  /** The parent directory. Default `os.tmpdir()`. */
  dir?: string
  /** Permission bits of the new directory. Default `0o700`. */
  mode?: number
}

/** A temporary directory from {@link makeTempDir}. `await using` removes it recursively. */
export interface FsTempDir extends AsyncDisposable {
  /** The absolute path of the directory. */
  readonly path: string
}

/** A temporary directory from {@link makeTempDirSync}. `using` removes it recursively. */
export interface FsTempDirSync extends Disposable {
  /** The absolute path of the directory. */
  readonly path: string
}

/** `true` when `child` is `parent` or lies inside it. */
function isInside(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child))
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

function alreadyExists(path: string): Error {
  return Object.assign(new Error(`EEXIST: already exists, ${path}`), { code: 'EEXIST' })
}

function isExdev(error: unknown): boolean {
  return (error as { code?: unknown }).code === 'EXDEV'
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function tempPath(path: string): string {
  return join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`)
}

function toEol(text: string, eol: '\n' | '\r\n' | undefined): string {
  const lf = text.replace(/\r\n?/g, '\n')
  const target = eol ?? EOL
  return target === '\n' ? lf : lf.replaceAll('\n', target)
}

function jsonText(data: unknown, spaces = 2): string {
  const text: string | undefined = JSON.stringify(data, null, spaces)
  if (text === undefined) throw new TypeError('Cannot write undefined or a function as JSON')
  return `${text}\n`
}

function parseJson<T>(path: string, text: string): T {
  try {
    return JSON.parse(text) as T
  } catch (error) {
    throw new Error(`Invalid JSON in ${path}: ${errorMessage(error)}`, { cause: error })
  }
}

function include(entry: FsWalkEntry, options: FsWalkOptions): boolean {
  if (entry.isDirectory ? options.includeDirs === false : options.includeFiles === false) return false
  if (!entry.isDirectory && options.exts && !options.exts.includes(extname(entry.name))) return false
  if (options.match && !options.match.some((pattern) => testPattern(pattern, entry.path))) return false
  return true
}

function skipped(path: string, options: FsWalkOptions): boolean {
  return options.skip?.some((pattern) => testPattern(pattern, path)) ?? false
}

function testPattern(pattern: RegExp, text: string): boolean {
  pattern.lastIndex = 0
  return pattern.test(text)
}

function entryOf(path: string, name: string, kind: { isFile: boolean; isDirectory: boolean; isSymlink: boolean }): FsWalkEntry {
  return { path, name, isFile: kind.isFile, isDirectory: kind.isDirectory, isSymlink: kind.isSymlink }
}

/**
 * `true` when the path exists and meets every option given. Symlinks are followed, so a dangling link is `false`.
 * Any error while checking (a missing path, or no permission to reach it) also gives `false`.
 */
export async function pathExists(path: string, options: FsPathExistsOptions = {}): Promise<boolean> {
  try {
    const info = await stat(path)
    if (options.isFile && !info.isFile()) return false
    if (options.isDirectory && !info.isDirectory()) return false
    if (options.isReadable) await access(path, fsConstants.R_OK)
    return true
  } catch {
    return false
  }
}

/** Synchronous {@link pathExists}. */
export function pathExistsSync(path: string, options: FsPathExistsOptions = {}): boolean {
  try {
    const info = statSync(path)
    if (options.isFile && !info.isFile()) return false
    if (options.isDirectory && !info.isDirectory()) return false
    if (options.isReadable) accessSync(path, fsConstants.R_OK)
    return true
  } catch {
    return false
  }
}

/** Creates the directory and any missing parents. Does nothing when it already exists. */
export async function ensureDir(path: string): Promise<void> {
  await mkdir(path, { recursive: true })
}

/** Synchronous {@link ensureDir}. */
export function ensureDirSync(path: string): void {
  mkdirSync(path, { recursive: true })
}

/** Creates an empty file and its missing parent directories. An existing file keeps its content. */
export async function ensureFile(path: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, '', { flag: 'a' })
}

/** Synchronous {@link ensureFile}. */
export function ensureFileSync(path: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, '', { flag: 'a' })
}

/** Creates a symbolic link at `path` to `target`, with missing parent directories. An existing entry at `path` is kept, whatever it is. */
export async function ensureSymlink(target: string, path: string): Promise<void> {
  if (await lexists(path)) return
  await mkdir(dirname(path), { recursive: true })
  await symlink(target, path)
}

/** Synchronous {@link ensureSymlink}. */
export function ensureSymlinkSync(target: string, path: string): void {
  if (lexistsSync(path)) return
  mkdirSync(dirname(path), { recursive: true })
  symlinkSync(target, path)
}

/** Creates a hard link at `path` to the existing file `existing`, with missing parent directories. An existing entry at `path` is kept. */
export async function ensureLink(existing: string, path: string): Promise<void> {
  if (await lexists(path)) return
  await mkdir(dirname(path), { recursive: true })
  await link(existing, path)
}

/** Synchronous {@link ensureLink}. */
export function ensureLinkSync(existing: string, path: string): void {
  if (lexistsSync(path)) return
  mkdirSync(dirname(path), { recursive: true })
  linkSync(existing, path)
}

/** Makes the directory exist and empty: creates it when missing, otherwise deletes everything inside it. */
export async function emptyDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true })
  for (const name of await readdir(dir)) await rm(join(dir, name), { recursive: true, force: true })
}

/** Synchronous {@link emptyDir}. */
export function emptyDirSync(dir: string): void {
  mkdirSync(dir, { recursive: true })
  for (const name of readdirSync(dir)) rmSync(join(dir, name), { recursive: true, force: true })
}

/**
 * Copies a file or a directory tree. Refuses to copy a path into itself, and refuses an existing destination unless
 * `overwrite` is set. Missing parents of the destination are not created.
 */
export async function copy(src: string, dest: string, options: FsCopyOptions = {}): Promise<void> {
  if (isInside(src, dest)) throw new Error(`Cannot copy ${src} into itself (${dest})`)
  if (!options.overwrite && (await lexists(dest))) throw alreadyExists(dest)
  await cp(src, dest, { recursive: true, force: true, preserveTimestamps: options.preserveTimestamps ?? false })
}

/** Synchronous {@link copy}. */
export function copySync(src: string, dest: string, options: FsCopyOptions = {}): void {
  if (isInside(src, dest)) throw new Error(`Cannot copy ${src} into itself (${dest})`)
  if (!options.overwrite && lexistsSync(dest)) throw alreadyExists(dest)
  cpSync(src, dest, { recursive: true, force: true, preserveTimestamps: options.preserveTimestamps ?? false })
}

/**
 * Moves a file or a directory. Renames when it can and copies then removes across devices. Refuses an existing
 * destination unless `overwrite` is set, and refuses to move a path into itself.
 */
export async function move(src: string, dest: string, options: FsMoveOptions = {}): Promise<void> {
  if (isInside(src, dest)) throw new Error(`Cannot move ${src} into itself (${dest})`)
  await lstat(src)
  if (await lexists(dest)) {
    if (!options.overwrite) throw alreadyExists(dest)
    await rm(dest, { recursive: true, force: true })
  }
  try {
    await rename(src, dest)
  } catch (error) {
    if (!isExdev(error)) throw error
    await cp(src, dest, { recursive: true, preserveTimestamps: true })
    await rm(src, { recursive: true, force: true })
  }
}

/** Synchronous {@link move}. */
export function moveSync(src: string, dest: string, options: FsMoveOptions = {}): void {
  if (isInside(src, dest)) throw new Error(`Cannot move ${src} into itself (${dest})`)
  lstatSync(src)
  if (lexistsSync(dest)) {
    if (!options.overwrite) throw alreadyExists(dest)
    rmSync(dest, { recursive: true, force: true })
  }
  try {
    renameSync(src, dest)
  } catch (error) {
    if (!isExdev(error)) throw error
    cpSync(src, dest, { recursive: true, preserveTimestamps: true })
    rmSync(src, { recursive: true, force: true })
  }
}

/** Deletes a file or a directory tree. A missing path is not an error. */
export async function remove(path: string): Promise<void> {
  await rm(path, { recursive: true, force: true })
}

/** Synchronous {@link remove}. */
export function removeSync(path: string): void {
  rmSync(path, { recursive: true, force: true })
}

/**
 * Yields the entries under `root`, depth first, without `root` itself. Options decide what is yielded and read; see
 * {@link FsWalkOptions}. Entries come in directory order, which is not sorted.
 */
export async function* walk(root: string, options: FsWalkOptions = {}): AsyncGenerator<FsWalkEntry> {
  const seen = new Set<string>()
  if (options.followSymlinks) seen.add(await realpath(root))
  yield* walkDirectory(root, options, 1, seen)
}

async function* walkDirectory(dir: string, options: FsWalkOptions, depth: number, seen: Set<string>): AsyncGenerator<FsWalkEntry> {
  for (const dirent of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, dirent.name)
    if (skipped(path, options)) continue
    let kind = { isFile: dirent.isFile(), isDirectory: dirent.isDirectory(), isSymlink: dirent.isSymbolicLink() }
    if (kind.isSymlink && options.followSymlinks) {
      const target = await stat(path).catch(() => undefined)
      if (target) kind = { isFile: target.isFile(), isDirectory: target.isDirectory(), isSymlink: true }
    }
    const entry = entryOf(path, dirent.name, kind)
    if (include(entry, options)) yield entry
    if (!entry.isDirectory || depth >= (options.maxDepth ?? Infinity)) continue
    if (options.followSymlinks) {
      const real = await realpath(path)
      if (seen.has(real)) continue
      seen.add(real)
    }
    yield* walkDirectory(path, options, depth + 1, seen)
  }
}

/** Synchronous {@link walk}. */
export function* walkSync(root: string, options: FsWalkOptions = {}): Generator<FsWalkEntry> {
  const seen = new Set<string>()
  if (options.followSymlinks) seen.add(realpathSync(root))
  yield* walkDirectorySync(root, options, 1, seen)
}

function* walkDirectorySync(dir: string, options: FsWalkOptions, depth: number, seen: Set<string>): Generator<FsWalkEntry> {
  for (const dirent of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, dirent.name)
    if (skipped(path, options)) continue
    let kind = { isFile: dirent.isFile(), isDirectory: dirent.isDirectory(), isSymlink: dirent.isSymbolicLink() }
    if (kind.isSymlink && options.followSymlinks) {
      try {
        const target = statSync(path)
        kind = { isFile: target.isFile(), isDirectory: target.isDirectory(), isSymlink: true }
      } catch {
        // A dangling link stays a symlink that is neither a file nor a directory.
      }
    }
    const entry = entryOf(path, dirent.name, kind)
    if (include(entry, options)) yield entry
    if (!entry.isDirectory || depth >= (options.maxDepth ?? Infinity)) continue
    if (options.followSymlinks) {
      const real = realpathSync(path)
      if (seen.has(real)) continue
      seen.add(real)
    }
    yield* walkDirectorySync(path, options, depth + 1, seen)
  }
}

/**
 * Yields the entries that match a glob pattern (or any of several), using Node's `glob`. Each entry carries the same
 * fields as {@link walk}. A match that disappears before it is described is left out.
 */
export async function* expandGlob(pattern: string | readonly string[], options: FsGlobOptions = {}): AsyncGenerator<FsWalkEntry> {
  const cwd = options.cwd ?? process.cwd()
  for await (const path of glob(pattern, { cwd, exclude: options.exclude })) {
    const entry = await describeAsync(path, resolve(cwd, path))
    if (entry) yield entry
  }
}

/** Synchronous {@link expandGlob}. */
export function* expandGlobSync(pattern: string | readonly string[], options: FsGlobOptions = {}): Generator<FsWalkEntry> {
  const cwd = options.cwd ?? process.cwd()
  for (const path of globSync(pattern, { cwd, exclude: options.exclude })) {
    const entry = describeSync(path, resolve(cwd, path))
    if (entry) yield entry
  }
}

/** Reads a UTF-8 text file with every line ending turned into `\n`. */
export async function readTextFile(path: string): Promise<string> {
  return (await readFile(path, 'utf8')).replace(/\r\n?/g, '\n')
}

/** Synchronous {@link readTextFile}. */
export function readTextFileSync(path: string): string {
  return readFileSync(path, 'utf8').replace(/\r\n?/g, '\n')
}

/** Writes UTF-8 text with every line ending set to `options.eol` (default the operating system's `EOL`). */
export async function writeTextFile(path: string, text: string, options: FsTextWriteOptions = {}): Promise<void> {
  await writeFile(path, toEol(text, options.eol), 'utf8')
}

/** Synchronous {@link writeTextFile}. */
export function writeTextFileSync(path: string, text: string, options: FsTextWriteOptions = {}): void {
  writeFileSync(path, toEol(text, options.eol), 'utf8')
}

/** Reads and parses a JSON file. A syntax error throws an `Error` whose message names the file. */
export async function readJsonFile<T = unknown>(path: string): Promise<T> {
  return parseJson<T>(path, await readFile(path, 'utf8'))
}

/** Synchronous {@link readJsonFile}. */
export function readJsonFileSync<T = unknown>(path: string): T {
  return parseJson<T>(path, readFileSync(path, 'utf8'))
}

/** Writes data as JSON with indentation (default 2 spaces) and a trailing newline. */
export async function writeJsonFile(path: string, data: unknown, options: FsJsonWriteOptions = {}): Promise<void> {
  const text = jsonText(data, options.spaces)
  if (options.ensureDir) await ensureDir(dirname(path))
  await writeFile(path, text, 'utf8')
}

/** Synchronous {@link writeJsonFile}. */
export function writeJsonFileSync(path: string, data: unknown, options: FsJsonWriteOptions = {}): void {
  const text = jsonText(data, options.spaces)
  if (options.ensureDir) ensureDirSync(dirname(path))
  writeFileSync(path, text, 'utf8')
}

/**
 * While `dir` holds exactly one entry and that entry is a directory, moves the directory's contents up into `dir` and
 * removes the directory. Returns the path of the first such directory, or `undefined` when nothing was unwrapped.
 */
export async function unwrapDir(dir: string): Promise<string | undefined> {
  let seed: string | undefined
  for (;;) {
    const entries = await readdir(dir, { withFileTypes: true })
    const only = entries[0]
    if (entries.length !== 1 || !only?.isDirectory()) return seed
    const path = join(dir, only.name)
    seed ??= path
    const staging = await mkdtemp(join(dir, '.unwrap-'))
    await rename(path, join(staging, 'seed'))
    for (const name of await readdir(join(staging, 'seed'))) await rename(join(staging, 'seed', name), join(dir, name))
    await rm(staging, { recursive: true, force: true })
  }
}

/** Synchronous {@link unwrapDir}. */
export function unwrapDirSync(dir: string): string | undefined {
  let seed: string | undefined
  for (;;) {
    const entries = readdirSync(dir, { withFileTypes: true })
    const only = entries[0]
    if (entries.length !== 1 || !only?.isDirectory()) return seed
    const path = join(dir, only.name)
    seed ??= path
    const staging = mkdtempSync(join(dir, '.unwrap-'))
    renameSync(path, join(staging, 'seed'))
    for (const name of readdirSync(join(staging, 'seed'))) renameSync(join(staging, 'seed', name), join(dir, name))
    rmSync(staging, { recursive: true, force: true })
  }
}

function errorCode(error: unknown): string | undefined {
  return (error as { code?: string }).code
}

/** `true` when the error means the path (or one of its parents) is not there. */
function isMissing(error: unknown): boolean {
  const code = errorCode(error)
  return code === 'ENOENT' || code === 'ENOTDIR'
}

/** The error for a path that leaves the root, by name or through a symlink. */
function outsideError(path: string): Error {
  return Object.assign(new Error(`EOUTSIDE: path leaves the root, ${path}`), { code: 'EOUTSIDE', path })
}

/** Errors from fsync on a directory on platforms that cannot do it (Windows, some network filesystems). */
const DIRECTORY_SYNC_UNSUPPORTED = new Set(['EISDIR', 'EPERM', 'EINVAL'])

/** The owner is kept only when running as root: an ordinary user cannot change it, and `EPERM` is ignored. */
const canChownTo = (existing: Stats | undefined): existing is Stats => existing !== undefined && process.getuid?.() === 0

/** The temporary file's permission bits: the option, else the existing target's, else `undefined` (umask default). */
function replacementMode(existing: Stats | undefined, mode: number | undefined): number | undefined {
  if (mode !== undefined) return mode
  return existing === undefined ? undefined : existing.mode & 0o7777
}

async function statOrUndefined(path: string): Promise<Stats | undefined> {
  try {
    return await stat(path)
  } catch (error) {
    if (isMissing(error)) return undefined
    throw error
  }
}

function statOrUndefinedSync(path: string): Stats | undefined {
  try {
    return statSync(path)
  } catch (error) {
    if (isMissing(error)) return undefined
    throw error
  }
}

/** Flushes a directory's entries to disk, so a rename inside it survives a crash. */
async function syncDirectory(dir: string): Promise<void> {
  try {
    const handle = await open(dir, 'r')
    try {
      await handle.sync()
    } finally {
      await handle.close()
    }
  } catch (error) {
    if (!DIRECTORY_SYNC_UNSUPPORTED.has(errorCode(error) ?? '')) throw error
  }
}

function syncDirectorySync(dir: string): void {
  try {
    const fd = openSync(dir, 'r')
    try {
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
  } catch (error) {
    if (!DIRECTORY_SYNC_UNSUPPORTED.has(errorCode(error) ?? '')) throw error
  }
}

/**
 * Writes the temporary file beside `path` through `write`, then renames it over `path`. The file is created with `wx`
 * so a planted temporary path is never followed, and its mode is set before any data is written.
 */
async function replaceAtomically(path: string, options: FsAtomicWriteOptions, write: (handle: FileHandle) => Promise<void>): Promise<void> {
  const existing = await statOrUndefined(path)
  const mode = replacementMode(existing, options.mode)
  const temp = tempPath(path)
  let handle: FileHandle | undefined
  try {
    handle = await open(temp, 'wx', mode ?? 0o666)
    if (canChownTo(existing)) await handle.chown(existing.uid, existing.gid).catch((error: unknown) => {
      if (errorCode(error) !== 'EPERM') throw error
    })
    if (mode !== undefined) await handle.chmod(mode)
    await write(handle)
    if (options.fsync) await handle.sync()
    await handle.close()
    handle = undefined
    await rename(temp, path)
    if (options.fsync) await syncDirectory(dirname(path))
  } catch (error) {
    await handle?.close().catch(() => undefined)
    await rm(temp, { force: true }).catch(() => undefined)
    throw error
  }
}

/** Synchronous {@link replaceAtomically}. */
function replaceAtomicallySync(path: string, options: FsAtomicWriteOptions, write: (fd: number) => void): void {
  const existing = statOrUndefinedSync(path)
  const mode = replacementMode(existing, options.mode)
  const temp = tempPath(path)
  let fd: number | undefined
  try {
    fd = openSync(temp, 'wx', mode ?? 0o666)
    if (canChownTo(existing)) {
      try {
        fchownSync(fd, existing.uid, existing.gid)
      } catch (error) {
        if (errorCode(error) !== 'EPERM') throw error
      }
    }
    if (mode !== undefined) fchmodSync(fd, mode)
    write(fd)
    if (options.fsync) fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    renameSync(temp, path)
    if (options.fsync) syncDirectorySync(dirname(path))
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // The original error is the one worth reporting.
      }
    }
    try {
      rmSync(temp, { force: true })
    } catch {
      // The original error is the one worth reporting.
    }
    throw error
  }
}

/**
 * Writes a file so a reader never sees half of it: the data goes to a temporary file beside the target, which then
 * replaces the target in one rename. The new file keeps the target's mode unless `mode` is given. A failed write
 * removes the temporary file and rethrows.
 */
export async function writeFileAtomic(path: string, data: string | Uint8Array, options: FsAtomicWriteOptions = {}): Promise<void> {
  if (options.ensureDir) await ensureDir(dirname(path))
  await replaceAtomically(path, options, (handle) => handle.writeFile(data))
}

/** Synchronous {@link writeFileAtomic}. */
export function writeFileAtomicSync(path: string, data: string | Uint8Array, options: FsAtomicWriteOptions = {}): void {
  if (options.ensureDir) ensureDirSync(dirname(path))
  replaceAtomicallySync(path, options, (fd) => writeFileSync(fd, data))
}

/** The lexical part of {@link resolveInside}: no I/O. Returns the absolute target or throws `EOUTSIDE`. */
function resolveLexically(root: string, path: string): string {
  if (path.includes('\0')) throw outsideError(path)
  const target = resolve(root, path)
  if (!isInside(root, target)) throw outsideError(path)
  return target
}

/** The absolute path of `path` under `root`, refusing one that leaves it lexically or through a symlink. */
export async function resolveInside(root: string, path: string, options: FsResolveInsideOptions = {}): Promise<string> {
  const target = resolveLexically(resolve(root), path)
  let realRoot: string
  try {
    realRoot = await realpath(root)
  } catch (error) {
    if (isMissing(error)) return target // nothing exists yet, so no symlink can redirect a write
    throw error
  }
  // Walk up to the deepest existing ancestor: a symlink anywhere on the way must still land inside the root.
  let probe = target
  for (;;) {
    try {
      const real = await realpath(probe)
      if (!isInside(realRoot, real)) throw outsideError(path)
      break
    } catch (error) {
      if (errorCode(error) === 'EOUTSIDE') throw error
      if (!isMissing(error)) throw error
      if (options.mustExist && probe === target) throw Object.assign(new Error(`ENOENT: no such file or directory, ${path}`), { code: 'ENOENT', path })
      const parent = dirname(probe)
      if (parent === probe) break
      probe = parent
    }
  }
  return target
}

/** Synchronous {@link resolveInside}. */
export function resolveInsideSync(root: string, path: string, options: FsResolveInsideOptions = {}): string {
  const target = resolveLexically(resolve(root), path)
  let realRoot: string
  try {
    realRoot = realpathSync(root)
  } catch (error) {
    if (isMissing(error)) return target
    throw error
  }
  let probe = target
  for (;;) {
    try {
      const real = realpathSync(probe)
      if (!isInside(realRoot, real)) throw outsideError(path)
      break
    } catch (error) {
      if (errorCode(error) === 'EOUTSIDE') throw error
      if (!isMissing(error)) throw error
      if (options.mustExist && probe === target) throw Object.assign(new Error(`ENOENT: no such file or directory, ${path}`), { code: 'ENOENT', path })
      const parent = dirname(probe)
      if (parent === probe) break
      probe = parent
    }
  }
  return target
}

async function lexists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch {
    return false
  }
}

function lexistsSync(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

async function describeAsync(path: string, absolute: string): Promise<FsWalkEntry | undefined> {
  try {
    const info = await lstat(absolute)
    return entryOf(path, basename(path), { isFile: info.isFile(), isDirectory: info.isDirectory(), isSymlink: info.isSymbolicLink() })
  } catch {
    return undefined
  }
}

function describeSync(path: string, absolute: string): FsWalkEntry | undefined {
  try {
    const info = lstatSync(absolute)
    return entryOf(path, basename(path), { isFile: info.isFile(), isDirectory: info.isDirectory(), isSymlink: info.isSymbolicLink() })
  } catch {
    return undefined
  }
}

/** A source for {@link writeStreamAtomic}: chunks from an async iterable, a Node readable or a web stream. */
export type FsStreamSource = AsyncIterable<Uint8Array> | Readable | ReadableStream<Uint8Array>

/**
 * Writes a stream to `path` the way {@link writeFileAtomic} writes data: the chunks go to a temporary file beside the
 * target, which replaces it in one rename once the source ends. An abort or a failing source removes the temporary
 * file and leaves the target as it was. Resolves with the number of bytes written.
 */
export async function writeStreamAtomic(path: string, source: FsStreamSource, options: FsStreamWriteOptions = {}): Promise<{ bytes: number }> {
  if (options.ensureDir) await ensureDir(dirname(path))
  const signal = options.signal
  signal?.throwIfAborted()
  let bytes = 0
  try {
    await replaceAtomically(path, options, async (handle) => {
      for await (const chunk of toAsyncIterable(source)) {
        signal?.throwIfAborted()
        let offset = 0
        while (offset < chunk.byteLength) {
          const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset)
          offset += bytesWritten
        }
        bytes += chunk.byteLength
      }
    })
  } catch (error) {
    if (signal?.aborted === true) throw signal.reason
    throw error
  }
  return { bytes }
}

/** The chunks of any supported source as an async iterable. */
function toAsyncIterable(source: FsStreamSource): AsyncIterable<Uint8Array> {
  if (source instanceof ReadableStream) return Readable.fromWeb(source as import('node:stream/web').ReadableStream<Uint8Array>)
  return source
}

/** Waits `ms` with jitter, or stops early when the signal aborts. */
async function backoff(ms: number, signal: AbortSignal | undefined): Promise<void> {
  const jittered = ms * (0.5 + Math.random())
  await new Promise<void>((settle) => {
    const timer = setTimeout(done, jittered)
    function done(): void {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      settle()
    }
    signal?.addEventListener('abort', done, { once: true })
  })
  signal?.throwIfAborted()
}

async function createLockFile(path: string, token: string): Promise<void> {
  const body = JSON.stringify({ pid: process.pid, hostname: hostname(), acquiredAt: new Date().toISOString(), token })
  await writeFile(path, body, { flag: 'wx' })
}

/** `true` when `path` exists and was last touched at least `staleMs` ago. */
async function isStaleFile(path: string, staleMs: number): Promise<boolean> {
  const info = await statOrUndefined(path)
  return info !== undefined && Date.now() - info.mtimeMs >= staleMs
}

/**
 * Takes the lock at `path` by creating it with `wx`, writing `token` into it. Returns `false` when another holder has
 * it. Taking over a stale lock is guarded by a second `wx` file (`<path>.steal`): only the guard's holder may remove the
 * stale lock, and it checks staleness again while holding the guard, so two processes that both saw the old lock cannot
 * both take it, and a lock that was taken over and refreshed meanwhile is left alone.
 */
async function tryAcquire(path: string, staleMs: number | undefined, token: string): Promise<boolean> {
  try {
    await createLockFile(path, token)
    return true
  } catch (error) {
    if (errorCode(error) !== 'EEXIST') throw error
  }
  if (staleMs === undefined || !(await isStaleFile(path, staleMs))) return false
  const guard = `${path}.steal`
  try {
    await writeFile(guard, String(process.pid), { flag: 'wx' })
  } catch (error) {
    if (errorCode(error) !== 'EEXIST') throw error
    // A guard this old belongs to a process that died while taking over; clear it for the next attempt.
    if (await isStaleFile(guard, staleMs)) await rm(guard, { force: true })
    return false
  }
  try {
    const info = await statOrUndefined(path)
    if (info !== undefined && Date.now() - info.mtimeMs < staleMs) return false
    await rm(path, { force: true })
    try {
      await createLockFile(path, token)
      return true
    } catch (error) {
      if (errorCode(error) === 'EEXIST') return false
      throw error
    }
  } finally {
    await rm(guard, { force: true })
  }
}

/** Removes the lock at `path` only while it still carries `token`, so a lock taken over by another holder is kept. */
async function releaseLock(path: string, token: string): Promise<void> {
  let owner: unknown
  try {
    owner = (JSON.parse(await readFile(path, 'utf8')) as { token?: unknown }).token
  } catch {
    return
  }
  if (owner === token) await rm(path, { force: true })
}

/** Creates a new temporary directory and sets its mode, so the mode holds whatever the umask. */
async function createTempDir(prefix: string, options: FsTempDirOptions): Promise<string> {
  const path = await mkdtemp(join(options.dir ?? tmpdir(), prefix))
  try {
    await chmod(path, options.mode ?? 0o700)
  } catch (error) {
    await rm(path, { recursive: true, force: true }).catch(() => undefined)
    throw error
  }
  return path
}

function createTempDirSync(prefix: string, options: FsTempDirOptions): string {
  const path = mkdtempSync(join(options.dir ?? tmpdir(), prefix))
  try {
    chmodSync(path, options.mode ?? 0o700)
  } catch (error) {
    rmSync(path, { recursive: true, force: true })
    throw error
  }
  return path
}

/**
 * Creates a temporary directory whose name starts with `prefix`, and returns it with `await using` support: the
 * directory is removed recursively when the scope ends.
 */
export async function makeTempDir(prefix: string, options: FsTempDirOptions = {}): Promise<FsTempDir> {
  const path = await createTempDir(prefix, options)
  return {
    path,
    async [Symbol.asyncDispose]() {
      await rm(path, { recursive: true, force: true })
    },
  }
}

/** Synchronous {@link makeTempDir}, with `using` support. */
export function makeTempDirSync(prefix: string, options: FsTempDirOptions = {}): FsTempDirSync {
  const path = createTempDirSync(prefix, options)
  return {
    path,
    [Symbol.dispose]() {
      rmSync(path, { recursive: true, force: true })
    },
  }
}

/**
 * Creates a temporary directory, runs `work` with its path and removes the directory recursively afterwards, also when
 * `work` throws. Resolves with `work`'s result.
 */
export async function withTempDir<T>(prefix: string, work: (path: string) => Promise<T> | T, options: FsTempDirOptions = {}): Promise<T> {
  const path = await createTempDir(prefix, options)
  try {
    return await work(path)
  } finally {
    await rm(path, { recursive: true, force: true })
  }
}

/** Synchronous {@link withTempDir}. */
export function withTempDirSync<T>(prefix: string, work: (path: string) => T, options: FsTempDirOptions = {}): T {
  const path = createTempDirSync(prefix, options)
  try {
    return work(path)
  } finally {
    rmSync(path, { recursive: true, force: true })
  }
}

/**
 * Runs `work` while holding the lock file at `path`, and removes the lock afterwards, also when `work` throws. A held
 * lock is refused with `ELOCKED` after `retries` attempts. Use `staleMs` to take over a lock whose holder died; the
 * holder refreshes its lock every `staleMs / 2` while `work` runs. This lock is advisory: a process that never asks for
 * it is not stopped.
 */
export async function withFileLock<T>(path: string, work: () => Promise<T> | T, options: FsLockOptions = {}): Promise<T> {
  const signal = options.signal
  const retryDelay = options.retryDelayMs ?? 50
  const token = randomUUID()
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted()
    if (await tryAcquire(path, options.staleMs, token)) break
    if (attempt >= (options.retries ?? 0)) {
      throw Object.assign(new Error(`ELOCKED: lock is held, ${path}`), { code: 'ELOCKED', path })
    }
    await backoff(retryDelay, signal)
  }
  const refresh = options.staleMs === undefined ? undefined : setInterval(() => {
    const now = new Date()
    utimes(path, now, now).catch(() => undefined)
  }, Math.max(1, options.staleMs / 2))
  refresh?.unref()
  try {
    return await work()
  } finally {
    if (refresh !== undefined) clearInterval(refresh)
    await releaseLock(path, token)
  }
}
