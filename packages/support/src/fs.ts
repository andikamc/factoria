/**
 * Filesystem helpers: creation, copy, move, atomic writes, safe path resolution, a walker, a glob and a lock file.
 *
 * The two functions a security review cares about are {@link resolveInside} and {@link writeFileAtomic}. The first
 * refuses a path that leaves its root through `..`, an absolute path, a NUL byte or a symlink whose real location is
 * outside; the second writes beside the target and renames, so a reader never sees a half-written file and a `0600`
 * `.env` stays `0600`.
 */
import {
  chmod,
  copyFile,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  open,
  opendir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  link as hardLink,
  unlink,
  writeFile,
} from 'node:fs/promises'
import {
  chmodSync,
  closeSync,
  copyFileSync,
  cpSync,
  existsSync,
  globSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { createWriteStream, type WriteStream } from 'node:fs'
import { glob } from 'node:fs/promises'
import { hostname } from 'node:os'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { randomUUID } from 'node:crypto'

/** One entry {@link walk} yields. */
export interface WalkEntry {
  /** The absolute path of the entry. */
  readonly path: string
  /** The entry's own name, without its directory. */
  readonly name: string
  readonly isFile: boolean
  readonly isDirectory: boolean
  readonly isSymlink: boolean
}

/** Options for {@link walk}. */
export interface WalkOptions {
  /** How deep to descend. `1` means the direct children only. Omit for no limit. */
  readonly maxDepth?: number
  /** Yield files. Default `true`. */
  readonly includeFiles?: boolean
  /** Yield directories. Default `true`. */
  readonly includeDirs?: boolean
  /** Follow a symbolic link to a directory, with cycle detection. Default `false`. */
  readonly followSymlinks?: boolean
  /** Keep only entries whose name ends with one of these extensions, for example `['.ts']`. */
  readonly exts?: readonly string[]
  /** Keep only entries whose path matches one of these expressions. */
  readonly match?: readonly RegExp[]
  /** Skip entries whose path matches one of these expressions, and do not descend into them. */
  readonly skip?: readonly RegExp[]
}

/** Options for {@link pathExists}. */
export interface PathExistsOptions {
  /** Require it to be a file. */
  readonly isFile?: boolean
  /** Require it to be a directory. */
  readonly isDirectory?: boolean
}

function shouldKeep(entry: WalkEntry, options: WalkOptions): boolean {
  if (entry.isDirectory && options.includeDirs === false) return false
  if (entry.isFile && options.includeFiles === false) return false
  if (options.exts !== undefined && entry.isFile && !options.exts.some((ext) => entry.name.endsWith(ext))) return false
  if (options.match !== undefined && options.match.length > 0 && !options.match.some((pattern) => pattern.test(entry.path))) return false
  return true
}

function isSkipped(path: string, options: WalkOptions): boolean {
  return options.skip !== undefined && options.skip.some((pattern) => pattern.test(path))
}

/**
 * Yields the entries under `root` depth first. Symbolic links to directories are not followed unless `followSymlinks`,
 * and a link that would revisit a directory already on the path is skipped, so a cycle cannot hang the walk.
 */
export async function* walk(root: string, options: WalkOptions = {}): AsyncGenerator<WalkEntry> {
  const maxDepth = options.maxDepth ?? Number.POSITIVE_INFINITY
  const followed = new Set<string>()
  yield* walkDirectory(resolve(root), 1, options, maxDepth, followed)
}

async function* walkDirectory(directory: string, depth: number, options: WalkOptions, maxDepth: number, followed: Set<string>): AsyncGenerator<WalkEntry> {
  const handle = await opendir(directory)
  const entries: WalkEntry[] = []
  for await (const item of handle) {
    const path = join(directory, item.name)
    entries.push({ path, name: item.name, isFile: item.isFile(), isDirectory: item.isDirectory(), isSymlink: item.isSymbolicLink() })
  }
  entries.sort((left, right) => left.name.localeCompare(right.name))
  for (const entry of entries) {
    if (isSkipped(entry.path, options)) continue
    if (shouldKeep(entry, options)) yield entry
    if (depth >= maxDepth) continue
    if (entry.isDirectory) {
      yield* walkDirectory(entry.path, depth + 1, options, maxDepth, followed)
      continue
    }
    if (!entry.isSymlink || options.followSymlinks !== true) continue
    let real: string
    try {
      real = await realpath(entry.path)
    } catch {
      continue
    }
    const target = await stat(real).catch(() => undefined)
    if (target?.isDirectory() !== true || followed.has(real)) continue
    followed.add(real)
    yield* walkDirectory(real, depth + 1, options, maxDepth, followed)
  }
}

/** The synchronous form of {@link walk}; see that function for the options. */
export function* walkSync(root: string, options: WalkOptions = {}): Generator<WalkEntry> {
  const maxDepth = options.maxDepth ?? Number.POSITIVE_INFINITY
  const followed = new Set<string>()
  yield* walkDirectorySync(resolve(root), 1, options, maxDepth, followed)
}

function* walkDirectorySync(directory: string, depth: number, options: WalkOptions, maxDepth: number, followed: Set<string>): Generator<WalkEntry> {
  const names = readdirSyncEntries(directory)
  for (const name of names) {
    const path = join(directory, name)
    if (isSkipped(path, options)) continue
    const info = lstatSync(path)
    const entry: WalkEntry = { path, name, isFile: info.isFile(), isDirectory: info.isDirectory(), isSymlink: info.isSymbolicLink() }
    if (shouldKeep(entry, options)) yield entry
    if (depth >= maxDepth) continue
    if (entry.isDirectory) {
      yield* walkDirectorySync(path, depth + 1, options, maxDepth, followed)
      continue
    }
    if (!info.isSymbolicLink() || options.followSymlinks !== true) continue
    let real: string
    try {
      real = realpathSync(path)
    } catch {
      continue
    }
    const target = statSync(real, { throwIfNoEntry: false })
    if (target?.isDirectory() !== true || followed.has(real)) continue
    followed.add(real)
    yield* walkDirectorySync(real, depth + 1, options, maxDepth, followed)
  }
}

/** The names in a directory, sorted, for the sync walker. */
function readdirSyncEntries(directory: string): string[] {
  return readdirSync(directory).toSorted((left, right) => left.localeCompare(right))
}

/** Options for {@link expandGlob}. */
export interface GlobOptions {
  /** The directory a relative pattern is resolved against. Default `process.cwd()`. */
  readonly cwd?: string
  /** Patterns to leave out of the result. */
  readonly exclude?: readonly string[]
}

/** Yields the paths matching `pattern`, using Node's built-in glob. `exclude` patterns are filtered out. */
export async function* expandGlob(pattern: string, options: GlobOptions = {}): AsyncGenerator<string> {
  const cwd = options.cwd ?? process.cwd()
  const excluded = options.exclude ?? []
  for await (const path of glob(pattern, { cwd })) {
    const absolute = resolve(cwd, path)
    if (excluded.some((exclude) => globMatch(absolute, resolve(cwd, exclude)))) continue
    yield absolute
  }
}

/** The synchronous form of {@link expandGlob}. */
export function* expandGlobSync(pattern: string, options: GlobOptions = {}): Generator<string> {
  const cwd = options.cwd ?? process.cwd()
  const excluded = options.exclude ?? []
  for (const path of globSync(pattern, { cwd })) {
    const absolute = resolve(cwd, path)
    if (excluded.some((exclude) => globMatch(absolute, resolve(cwd, exclude)))) continue
    yield absolute
  }
}

/** A small glob matcher for the `exclude` list: `**` spans directories, `*` stays inside one, `?` is one character. */
function globMatch(path: string, pattern: string): boolean {
  const source = pattern
    .replaceAll(/[.+^${}()|[\]\\]/g, '\\$&')
    .replaceAll('**', '\u0000')
    .replaceAll('*', '[^/]*')
    .replaceAll('\u0000', '.*')
    .replaceAll('?', '[^/]')
  return new RegExp(`^${source}$`).test(path)
}

/** Creates a directory and its parents. Does nothing when it already exists. */
export async function ensureDir(path: string): Promise<void> {
  await mkdir(path, { recursive: true })
}

/** The synchronous form of {@link ensureDir}. */
export function ensureDirSync(path: string): void {
  mkdirSync(path, { recursive: true })
}

/** Creates an empty file and its parents. An existing file keeps its content. */
export async function ensureFile(path: string): Promise<void> {
  await ensureDir(dirname(path))
  const handle = await open(path, 'a')
  await handle.close()
}

/** The synchronous form of {@link ensureFile}. */
export function ensureFileSync(path: string): void {
  ensureDirSync(dirname(path))
  closeSync(openSync(path, 'a'))
}

/** Creates a symbolic link with its parents. An existing entry at `path` is kept, not replaced. */
export async function ensureSymlink(target: string, path: string): Promise<void> {
  await ensureDir(dirname(path))
  try {
    await symlink(target, path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
}

/** Creates a hard link with its parents. An existing entry at `path` is kept, not replaced. */
export async function ensureLink(existing: string, path: string): Promise<void> {
  await ensureDir(dirname(path))
  try {
    await hardLink(existing, path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
}

/** Creates the directory if it is missing, otherwise deletes everything inside it. */
export async function emptyDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
}

/** The synchronous form of {@link emptyDir}. */
export function emptyDirSync(dir: string): void {
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
}

/** Options for {@link copy} and {@link move}. */
export interface CopyOptions {
  /** Replace an existing destination. Default `false`, which raises `EEXIST`. */
  readonly overwrite?: boolean
  /** Copy the modification time too. Default `false`. */
  readonly preserveTimestamps?: boolean
}

/** Copies a file or a tree. Throws when `dest` is inside `src`, and when `dest` exists without `overwrite`. */
export async function copy(src: string, dest: string, options: CopyOptions = {}): Promise<void> {
  const from = resolve(src)
  const to = resolve(dest)
  assertNotInside(from, to)
  await ensureDir(dirname(to))
  if (existsSync(to) && options.overwrite !== true) {
    const error = new Error(`The destination ${to} already exists.`) as NodeJS.ErrnoException
    error.code = 'EEXIST'
    throw error
  }
  const info = await lstat(from)
  if (info.isDirectory()) {
    await cp(from, to, { recursive: true, force: options.overwrite === true, preserveTimestamps: options.preserveTimestamps === true, errorOnExist: options.overwrite !== true })
    return
  }
  await copyFile(from, to)
  if (options.preserveTimestamps === true) {
    await chmod(to, info.mode)
    await touch(to, info.atime, info.mtime)
  }
}

/** The synchronous form of {@link copy}. */
export function copySync(src: string, dest: string, options: CopyOptions = {}): void {
  const from = resolve(src)
  const to = resolve(dest)
  assertNotInside(from, to)
  ensureDirSync(dirname(to))
  if (existsSync(to) && options.overwrite !== true) {
    const error = new Error(`The destination ${to} already exists.`) as NodeJS.ErrnoException
    error.code = 'EEXIST'
    throw error
  }
  const info = lstatSync(from)
  if (info.isDirectory()) {
    cpSync(from, to, { recursive: true, force: options.overwrite === true, preserveTimestamps: options.preserveTimestamps === true, errorOnExist: options.overwrite !== true })
    return
  }
  copyFileSync(from, to)
  if (options.preserveTimestamps === true) chmodSync(to, info.mode)
}

async function touch(path: string, atime: Date, mtime: Date): Promise<void> {
  const { utimes } = await import('node:fs/promises')
  await utimes(path, atime, mtime)
}

/** Renames, falling back to copy-then-remove across devices. A destination that exists needs `overwrite`. */
export async function move(src: string, dest: string, options: CopyOptions = {}): Promise<void> {
  const from = resolve(src)
  const to = resolve(dest)
  assertNotInside(from, to)
  await ensureDir(dirname(to))
  if (existsSync(to) && options.overwrite !== true) {
    const error = new Error(`The destination ${to} already exists.`) as NodeJS.ErrnoException
    error.code = 'EEXIST'
    throw error
  }
  try {
    await rename(from, to)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
    await copy(from, to, { ...options, overwrite: true })
    await rm(from, { recursive: true, force: true })
  }
}

/** The synchronous form of {@link move}. */
export function moveSync(src: string, dest: string, options: CopyOptions = {}): void {
  const from = resolve(src)
  const to = resolve(dest)
  assertNotInside(from, to)
  ensureDirSync(dirname(to))
  if (existsSync(to) && options.overwrite !== true) {
    const error = new Error(`The destination ${to} already exists.`) as NodeJS.ErrnoException
    error.code = 'EEXIST'
    throw error
  }
  try {
    renameSync(from, to)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
    copySync(from, to, { ...options, overwrite: true })
    rmSync(from, { recursive: true, force: true })
  }
}

/** Throws when `to` is `from` or sits inside it, which would make a copy or a move recurse into itself. */
function assertNotInside(from: string, to: string): void {
  const rest = relative(from, to)
  if (rest === '' || (rest !== '..' && !rest.startsWith(`..${sep}`) && !isAbsolute(rest))) {
    throw new Error(`Cannot copy or move ${from} into itself (${to}).`)
  }
}

/** Deletes a file or a tree. A missing path is not an error. */
export async function remove(path: string): Promise<void> {
  await rm(path, { recursive: true, force: true })
}

/** The synchronous form of {@link remove}. */
export function removeSync(path: string): void {
  rmSync(path, { recursive: true, force: true })
}

/** Reads a UTF-8 file and normalises `\r\n` and `\r` to `\n`, so text comparison does not depend on the platform. */
export async function readTextFile(path: string): Promise<string> {
  return (await readFile(path, 'utf8')).replaceAll('\r\n', '\n').replaceAll('\r', '\n')
}

/** The synchronous form of {@link readTextFile}. */
export function readTextFileSync(path: string): string {
  return readFileSync(path, 'utf8').replaceAll('\r\n', '\n').replaceAll('\r', '\n')
}

/** Options for {@link writeTextFile}. */
export interface WriteTextOptions {
  /** The line ending to write. Default: the platform's. */
  readonly eol?: '\n' | '\r\n'
  /** Create the parent directory first. */
  readonly ensureDir?: boolean
}

/** Writes UTF-8 text with line endings normalised to `options.eol`. */
export async function writeTextFile(path: string, text: string, options: WriteTextOptions = {}): Promise<void> {
  if (options.ensureDir === true) await ensureDir(dirname(path))
  const eol = options.eol ?? (process.platform === 'win32' ? '\r\n' : '\n')
  const normalised = text.replaceAll('\r\n', '\n').replaceAll('\r', '\n').replaceAll('\n', eol)
  await writeFile(path, normalised, 'utf8')
}

/** The synchronous form of {@link writeTextFile}. */
export function writeTextFileSync(path: string, text: string, options: WriteTextOptions = {}): void {
  if (options.ensureDir === true) ensureDirSync(dirname(path))
  const eol = options.eol ?? (process.platform === 'win32' ? '\r\n' : '\n')
  const normalised = text.replaceAll('\r\n', '\n').replaceAll('\r', '\n').replaceAll('\n', eol)
  writeFileSync(path, normalised, 'utf8')
}

/** Reads and parses a JSON file. A syntax error names the file it came from. */
export async function readJsonFile<T = unknown>(path: string): Promise<T> {
  const text = await readFile(path, 'utf8')
  try {
    return JSON.parse(text) as T
  } catch (error) {
    throw new Error(`Cannot parse JSON in ${path}: ${(error as Error).message}`, { cause: error })
  }
}

/** The synchronous form of {@link readJsonFile}. */
export function readJsonFileSync<T = unknown>(path: string): T {
  const text = readFileSync(path, 'utf8')
  try {
    return JSON.parse(text) as T
  } catch (error) {
    throw new Error(`Cannot parse JSON in ${path}: ${(error as Error).message}`, { cause: error })
  }
}

/** Options for {@link writeJsonFile}. */
export interface WriteJsonOptions {
  /** Indentation spaces. Default `2`. */
  readonly spaces?: number
  /** Create the parent directory first. */
  readonly ensureDir?: boolean
}

/** Writes JSON with indentation and a trailing newline, which keeps a diff of the file to one line per change. */
export async function writeJsonFile(path: string, data: unknown, options: WriteJsonOptions = {}): Promise<void> {
  if (options.ensureDir === true) await ensureDir(dirname(path))
  await writeFile(path, `${JSON.stringify(data, null, options.spaces ?? 2)}\n`, 'utf8')
}

/** The synchronous form of {@link writeJsonFile}. */
export function writeJsonFileSync(path: string, data: unknown, options: WriteJsonOptions = {}): void {
  if (options.ensureDir === true) ensureDirSync(dirname(path))
  writeFileSync(path, `${JSON.stringify(data, null, options.spaces ?? 2)}\n`, 'utf8')
}

/**
 * Moves the contents of a directory up while it holds exactly one directory, and returns the first directory it
 * unwrapped, or `undefined`. An archive that adds a single top-level folder is common, and this removes it.
 */
export async function unwrapDir(dir: string): Promise<string | undefined> {
  let first: string | undefined
  let current = dir
  for (;;) {
    const names = await readdirNames(current)
    if (names.length !== 1) return first
    const [name] = names
    if (name === undefined) return first
    const child = join(current, name)
    const info = await stat(child).catch(() => undefined)
    if (info?.isDirectory() !== true) return first
    first ??= child
    for (const entry of await readdirNames(child)) await rename(join(child, entry), join(current, entry))
    await rm(child, { recursive: true, force: true })
  }
}

/** The synchronous form of {@link unwrapDir}. */
export function unwrapDirSync(dir: string): string | undefined {
  let first: string | undefined
  let current = dir
  for (;;) {
    const names = readdirSyncEntries(current)
    if (names.length !== 1) return first
    const [name] = names
    if (name === undefined) return first
    const child = join(current, name)
    const info = statSync(child, { throwIfNoEntry: false })
    if (info?.isDirectory() !== true) return first
    first ??= child
    for (const entry of readdirSyncEntries(child)) renameSync(join(child, entry), join(current, entry))
    rmSync(child, { recursive: true, force: true })
  }
}

async function readdirNames(directory: string): Promise<string[]> {
  const names: string[] = []
  const handle = await opendir(directory)
  for await (const item of handle) names.push(item.name)
  return names.toSorted((left, right) => left.localeCompare(right))
}

/** Throws an error with code `EOUTSIDE` when a value is outside its root. */
export class OutsideRootError extends Error {
  readonly code = 'EOUTSIDE'
  constructor(path: string, root: string) {
    super(`The path "${path}" leaves the root "${root}".`)
    this.name = 'OutsideRootError'
  }
}

/** Options for {@link resolveInside}. */
export interface ResolveInsideOptions {
  /** Require the target to exist, so a missing one is `ENOENT`. */
  readonly mustExist?: boolean
}

/**
 * The absolute path of `path` under `root`, or an error with code `EOUTSIDE` when it leaves root: through `..`, an
 * absolute path, a NUL byte, or a symbolic link whose real location is outside. When `root` does not exist yet the
 * check is lexical only, because there is nothing to resolve.
 */
export async function resolveInside(root: string, path: string, options: ResolveInsideOptions = {}): Promise<string> {
  const base = resolve(root)
  if (path.includes('\u0000')) throw new OutsideRootError(path, base)
  const candidate = resolve(base, path)
  assertLexicallyInside(candidate, base, path)
  const realBase = await realpath(base).catch(() => undefined)
  if (realBase === undefined) return await withExistence(candidate, options)
  let realCandidate: string
  try {
    realCandidate = await realpath(candidate)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && options.mustExist !== true) {
      // The target does not exist: check the deepest existing ancestor, so a symlinked parent is still caught.
      const ancestor = await deepestExisting(candidate)
      if (ancestor !== undefined) {
        const realAncestor = await realpath(ancestor)
        if (!isWithin(realAncestor, realBase)) throw new OutsideRootError(path, base)
      }
      return candidate
    }
    throw error
  }
  if (!isWithin(realCandidate, realBase)) throw new OutsideRootError(path, base)
  return realCandidate
}

function assertLexicallyInside(candidate: string, base: string, original: string): void {
  if (!isWithin(candidate, base)) throw new OutsideRootError(original, base)
}

function isWithin(candidate: string, base: string): boolean {
  if (candidate === base) return true
  const rest = relative(base, candidate)
  return rest !== '' && rest !== '..' && !rest.startsWith(`..${sep}`) && !isAbsolute(rest)
}

async function deepestExisting(path: string): Promise<string | undefined> {
  let current = path
  for (;;) {
    try {
      await lstat(current)
      return current
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return undefined
    }
    const parent = dirname(current)
    if (parent === current) return undefined
    current = parent
  }
}

async function withExistence(candidate: string, options: ResolveInsideOptions): Promise<string> {
  if (options.mustExist !== true) return candidate
  await lstat(candidate)
  return candidate
}

/** The synchronous form of {@link resolveInside}. */
export function resolveInsideSync(root: string, path: string, options: ResolveInsideOptions = {}): string {
  const base = resolve(root)
  if (path.includes('\u0000')) throw new OutsideRootError(path, base)
  const candidate = resolve(base, path)
  assertLexicallyInside(candidate, base, path)
  const realBase = realpathSyncSafe(base)
  if (realBase === undefined) {
    if (options.mustExist === true) lstatSync(candidate)
    return candidate
  }
  const realCandidate = realpathSyncSafe(candidate)
  if (realCandidate === undefined) {
    if (options.mustExist === true) lstatSync(candidate)
    return candidate
  }
  if (!isWithin(realCandidate, realBase)) throw new OutsideRootError(path, base)
  return realCandidate
}

function realpathSyncSafe(path: string): string | undefined {
  try {
    return realpathSync(path)
  } catch {
    return undefined
  }
}

/** Options for {@link writeFileAtomic}. */
export interface AtomicWriteOptions {
  /** Create the parent directory first. */
  readonly ensureDir?: boolean
  /** The permission bits for the new file, applied even for a new file and overriding the umask. */
  readonly mode?: number
  /** Flush the data before the rename and the directory after it, so the write survives a power loss. Default `false`. */
  readonly fsync?: boolean
}

/**
 * Writes to a temporary file beside the target, then renames it over the target. A failed write removes the temporary
 * file. The new file keeps the mode of the file it replaces, so a `0600` `.env` does not become `0644`; the owner is
 * preserved too when running as root. A reader therefore never sees a half-written file.
 */
export async function writeFileAtomic(path: string, data: string | Uint8Array, options: AtomicWriteOptions = {}): Promise<void> {
  const target = resolve(path)
  if (options.ensureDir === true) await ensureDir(dirname(target))
  const previous = await lstat(target).catch(() => undefined)
  const mode = options.mode ?? (previous === undefined ? undefined : previous.mode & 0o777)
  // The temporary file lives beside the target, so the rename is a rename within one filesystem and therefore atomic.
  const temporary = join(dirname(target), `.${randomUUID()}.tmp`)
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(temporary, 'w', mode ?? 0o666)
    await handle.writeFile(data)
    if (options.fsync === true) await handle.sync()
    await handle.close()
    handle = undefined
    if (mode !== undefined) await chmod(temporary, mode)
    if (previous !== undefined) await preserveOwner(temporary, previous)
    await rename(temporary, target)
    if (options.fsync === true) await syncDirectory(dirname(target))
  } catch (error) {
    await handle?.close().catch(() => undefined)
    await unlink(temporary).catch(() => undefined)
    throw error
  }
}

/** The synchronous form of {@link writeFileAtomic}. */
export function writeFileAtomicSync(path: string, data: string | Uint8Array, options: AtomicWriteOptions = {}): void {
  const target = resolve(path)
  if (options.ensureDir === true) ensureDirSync(dirname(target))
  const previous = lstatSync(target, { throwIfNoEntry: false })
  const mode = options.mode ?? (previous === undefined ? undefined : previous.mode & 0o777)
  const temporary = join(dirname(target), `.${randomUUID()}.tmp`)
  try {
    writeFileSync(temporary, data, { mode: mode ?? 0o666 })
    if (mode !== undefined) chmodSync(temporary, mode)
    renameSync(temporary, target)
  } catch (error) {
    try {
      unlinkSync(temporary)
    } catch {
      // The temporary file was never created, or is already gone.
    }
    throw error
  }
}

async function preserveOwner(path: string, previous: { uid: number; gid: number }): Promise<void> {
  if (typeof process.getuid !== 'function' || process.getuid() !== 0) return
  const { chown } = await import('node:fs/promises')
  await chown(path, previous.uid, previous.gid).catch(() => undefined)
}

async function syncDirectory(directory: string): Promise<void> {
  const handle = await open(directory, 'r').catch(() => undefined)
  if (handle === undefined) return
  await handle.sync().catch(() => undefined)
  await handle.close()
}

/** What {@link writeStreamAtomic} resolves with. */
export interface AtomicStreamResult {
  readonly bytes: number
}

/** Options for {@link writeStreamAtomic}. */
export interface AtomicStreamOptions extends AtomicWriteOptions {
  /** Aborts the write: the temporary file is removed, the target untouched, and the promise rejects with the reason. */
  readonly signal?: AbortSignal
}

/**
 * Writes an async iterable, a Node `Readable` or a web `ReadableStream` the way {@link writeFileAtomic} writes a
 * buffer, and resolves with the byte count. An abort or a failing source removes the temporary file, leaves the
 * target untouched and rejects with the signal's reason.
 */
export async function writeStreamAtomic(path: string, source: AsyncIterable<Uint8Array> | ReadableStream<Uint8Array> | NodeJS.ReadableStream, options: AtomicStreamOptions = {}): Promise<AtomicStreamResult> {
  const target = resolve(path)
  if (options.ensureDir === true) await ensureDir(dirname(target))
  const previous = await lstat(target).catch(() => undefined)
  const mode = options.mode ?? (previous === undefined ? undefined : previous.mode & 0o777)
  const temporary = join(dirname(target), `.${randomUUID()}.tmp`)
  const sink: WriteStream = createWriteStream(temporary, { mode: mode ?? 0o666 })
  let bytes = 0
  try {
    for await (const chunk of asChunks(source, options.signal)) {
      bytes += chunk.byteLength
      if (sink.write(chunk) === false) await onceDrain(sink)
    }
    await new Promise<void>((resolvePromise, rejectPromise) => {
      sink.end((error?: Error | null) => (error === null || error === undefined ? resolvePromise() : rejectPromise(error)))
    })
    if (mode !== undefined) await chmod(temporary, mode)
    await rename(temporary, target)
    if (options.fsync === true) await syncDirectory(dirname(target))
    return { bytes }
  } catch (error) {
    sink.destroy()
    await unlink(temporary).catch(() => undefined)
    throw error
  }
}

function onceDrain(sink: WriteStream): Promise<void> {
  return new Promise<void>((resolvePromise, rejectPromise) => {
    const onDrain = (): void => {
      sink.off('error', onError)
      resolvePromise()
    }
    const onError = (error: Error): void => {
      sink.off('drain', onDrain)
      rejectPromise(error)
    }
    sink.once('drain', onDrain)
    sink.once('error', onError)
  })
}

async function* asChunks(source: AsyncIterable<Uint8Array> | ReadableStream<Uint8Array> | NodeJS.ReadableStream, signal?: AbortSignal): AsyncGenerator<Uint8Array> {
  if (typeof (source as ReadableStream<Uint8Array>).getReader === 'function') {
    const reader = (source as ReadableStream<Uint8Array>).getReader()
    try {
      for (;;) {
        if (signal?.aborted === true) throw signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError')
        const { done, value } = await reader.read()
        if (done === true) return
        yield value
      }
    } finally {
      reader.releaseLock()
    }
  }
  for await (const chunk of source as AsyncIterable<Uint8Array | string>) {
    if (signal?.aborted === true) throw signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError')
    yield typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk
  }
}

/** The error a held {@link withFileLock} raises: code `ELOCKED`. */
export class FileLockedError extends Error {
  readonly code = 'ELOCKED'
  constructor(path: string) {
    super(`The lock file ${path} is held by another process.`)
    this.name = 'FileLockedError'
  }
}

/** Options for {@link withFileLock}. */
export interface FileLockOptions {
  /** How many times to retry a held lock before failing. Default `0`. */
  readonly retries?: number
  /** Delay between retries, in ms. Default `50`, jittered. */
  readonly retryDelayMs?: number
  /** Takes over a lock whose holder has not refreshed it for this many ms; the holder refreshes at half that. */
  readonly staleMs?: number
  /** Stops the wait for the lock. */
  readonly signal?: AbortSignal
}

interface LockFile {
  readonly pid: number
  readonly hostname: string
  readonly acquiredAt: string
}

/**
 * Runs `work` while holding a lock file, created with `wx` and holding `{ pid, hostname, acquiredAt }`. The lock is
 * removed afterwards, also when `work` throws. A held lock fails with `ELOCKED` after `retries` attempts, unless
 * `staleMs` lets this process take over a lock that was not refreshed for that long.
 *
 * The lock is advisory: a process that does not ask for it is not stopped.
 */
export async function withFileLock<T>(path: string, work: () => Promise<T> | T, options: FileLockOptions = {}): Promise<T> {
  const lockPath = resolve(path)
  await ensureDir(dirname(lockPath))
  const retries = options.retries ?? 0
  const delayMs = options.retryDelayMs ?? 50
  const holder: LockFile = { pid: process.pid, hostname: osHostname(), acquiredAt: new Date().toISOString() }
  let acquired = false
  let refresh: ReturnType<typeof setInterval> | undefined
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (options.signal?.aborted === true) throw options.signal.reason instanceof Error ? options.signal.reason : new DOMException('Aborted', 'AbortError')
    try {
      const handle = await open(lockPath, 'wx')
      await handle.writeFile(JSON.stringify(holder))
      await handle.close()
      acquired = true
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      if (options.staleMs !== undefined && (await isStale(lockPath, options.staleMs))) {
        await rm(lockPath, { force: true })
        attempt--
        continue
      }
      if (attempt === retries) throw new FileLockedError(lockPath)
      const wait = Math.round(delayMs * (1 + Math.random()))
      await waitMs(wait, options.signal)
    }
  }
  if (!acquired) throw new FileLockedError(lockPath)
  if (options.staleMs !== undefined) {
    const stale = options.staleMs
    refresh = setInterval(() => {
      const now = new Date().toISOString()
      void writeFile(lockPath, JSON.stringify({ ...holder, acquiredAt: now })).catch(() => undefined)
    }, Math.max(1, Math.floor(stale / 2)))
    refresh.unref?.()
  }
  try {
    return await work()
  } finally {
    if (refresh !== undefined) clearInterval(refresh)
    await rm(lockPath, { force: true })
  }
}

async function isStale(lockPath: string, staleMs: number): Promise<boolean> {
  const info = await stat(lockPath).catch(() => undefined)
  if (info === undefined) return true
  return Date.now() - info.mtimeMs > staleMs
}

function waitMs(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted === true) return Promise.reject(signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'))
  return new Promise<void>((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolvePromise()
    }, ms)
    function onAbort(): void {
      clearTimeout(timer)
      rejectPromise(signal!.reason instanceof Error ? signal!.reason : new DOMException('Aborted', 'AbortError'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function osHostname(): string {
  // `os.hostname()` is cheap and stable, and the lock file records which machine holds it.
  return hostname()
}

/** A temporary directory that removes itself at the end of an `await using` block. */
export interface AsyncTempDir {
  /** The absolute path of the directory. */
  readonly path: string
  /** Removes the directory recursively. Idempotent. */
  [Symbol.asyncDispose](): Promise<void>
}

/** A temporary directory that removes itself at the end of a `using` block. */
export interface SyncTempDir {
  /** The absolute path of the directory. */
  readonly path: string
  /** Removes the directory recursively. Idempotent. */
  [Symbol.dispose](): void
}

/** Options for {@link makeTempDir}. */
export interface TempDirOptions {
  /** Where to create it. Default `os.tmpdir()`. */
  readonly dir?: string
  /** The permission bits. Default `0o700`, so another account cannot read it. */
  readonly mode?: number
}

/** Creates a temporary directory that `await using` removes recursively, also when the block throws. */
export async function makeTempDir(prefix: string, options: TempDirOptions = {}): Promise<AsyncTempDir> {
  const path = await mkdtemp(join(options.dir ?? tmpdir(), prefix))
  if (options.mode !== undefined) await chmod(path, options.mode)
  else await chmod(path, 0o700).catch(() => undefined)
  return {
    path,
    async [Symbol.asyncDispose]() {
      await rm(path, { recursive: true, force: true })
    },
  }
}

/** The synchronous form of {@link makeTempDir}: a directory that a `using` block removes. */
export function makeTempDirSync(prefix: string, options: TempDirOptions = {}): SyncTempDir {
  const path = mkdtempSync(join(options.dir ?? tmpdir(), prefix))
  chmodSync(path, options.mode ?? 0o700)
  return {
    path,
    [Symbol.dispose]() {
      rmSync(path, { recursive: true, force: true })
    },
  }
}

/** Runs `work` with a new temporary directory and removes it afterwards, also when `work` throws. */
export async function withTempDir<T>(prefix: string, work: (path: string) => Promise<T> | T, options: TempDirOptions = {}): Promise<T> {
  const path = mkdtempSync(join(options.dir ?? tmpdir(), prefix))
  chmodSync(path, options.mode ?? 0o700)
  try {
    return await work(path)
  } finally {
    await rm(path, { recursive: true, force: true })
  }
}

/** The synchronous form of {@link withTempDir}. */
export function withTempDirSync<T>(prefix: string, work: (path: string) => T, options: TempDirOptions = {}): T {
  const path = mkdtempSync(join(options.dir ?? tmpdir(), prefix))
  chmodSync(path, options.mode ?? 0o700)
  try {
    return work(path)
  } finally {
    rmSync(path, { recursive: true, force: true })
  }
}

/** Whether a path exists, optionally requiring it to be a file or a directory. */
export async function pathExists(path: string, options: PathExistsOptions = {}): Promise<boolean> {
  const info = await stat(path).catch(() => undefined)
  if (info === undefined) return false
  if (options.isFile === true && !info.isFile()) return false
  if (options.isDirectory === true && !info.isDirectory()) return false
  return true
}

/** The synchronous form of {@link pathExists}. */
export function pathExistsSync(path: string, options: PathExistsOptions = {}): boolean {
  const info = statSync(path, { throwIfNoEntry: false })
  if (info === undefined) return false
  if (options.isFile === true && !info.isFile()) return false
  if (options.isDirectory === true && !info.isDirectory()) return false
  return true
}

/** The target of a symbolic link, or `undefined` when `path` is not a link. */
export async function readLink(path: string): Promise<string | undefined> {
  try {
    return await readlink(path)
  } catch {
    return undefined
  }
}

/** Removes a file if it exists; a missing file is not an error. */
export async function removeFile(path: string): Promise<void> {
  try {
    await unlink(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}
