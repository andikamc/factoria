/**
 * Public contracts of `@factoria-js/storage`: disks, S3 settings and safe uploads.
 */

import type { HttpContext } from '@factoria-js/core'
import type { Router } from '@factoria-js/http'

/** What a disk accepts as file contents. */
export type FileContents = string | Uint8Array | ReadableStream<Uint8Array>

export interface PutOptions {
  /** Stored as `Content-Type` on S3. Ignored by the local disk. */
  readonly contentType?: string
  /**
   * Stored as `Content-Disposition` on S3: the name a browser shows when the object is downloaded.
   * Part of the SigV4 signature, and sent at `CreateMultipartUpload` for multipart uploads. A value
   * with a carriage return or line feed is refused with FCT_E104. Ignored by the local disk.
   */
  readonly contentDisposition?: string
  /**
   * Stored as `Cache-Control` on S3: on the single `PUT` and on `CreateMultipartUpload`. A value with a
   * carriage return, line feed or NUL is refused with FCT_E104. Ignored by the local disk.
   */
  readonly cacheControl?: string
  /**
   * Who may read the file. `public` makes the local file mode 0o644 (default and `private`: 0o600). On S3
   * it is sent as `x-amz-acl: public-read` (or `private`) on the single `PUT` and on `CreateMultipartUpload`.
   * Default: private.
   */
  readonly visibility?: 'public' | 'private'
  /**
   * Cancels the write. On S3 the request in flight stops and a multipart upload is aborted, so no
   * partial object and no dangling upload remain; the error is FCT_E125 with `reason: 'aborted'` in
   * its meta. On the local disk the copy stops and the temporary file is removed.
   */
  readonly signal?: AbortSignal
}

/**
 * A place files live. Paths are relative keys such as `reports/2026/q1.pdf`; `..`, absolute paths
 * and NUL bytes are refused with FCT_E104 before any I/O happens.
 */
export interface Disk {
  /** `private` disks are never served directly; `storeUpload` refuses `public` ones by default. */
  readonly visibility: 'private' | 'public'
  /**
   * Writes the file. A stream is written as it is read, never held whole: the local disk pipes it to a
   * temporary file, the S3 disk sends it as a multipart upload in parts.
   */
  put(path: string, contents: FileContents, options?: PutOptions): Promise<void>
  /**
   * Streams the local file at `localFilePath` (a real file-system path, not a disk key) to `path`. Both
   * built-in disks have it; optional so a `Disk` written without it still type-checks.
   */
  putFile?(path: string, localFilePath: string, options?: PutOptions): Promise<void>
  /** The whole file. FCT_E105 when it does not exist. */
  get(path: string): Promise<Uint8Array>
  /** The file as a byte stream. FCT_E105 when it does not exist. */
  stream(path: string): Promise<ReadableStream<Uint8Array>>
  exists(path: string): Promise<boolean>
  /** Deletes the file. Deleting a missing file is not an error. */
  delete(path: string): Promise<void>
  /** The permanent URL of the file (only reachable when the storage serves it publicly). */
  url(path: string): string
  /** A URL that stops working after `expiresInSeconds`. */
  temporaryUrl(path: string, expiresInSeconds: number): Promise<string>
  /**
   * The key a URL from `url()` points to: the exact inverse of `url()`. `undefined` for any other URL, another
   * origin, a URL that does not parse, or a key that fails `normalizePath`. Optional: the local disk has it when
   * `baseUrl` is set, and the S3 disk always has it.
   */
  keyFromUrl?(url: string): string | undefined
  /**
   * True when `signature` was issued by `temporaryUrl(path)` and `expires` (epoch seconds) is in the future.
   * Present on the local disk and forwarded by `scoped`, `readOnly`, `restrictVisibility` and `filesystem`.
   */
  verifyTemporaryUrl?(path: string, expires: number, signature: string): boolean
  /** Driver operations, optional so a `Disk` written without them still type-checks. Both built-in disks have all of them: see `FullDisk`. */
  copy?(from: string, to: string, options?: { readonly visibility?: 'public' | 'private' }): Promise<void>
  move?(from: string, to: string, options?: { readonly visibility?: 'public' | 'private' }): Promise<void>
  stat?(path: string): Promise<FileStat>
  list?(directory: string, options?: ListOptions): AsyncIterable<ListEntry>
  deleteDirectory?(directory: string): Promise<void>
  makeDirectory?(directory: string): Promise<void>
  getVisibility?(path: string): Promise<'public' | 'private'>
  setVisibility?(path: string, visibility: 'public' | 'private', options?: SetVisibilityOptions): Promise<void>
}

/** Options of `setVisibility()`. */
export interface SetVisibilityOptions {
  /** Cancels an in-flight S3 `PutObjectAcl` request. Ignored by the local disk. */
  readonly signal?: AbortSignal
}

/** A file's size and modification time, as `stat()` reports them. */
export interface FileStat {
  readonly size: number
  readonly lastModified: Date
  /** The stored `Content-Type`. Only S3 knows it: the local disk leaves it out. */
  readonly contentType?: string
}

/** One entry of `list()`. Paths are relative to the disk root and `/`-separated. */
export interface ListEntry {
  readonly path: string
  readonly type: 'file' | 'directory'
}

export interface ListOptions {
  /** Also list everything below subdirectories. Default false: direct children only. */
  readonly recursive?: boolean
  /** Cancels the listing; honoured by `azure()` and `s3()`; the local disk ignores it. */
  readonly signal?: AbortSignal
}

export interface LocalDiskOptions {
  /** Directory every path is resolved under. Created on first write. */
  readonly root: string
  /** Prefix returned by `url()`, e.g. `https://cdn.example/files`. Without it `url()` returns the path. */
  readonly baseUrl?: string
  /** Secret signing `temporaryUrl()` links. Default: random per process. */
  readonly signingKey?: string
  /** Defaults to `public` when `root` contains a `public` path segment, else `private`. */
  readonly visibility?: 'private' | 'public'
}

/** A disk that always has `putFile` (both built-in disks). */
export interface StreamingDisk extends Disk {
  putFile(path: string, localFilePath: string, options?: PutOptions): Promise<void>
}

/** A built-in disk: every driver operation is present (the members are required, not optional as on `Disk`). */
export interface FullDisk extends StreamingDisk {
  copy(from: string, to: string, options?: { readonly visibility?: 'public' | 'private' }): Promise<void>
  move(from: string, to: string, options?: { readonly visibility?: 'public' | 'private' }): Promise<void>
  stat(path: string): Promise<FileStat>
  list(directory: string, options?: ListOptions): AsyncIterable<ListEntry>
  deleteDirectory(directory: string): Promise<void>
  /** Local: creates the directory. S3 has no directories, so this does nothing there. */
  makeDirectory(directory: string): Promise<void>
  getVisibility(path: string): Promise<'public' | 'private'>
  setVisibility(path: string, visibility: 'public' | 'private', options?: SetVisibilityOptions): Promise<void>
}

/** A local disk can also check the links it signed. */
export interface LocalDisk extends FullDisk {
  readonly root: string
  /** True when `signature` was issued by `temporaryUrl(path)` and `expires` (epoch seconds) is in the future. */
  verifyTemporaryUrl(path: string, expires: number, signature: string): boolean
  /** The absolute file-system path of a key inside the root. Lexical check only (no realpath walk); FCT_E104 when it leaves the root. */
  path(path: string): string
}

/** An S3 disk: the driver operations plus a presigned upload URL. */
export interface S3Disk extends FullDisk {
  /**
   * A presigned `PUT` URL, valid for `expiresInSeconds`. With `contentType`, the upload must send that
   * `Content-Type`: it is a signed header and comes back in `headers`.
   */
  temporaryUploadUrl(path: string, expiresInSeconds: number, options?: { readonly contentType?: string }): Promise<{ url: string; headers: Record<string, string> }>
}

export interface S3DiskOptions {
  /** Defaults to `https://s3.<region>.amazonaws.com`. */
  readonly endpoint?: string
  readonly bucket: string
  readonly region: string
  readonly accessKeyId: string
  readonly secretAccessKey: string
  readonly sessionToken?: string
  /** `endpoint/bucket/key` instead of `bucket.endpoint/key`. Needed for MinIO and most local servers. */
  readonly forcePathStyle?: boolean
  /**
   * Base of `url()` when the bucket is served through a CDN or a custom domain, e.g. `https://cdn.example/files`:
   * `url()` returns this base, a slash, and the encoded key. Must be an absolute `http:` or `https:` URL without a
   * query or fragment, else the factory throws a RangeError. Presigned URLs still use the bucket endpoint.
   */
  readonly publicUrl?: string
  /**
   * Send requests with this `fetch` instead of the built-in `node:http(s)` transport (tests, custom
   * agents, proxies). The built-in transport, like the global `fetch`, ignores `HTTP_PROXY` /
   * `HTTPS_PROXY` unless Node runs with `NODE_USE_ENV_PROXY=1`; to send through a proxy in other
   * setups, pass a `fetch` that uses one. Note: `fetch` keeps extra copies of request bodies, so
   * multipart uploads use more memory with it.
   */
  readonly fetch?: typeof fetch
  /**
   * Timeout per S3 request, in ms: the connection must open, and the socket must not stay idle,
   * within this time, or the request is aborted (FCT_E107; FCT_E125 inside a multipart upload, which
   * is then aborted). It bounds silence, not total duration: a large part that keeps sending bytes is
   * not cut off. Default 30 000.
   */
  readonly timeoutMs?: number
  /** Clock override (tests). */
  readonly now?: () => Date
  /**
   * Bytes per part of a multipart upload. Default 8 MiB; at least 5 MiB (the S3 minimum for every part
   * but the last), at most 5 GiB.
   */
  readonly partSize?: number
  /** Parts uploaded at the same time. Default 4. Memory per upload is about `partSize × (concurrency + 1)`. */
  readonly concurrency?: number
  /**
   * Bodies of known length up to this many bytes go in one `PUT`; streams and larger bodies use a
   * multipart upload. Default: `partSize`.
   */
  readonly multipartThreshold?: number
}

export interface StorageConfig {
  /** Name of the disk used when none is asked for. */
  readonly default: string
  readonly disks: Readonly<Record<string, Disk>>
}

export interface StorageManager {
  /** The named disk, or the default one. FCT_E105 is not used here: an unknown name is a programming error. */
  disk(name?: string): Filesystem
  /**
   * Replaces the named disk, or the default one, with a fresh local disk in a temporary directory, so code
   * that reads `disk(name)` gets an empty disk. `cleanup()` on the result restores the original disk.
   */
  fake(name?: string): Promise<FakeFilesystem>
  readonly names: readonly string[]
}

/**
 * File types `storeUpload` and `sniffType` can recognise from their first bytes. `application/zip` covers every ZIP
 * container (XLSX, DOCX, PPTX, XLSM), `application/x-ole-storage` every legacy OLE file (XLS, DOC, PPT).
 * `text/plain` is only detected when explicitly opted into via `{ text: true }` or `allowedTypes`.
 */
export type DetectedType =
  | 'image/png'
  | 'image/jpeg'
  | 'image/gif'
  | 'image/webp'
  | 'application/pdf'
  | 'application/zip'
  | 'application/x-ole-storage'
  | 'video/mp4'
  | 'video/quicktime'
  | 'video/3gpp'
  | 'video/3gpp2'
  | 'video/webm'
  | 'video/x-matroska'
  | 'video/x-msvideo'
  | 'text/plain'

/** Options of `sniffType()`. */
export interface SniffOptions {
  /** Also recognise NUL-free valid UTF-8 as `text/plain` when no binary signature matches. Default `false`. */
  readonly text?: boolean
}

/**
 * A disk, wrapped with the Laravel `Storage` method set. `storage.disk()` returns one; `filesystem(disk)`
 * wraps any `Disk`. Every method delegates to the disk: the disk's native operation when it has one, and a
 * generic fallback built on `put`, `get`, `stream` and `list` otherwise.
 */
export interface Filesystem extends Disk {
  /** True when nothing is stored at `path`. */
  missing(path: string): Promise<boolean>
  /** The file decoded as UTF-8. FCT_E105 when it does not exist. */
  text(path: string): Promise<string>
  /** The file parsed as JSON. A parse error throws an Error that names `path`, with the SyntaxError as `cause`. */
  json<T = unknown>(path: string): Promise<T>
  /** Deletes each path. Deleting a missing file is not an error. */
  delete(paths: string | readonly string[]): Promise<void>
  /**
   * Copies a file: the disk's `copy` when present, otherwise streamed through `put`. With `visibility`, the
   * copy is stored with that visibility (local file mode, or S3 `x-amz-acl`).
   */
  copy(from: string, to: string, options?: { readonly visibility?: 'public' | 'private' }): Promise<void>
  /** Moves a file: the disk's `move` when present, otherwise a copy followed by a delete. `visibility` as for `copy`. */
  move(from: string, to: string, options?: { readonly visibility?: 'public' | 'private' }): Promise<void>
  /** Size in bytes. Needs `stat` on the disk (FCT_E140 otherwise). */
  size(path: string): Promise<number>
  /** Modification time. Needs `stat` on the disk (FCT_E140 otherwise). */
  lastModified(path: string): Promise<Date>
  /**
   * The MIME type: the stored `contentType` when set; else the type sniffed from the first 4 KiB; else the
   * extension's type; else `application/octet-stream`. A ZIP or OLE file takes the more specific Office type
   * of its extension (an `.xlsx` is a ZIP).
   */
  mimeType(path: string): Promise<string>
  /** Hex digest of the file, computed while it streams. Default `sha256`. */
  checksum(path: string, algorithm?: 'sha256' | 'md5'): Promise<string>
  /**
   * Adds `data` before the existing contents. Not atomic: reads the whole file, then writes it back. A missing
   * file counts as empty.
   */
  prepend(path: string, data: string | Uint8Array): Promise<void>
  /**
   * Adds `data` after the existing contents. Not atomic: reads the whole file, then writes it back. A missing
   * file counts as empty.
   */
  append(path: string, data: string | Uint8Array): Promise<void>
  /** Paths of the files directly in `directory` (`''` is the root). Needs `list` (FCT_E140 otherwise). */
  files(directory?: string): Promise<string[]>
  /** Paths of every file below `directory`, at any depth. */
  allFiles(directory?: string): Promise<string[]>
  /** Paths of the directories directly in `directory`. */
  directories(directory?: string): Promise<string[]>
  /** Paths of every directory below `directory`, at any depth. */
  allDirectories(directory?: string): Promise<string[]>
  /**
   * True when the directory exists. On the local disk an existing empty directory counts; on other disks it
   * means at least one entry is stored under it.
   */
  directoryExists(directory: string): Promise<boolean>
  /** Creates the directory (FCT_E140 when the disk lacks `makeDirectory`). */
  makeDirectory(directory: string): Promise<void>
  /** Deletes the directory and everything in it (FCT_E140 when the disk lacks `deleteDirectory`). */
  deleteDirectory(directory: string): Promise<void>
  /** `public` or `private` (FCT_E140 when the disk lacks `getVisibility`). */
  getVisibility(path: string): Promise<'public' | 'private'>
  /** Changes who may read the file (FCT_E140 when the disk lacks `setVisibility`). */
  setVisibility(path: string, visibility: 'public' | 'private', options?: SetVisibilityOptions): Promise<void>
  /** A presigned upload URL; S3 only (FCT_E140 on other disks). */
  temporaryUploadUrl(path: string, expiresInSeconds: number, options?: { readonly contentType?: string }): Promise<{ url: string; headers: Record<string, string> }>
  /** The absolute file-system path of a key; local disk only (FCT_E140 on other disks). */
  path(path: string): string
  /**
   * A `Response` that streams the file as an attachment (`content-disposition: attachment`), named `name`
   * (default: the last path segment). FCT_E104 when `name` holds CR, LF or NUL.
   */
  download(path: string, name?: string, options?: ResponseOptions): Promise<Response>
  /** Like `download`, but shown inline in the browser (`content-disposition: inline`). */
  response(path: string, name?: string, options?: ResponseOptions): Promise<Response>
  /** A `Filesystem` limited to the directory `prefix` (see `scoped`). */
  scoped(prefix: string): Filesystem
  /** A `Filesystem` that refuses every write with FCT_E139 (see `readOnly`). */
  readOnly(): Filesystem
}

/** The `Headers` constructor's input, named here because this package does not declare the DOM `HeadersInit` type. */
type HeadersInput = ConstructorParameters<typeof Headers>[0]

/** Options of `download` and `response`. Caller headers are applied first; the framework's own `content-disposition`, `x-content-type-options`, `content-length` and (when `sandbox` is set) `content-security-policy` always win. */
export interface ResponseOptions {
  /** Replaces the `Content-Type` sniffed from the file. */
  readonly contentType?: string
  /** Sent as `Cache-Control`. */
  readonly cacheControl?: string
  /** Extra response headers. */
  readonly headers?: HeadersInput
  /**
   * Adds `content-security-policy: sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'`
   * alongside `x-content-type-options: nosniff` so inline responses cannot execute scripts or reach external
   * origins. Default `false`.
   */
  readonly sandbox?: boolean
}

/** A `Filesystem` on a fake disk from `storage.fake()`, with assertions for tests. */
export interface FakeFilesystem extends Filesystem {
  /** Throws an `AssertionError` naming each path that is not stored on the fake disk. */
  assertExists(path: string | readonly string[]): Promise<void>
  /** Throws an `AssertionError` naming each path that is stored on the fake disk. */
  assertMissing(path: string | readonly string[]): Promise<void>
  /** Removes the temporary directory and puts the original disk back. */
  cleanup(): Promise<void>
}

export interface UploadOptions {
  readonly disk: Disk
  /** Largest accepted file in bytes. Larger files are refused with FCT_E104. */
  readonly maxBytes: number
  /** Accepted types, matched against the sniffed type, never against the client's claim. */
  readonly allowedTypes: readonly DetectedType[]
  /** Directory on the disk. Default `uploads`. */
  readonly directory?: string
  /** Store on a disk whose `visibility` is `public`. Default false: refused. */
  readonly allowPublicDisk?: boolean
  /**
   * Refuses a file whose client extension does not fit its sniffed type (FCT_E104). `false` accepts it; the
   * type sniffing and `allowedTypes` still apply, and the stored extension is the one of the sniffed type.
   * Default true.
   */
  readonly checkExtension?: boolean
  /** Longest client file name kept as the label (`originalName`), in characters: an integer from 1 to 255. Default 120. The label is for display only and is never used as a path. */
  readonly maxLabelLength?: number
}

/** Options of `storeUploads`: the `storeUpload` rules, applied while the bytes stream in. */
export interface StreamingUploadOptions extends UploadOptions {
  /**
   * HTTP status of a multipart body refused because a count or size limit was exceeded: too many files, fields or
   * parts, or a field over `maxFieldSize`. `400` (default) or `422`. The code stays FCT_E124 and the message and meta
   * are unchanged; a malformed body stays 400, and a file over `maxBytes` stays FCT_E043 (413).
   */
  readonly limitStatus?: 400 | 422
  /** Form fields whose files are stored. Default: every file part. Files in other fields are refused. */
  readonly fields?: readonly string[]
  /** Most files stored from one request. Default 1. */
  readonly maxFiles?: number
  /** Largest non-file field value in bytes. Default 64 KiB. */
  readonly maxFieldSize?: number
  /** Most non-file fields. Default 100. */
  readonly maxFields?: number
  /**
   * The stored path of a file, relative to `directory`. Default `<uuid>.<extension>`. The result goes through
   * `normalizePath`: an empty, absolute or `..` path is refused with FCT_E104. `file.originalName` is the client's
   * label: do not use it as a path unless you sanitise it first.
   */
  readonly key?: (file: { readonly field: string; readonly originalName: string; readonly extension: string; readonly mimeType: DetectedType }) => string
  /** Who may read each stored file, forwarded to `put`. Default: private. */
  readonly visibility?: 'public' | 'private'
  /** Cancels the writes; an abort deletes the files already stored, like any other error. Forwarded to `put`. */
  readonly signal?: AbortSignal
  /** `sha256` hashes each file's bytes as they stream, and sets `StoredUpload.checksum` to the hex digest. */
  readonly checksum?: 'sha256'
}

/** What `storeUploads` stored, plus the form's text fields. */
export interface StoredUploads {
  readonly files: readonly (StoredUpload & { readonly field: string })[]
  /** Non-file fields; a repeated name keeps every value, in order. Prototype-less. */
  readonly fields: Readonly<Record<string, string | readonly string[]>>
}

export interface StoredUpload {
  /** Server-generated path on the disk: `<directory>/<uuid>.<ext>`. */
  readonly path: string
  readonly size: number
  /** The sniffed type. */
  readonly mimeType: DetectedType
  /** The client's file name reduced to a harmless label. Informational only: never used as a path. */
  readonly originalName: string
  /** Lowercase hex SHA-256 of the stored bytes. Set only when `checksum: 'sha256'` was passed to `storeUploads`. */
  readonly checksum?: string
}

/** Options of `spoolUploads`: the `storeUploads` rules, writing each accepted file to a temporary file. */
export interface SpoolUploadOptions {
  /** Largest accepted file in bytes. Larger files are refused with FCT_E104 / FCT_E043. */
  readonly maxBytes: number
  /** Accepted types, matched against the sniffed type, never against the client's claim. */
  readonly allowedTypes: readonly DetectedType[]
  /** Form fields whose files are spooled. Default: every file part. Files in other fields are refused. */
  readonly fields?: readonly string[]
  /** Most files spooled from one request. Default 1. */
  readonly maxFiles?: number
  /** Largest non-file field value in bytes. Default 64 KiB. */
  readonly maxFieldSize?: number
  /** Most non-file fields. Default 100. */
  readonly maxFields?: number
  /** Cancels the writes; an abort removes every temporary file created so far. */
  readonly signal?: AbortSignal
  /** Directory under which the temporary spool directory is created. Defaults to `os.tmpdir()`. */
  readonly tempDir?: string
  /**
   * Refuses a file whose client extension does not fit its sniffed type (FCT_E104). `false` accepts it; the
   * type sniffing and `allowedTypes` still apply, and the spooled extension is the one of the sniffed type.
   * Default true.
   */
  readonly checkExtension?: boolean
  /** Longest client file name kept as the label (`name`), in characters: an integer from 1 to 255. Default 120. The label is for display only and is never used as a path. */
  readonly maxLabelLength?: number
  /**
   * HTTP status of a multipart body refused because a count or size limit was exceeded: too many files, fields or
   * parts, or a field over `maxFieldSize`. `400` (default) or `422`. The code stays FCT_E124 and the message and meta
   * are unchanged; a malformed body stays 400, and a file over `maxBytes` stays FCT_E043 (413).
   */
  readonly limitStatus?: 400 | 422
}

/** One uploaded file written to a temporary file (mode `0o600`) by `spoolUploads`. */
export interface SpooledUpload {
  /** Form field name that carried the file. */
  readonly field: string
  /** The client's file name reduced to a harmless label. Informational only: never used as a path. */
  readonly name: string
  /** Absolute path to the temporary file on the local file system (mode `0o600`). */
  readonly path: string
  /** The sniffed type. */
  readonly type: DetectedType
  /** Size in bytes of the spooled file. */
  readonly size: number
  /** Lowercase hex SHA-256 of the spooled bytes. */
  readonly checksum: string
}

/** Result of `spoolUploads`, implementing `AsyncDisposable` to remove temporary files on disposal. */
export interface SpooledUploads extends AsyncDisposable {
  /** Accepted files written to temporary paths. */
  readonly files: readonly SpooledUpload[]
  /** Non-file fields; a repeated name keeps every value, in order. Prototype-less. */
  readonly fields: Readonly<Record<string, string | readonly string[]>>
  /** Removes the temporary files and spool directory created by this call. */
  [Symbol.asyncDispose](): Promise<void>
}

/** A finished tus upload, passed to `onComplete` after it has been written to the disk. */
export interface TusUpload {
  /** Opaque upload id: 128 random bits, base64url. */
  readonly id: string
  /** Disk key the file was written to: `<directory>/<id>`. */
  readonly path: string
  /** Total bytes, equal to the declared `Upload-Length`. */
  readonly size: number
  /** Upload-Metadata pairs, decoded. A key whose value is not valid base64 maps to `''`. */
  readonly metadata: Readonly<Record<string, string>>
  /** Sniffed type, when the content matched a known signature. */
  readonly type: DetectedType | undefined
}

/** Options of `tusUploads()`. */
export interface TusOptions {
  /** Disk the completed file is written to. */
  readonly disk: Disk
  /** Key prefix on the disk for completed files. Default `tus`. */
  readonly directory?: string
  /** Largest declared `Upload-Length` in bytes; larger declarations and PATCH bodies past it are refused with 413. */
  readonly maxSize: number
  /** Milliseconds an unfinished upload lives after its last change. Default 24 h. */
  readonly expireMs?: number
  /**
   * Sniffed types allowed to complete. Default: every upload is accepted, whatever its bytes. When set, unrecognised
   * content is refused with 415 as well as any other type.
   */
  readonly accept?: readonly DetectedType[]
  /** Runs after the file is written to the disk and the staging copy removed. */
  readonly onComplete?: (upload: TusUpload, ctx: Pick<HttpContext, 'request' | 'url' | 'requestId'>) => Promise<void>
  /** Origins allowed to call the endpoint from a browser (CORS). Default: none. */
  readonly allowedOrigins?: readonly string[]
  /** Directory holding the staging files. Default `os.tmpdir()`. */
  readonly tempDir?: string
}

/** What `tusUploads()` returns: the path prefix it was mounted under. */
export interface TusRoutes {
  /** Adds the tus routes to `router` under `prefix` (e.g. `/files`). */
  register(router: Router, prefix: string): void
  /** Removes expired unfinished uploads and their staging files. Returns how many were removed. */
  pruneExpired(): Promise<number>
}
