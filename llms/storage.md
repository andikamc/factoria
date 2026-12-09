# @factoria-js/storage

- **Version**: `1.1.0`
- **Directory**: `packages/storage`
- **Description**: Factoria storage: local and S3 (SigV4) disks and safe uploads

## README

# @factoria-js/storage

Disks for files: a local directory or any S3-compatible bucket (AWS SigV4 with `node:crypto`, no SDK), plus safe uploads. No runtime dependencies.

Every disk has the same API: `put`, `putFile`, `get`, `stream`, `exists`, `delete`, `url`, `temporaryUrl`.

## Set up

```ts
import { local, s3, storage } from '@factoria-js/storage'

export const plugin = storage({
  default: 'private',
  disks: {
    private: local({ root: 'storage/private' }),
    media: s3({
      endpoint: 'https://s3.eu-west-1.amazonaws.com',
      bucket: 'my-app-media',
      region: 'eu-west-1',
      accessKeyId: process.env.S3_KEY ?? '',
      secretAccessKey: process.env.S3_SECRET ?? '',
      forcePathStyle: false, // true for MinIO and most local S3 servers
    }),
  },
})
```

The plugin binds `'storage'`; `container.make('storage').disk('media')` returns a disk (the default one without a name).

## Read and write

```ts
import { local } from '@factoria-js/storage'

export async function example() {
  const disk = local({ root: 'storage/private', baseUrl: 'https://files.example.com' })
  await disk.put('reports/2026/q1.txt', 'hello')
  const bytes = await disk.get('reports/2026/q1.txt') // FCT_E105 when missing
  const exists = await disk.exists('reports/2026/q1.txt')
  const link = await disk.temporaryUrl('reports/2026/q1.txt', 300) // expires in 5 minutes
  await disk.delete('reports/2026/q1.txt')
  return { size: bytes.byteLength, exists, link }
}
```

- **Paths are keys, not file-system paths.** `..`, absolute paths (`/x`, `C:\x`), control characters and NUL bytes are refused with `FCT_E104` before anything happens. The local disk also refuses to follow a symlink out of its root.
- The local disk writes to a temporary file and renames it, so a reader never sees half a file.
- `local().temporaryUrl()` signs `path` and `expires` with HMAC-SHA256; check an incoming link with `disk.verifyTemporaryUrl(path, expires, signature)`. `scoped()`, `readOnly()`, `restrictVisibility()` and `filesystem()` forward `verifyTemporaryUrl` when the inner disk has it (`scoped()` verifies against the prefixed path).
- `s3().temporaryUrl()` returns a SigV4 presigned `GET` URL (at most 7 days).
- `s3({ publicUrl })` makes `url()` return the CDN or custom-domain base (an absolute `http:` or `https:` URL with no query or fragment) followed by the encoded key. Presigned URLs still use the bucket endpoint.
- `keyFromUrl(url)` is the exact inverse of `url()` on the local disk (when `baseUrl` is set) and on S3: it returns the key for a URL under the disk's public base, ignoring any query or fragment, and `undefined` for any other origin, an unparsable URL or a key that fails `normalizePath`. When `publicUrl` is set on S3, `keyFromUrl` also accepts the raw bucket origin URL (virtual-hosted and path-style forms). `scoped()` and the `Filesystem` wrappers forward it, returning `undefined` for keys outside the scope.
- `disk.putFile(path, localFilePath)` streams a file from the local file system to the disk without reading it whole. `localFilePath` is a real file-system path that you choose; `path` is the disk key and is checked like every other.

### Download file names and cancelling a write

`put`, `putFile` and `storeUploads` accept the same `PutOptions`:

| Option | S3 | Local disk |
|---|---|---|
| `contentType` | stored as `Content-Type` | ignored |
| `contentDisposition` | stored as `Content-Disposition`, so a download shows the name you give it, not the key | ignored |
| `signal` | stops the write; a multipart upload is aborted, so no object and no in-progress upload remain (`FCT_E125` with `meta.reason: 'aborted'`) | stops the copy and removes the temporary file |

- `putFile` and `put` accept these, so an export job can name its download and cancel the upload when it is stopped:

```ts
export async function publish(report: ReadableStream<Uint8Array>, localCopy: string, signal: AbortSignal) {
  await exports.putFile('reports/laporan-absensi-1.xlsx', localCopy, {
    contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    contentDisposition: 'attachment; filename="Laporan Absensi (1).xlsx"',
    signal,
  })
  await exports.put('reports/2026-q1.xlsx', report, { contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })
}
```

A `contentDisposition` with a carriage return or line feed is refused with `FCT_E104` before anything is written, so one value cannot splice another header into the request.

## Large files and streams on S3

`s3().put(path, stream)` never holds the whole stream. A body of known length up to `multipartThreshold` (default: one part, 8 MiB) goes in one signed `PUT`, as before. A stream, or a larger body, goes as an S3 **multipart upload**:

1. `CreateMultipartUpload` returns an upload id;
2. the stream is cut into parts of `partSize` bytes (default 8 MiB; at least 5 MiB, the S3 minimum for every part but the last). Each `UploadPart` is signed with SigV4 over that part's own SHA-256, and at most `concurrency` parts (default 4) are in flight. The next part is read from the source only when a slot is free, so memory stays at about `partSize × (concurrency + 1)`, around 40 MiB with the defaults, whatever the file size;
3. `CompleteMultipartUpload` joins the parts.

If anything fails (a part, the network, the source stream, the final call), the disk sends `AbortMultipartUpload`, so no partial object and no in-progress upload stay behind, and throws `FCT_E125` (502) with the original error as `cause`. If the abort itself also fails, `meta.aborted` is `false`; add a bucket lifecycle rule ("abort incomplete multipart uploads after N days") as a safety net.

**Timeouts.** Every S3 request is bounded by `timeoutMs` (default 30 s): the connection must open, and the socket must not go silent, within that time. A stalled request fails with `FCT_E107`; a stalled part fails the multipart upload, cancels the other parts in flight at once, and aborts the upload (`FCT_E125`). The timeout measures silence, not total time, so a large part that keeps sending is never cut off. With a custom `fetch` there is no idle timer, so `timeoutMs` bounds each whole request instead; raise it for large parts.

**Proxies.** The disk sends requests with `node:http(s)`. On Node 26 neither it nor the global `fetch` reads `HTTP_PROXY` / `HTTPS_PROXY` by default: both use them only when Node runs with `NODE_USE_ENV_PROXY=1` (checked on Node 26.13). For any other proxy setup, pass a `fetch` that sends through your proxy (`s3({ …, fetch })`); note that `fetch` keeps extra copies of request bodies, so multipart uploads then use more memory.

```ts
import { s3 } from '@factoria-js/storage'

const exports = s3({
  endpoint: 'http://127.0.0.1:9000',
  bucket: 'exports',
  region: 'us-east-1',
  accessKeyId: process.env.S3_KEY ?? '',
  secretAccessKey: process.env.S3_SECRET ?? '',
  forcePathStyle: true,
  partSize: 16 * 1024 * 1024, // fewer, larger parts for very large files
  concurrency: 4,
})

export async function publish(report: ReadableStream<Uint8Array>, localCopy: string) {
  await exports.put('reports/2026-q1.xlsx', report, { contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })
  await exports.putFile('reports/2026-q1-backup.xlsx', localCopy)
}
```

At most 10 000 parts are allowed, so the largest object is `partSize × 10 000` (about 78 GiB with 8 MiB parts); a larger stream fails with `FCT_E125` and asks for a bigger `partSize`.


## Azure Blob and ADLS Gen2 DFS

`azure({ account?, endpoint?, container, sas, prefix?, timeoutMs?, retries?, blockSize?, mode? })` creates a private Azure disk. Provide exactly one of `account` or `endpoint`; SAS can include or omit its leading `?`. `mode` defaults to `'blob'` and preserves Blob behavior. Use `mode: 'dfs'` for an ADLS Gen2 hierarchical namespace; account-backed disks default to the DFS endpoint in that mode, while an explicit `endpoint` is used as given.

Blob mode supports Put Blob and streamed block uploads. DFS mode creates a path, appends bounded chunks at byte positions and flushes the final length; `putFile` streams the local file without buffering it whole. Both modes support `get`, `stream`, `exists`, `stat`, paged `list`, `copy`, `move`, `delete` and `deleteDirectory`. DFS listings use JSON paths and continuation headers; directory deletion is recursive. DFS `move` uses the filesystem rename API and sends no SAS in its source header. Azure may require source authorization for rename; when the account's SAS cannot authorize that source without being placed in the header, rename may fail. DFS `copy` streams the source back through this disk and writes it to the destination.

`url()` omits SAS credentials. This driver was tested only against an in-process fake server, not Azure. Visibility operations and `temporaryUrl()` are not supported: SAS creation requires the account key, and the configured SAS token determines the accessible resources and permissions.

`list(directory, { signal })` and `delete(path, { signal })` take an `AbortSignal`: an aborted call rejects with `FCT_E125` and is not retried, and a listing stops before its next page (`s3().list` honours the signal too). In blob mode, `putFile` sends a file no larger than `blockSize` in one Put Blob request and passes `signal` to the streamed blocks of a larger one. A failed request throws `FCT_E107` whose `meta.errorCode` holds Azure's `x-ms-error-code` (for example `AuthorizationFailure`) when the response has one; the URL in the error never carries the SAS.

```ts
import type { HttpContext } from '@factoria-js/core'
import { local, storeUpload } from '@factoria-js/storage'

const disk = local({ root: 'storage/private' }) // not under a public folder

export async function uploadAvatar(ctx: HttpContext) {
  const stored = await storeUpload(ctx, 'avatar', {
    disk,
    maxBytes: 2 * 1024 * 1024,
    allowedTypes: ['image/png', 'image/jpeg', 'image/webp'],
  })
  return { path: stored.path, size: stored.size, type: stored.mimeType }
}
```

`storeUpload` reads `multipart/form-data` and then:

1. refuses an empty file or one over `maxBytes`;
2. decides the type from the file's **first bytes** (PNG, JPEG, GIF, WebP, PDF), never from the client's `Content-Type` or file name, so a `.php` renamed to `.png` is refused;
3. refuses names with an executable part (`shell.php.png`, `x.html`, `.htaccess`, `logo.svg`) and extensions that do not fit the real type;
4. stores it as `uploads/<random UUID>.<extension from the real type>`: the client's name is never part of the path (it is returned as `originalName`, for display only);
5. refuses a disk whose `visibility` is `public` (a `local` root with a `public` path segment, by default) unless you pass `allowPublicDisk: true`.

Every refusal is `FCT_E104`: 422 for a file that is refused, and 415 when the request is not `multipart/form-data`. An extension that does not match the sniffed type is refused unless `checkExtension: false` is passed (the type sniffing and `allowedTypes` still apply). Serve stored files through a route that checks permissions (`disk.stream(path)`), not through a public folder.

`storeUpload` reads the request with `request.formData()`, so the file is held in memory: use it for small files (avatars, documents of a few MB).

### Streaming uploads: `storeUploads`

For large files, `storeUploads(ctx, options)` applies the same rules while the bytes stream in, using `parseMultipart` from `@factoria-js/http`. It writes each file straight to the disk (a temporary file on the local disk, a multipart upload on S3), so a 500 MB upload uses a few hundred KB of memory on the local disk.

```ts
import type { HttpContext } from '@factoria-js/core'
import { createRouter } from '@factoria-js/http'
import { local, storeUploads } from '@factoria-js/storage'

const disk = local({ root: 'storage/private' })
const router = createRouter()

// Raise the route's bodyLimit: it caps the whole multipart body.
router.post('/imports', { bodyLimit: 600 * 1024 * 1024 }, async (ctx: HttpContext) => {
  const { files, fields } = await storeUploads(ctx, {
    disk,
    maxBytes: 500 * 1024 * 1024,
    allowedTypes: ['application/pdf'],
    fields: ['document'], // files in other form fields are refused
    maxFiles: 3,
  })
  return { stored: files.map((file) => file.path), title: fields.title }
})
```

- **Type** is decided from each file's first bytes, which are held until the type is known; nothing is written before that. `sniffType(bytes, options?)` recognises PNG, JPEG, GIF, WebP, PDF, ZIP (and Office Open XML extensions), OLE (legacy Office), ISO BMFF video (`video/mp4`, `video/quicktime`, `video/3gpp`, `video/3gpp2`; HEIF/AVIF/M4A/M4B brands return `undefined`), EBML (`video/webm`, `video/x-matroska`), and AVI (`video/x-msvideo`). Plain text (`text/plain`) is only sniffed when `{ text: true }` is passed (or `'text/plain'` is in `allowedTypes`) for NUL-free valid UTF-8.
- **Size** (`maxBytes`) is counted as bytes arrive, so an oversized file is cut off as soon as it crosses the limit, not after it is fully received.
- **Clean-up:** if any file is refused, or the body is malformed or cut off, every file this call already stored, plus the one being written, is deleted before the error is thrown. One request either stores all its files or none.
- `fields` holds the non-file form fields (prototype-less; a repeated name keeps every value). `maxFiles` (default 1), `maxFieldSize` (64 KiB) and `maxFields` (100) bound the rest of the form; going over is `FCT_E124` (400), a file over `maxBytes` is `FCT_E043` (413), a refused file is `FCT_E104` (422), a non-multipart request is `FCT_E104` (415), and the route's `bodyLimit` is also `FCT_E043` (413).

Four optional settings control how each file is stored. None of them changes the defaults.

- `key(file)` returns the stored path relative to `directory`. `file` holds `field`, `originalName`, `extension` and `mimeType`. The default is `<uuid>.<extension>`. The result goes through `normalizePath`: an empty, absolute or `..` path, or one that leaves `directory`, is refused with `FCT_E104` before anything is written. `originalName` is the client's label, not a safe path: sanitise it with `slugFilename(name, fallback?)` (NFKD ASCII-safe segment, max 120 chars, keeps extension, never `.` or `..`) before using it in a key.
- `visibility: 'public' | 'private'` is passed to each `put`. The `allowPublicDisk` check is unchanged.
- `signal` is an `AbortSignal` passed to each `put`. When it aborts, the files already stored are deleted, as with any other error.
- `checksum: 'sha256'` hashes each file's bytes while they stream, with no second read, and sets `checksum` (lowercase hex) on each stored file. The hash covers exactly the bytes written to the disk. Without the option there is no `checksum` field.

Two more options on `storeUploads`, `spoolUploads` and `storeUpload` change how a refused request is answered or how a name is kept. Both default to today's behaviour.

- `limitStatus: 400 | 422` (default `400`) sets the status of a multipart body refused because a count or size limit was exceeded (too many files, fields or parts, or a field over `maxFieldSize`). The code stays `FCT_E124`, and the message and meta are unchanged. A malformed body stays `400`, and a file over `maxBytes` stays `FCT_E043` (413).
- `maxLabelLength` (default `120`, an integer from 1 to 255) sets how many characters of the client's file name are kept as `originalName` (or `name` when spooled). The label is for display only and is never used as a path.

### Spooling uploads to temporary files: `spoolUploads` and `checksumFile`

When you want to inspect, scan or transcode uploaded files before storing them on a disk, `spoolUploads(ctx, options)` uses the same streaming multipart parser and size/type checks as `storeUploads`, writes each accepted file to a mode `0o600` temporary file with its SHA-256 `checksum`, and returns an `AsyncDisposable` result (`await using`) that removes all temporary files on exit. `checksumFile(path, algorithm = 'sha256')` hashes any local file-system path while streaming and returns lowercase hex.

```ts
import type { HttpContext } from '@factoria-js/core'
import { checksumFile, slugFilename, spoolUploads } from '@factoria-js/storage'

export async function inspectUpload(ctx: HttpContext) {
  await using spooled = await spoolUploads(ctx, {
    maxBytes: 10 * 1024 * 1024,
    allowedTypes: ['image/png', 'video/mp4', 'text/plain'],
  })
  const first = spooled.files[0]!
  const sha512 = await checksumFile(first.path, 'sha512')
  return { name: slugFilename(first.name), type: first.type, checksum: first.checksum, sha512 }
}
```

### Resumable uploads: `tusUploads`

`tusUploads({ disk, maxSize, ... })` implements the [tus 1.0.0](https://tus.io/protocols/resumable-upload) resumable-upload protocol: the core protocol plus the creation, creation-with-upload, expiration, termination and checksum extensions. Bytes are staged in a local file under `tempDir` (default the OS temp directory) and written to the disk only when the upload is complete, so a half-received file never reaches the disk. `register(router, prefix)` mounts the routes, and `pruneExpired()` removes unfinished uploads past their expiry.

```ts
import { createRouter } from '@factoria-js/http'
import { local, tusUploads } from '@factoria-js/storage'

const disk = local({ root: 'storage/private' })
const tus = tusUploads({
  disk,
  maxSize: 2 * 1024 * 1024 * 1024,
  accept: ['video/mp4', 'application/pdf'],
  onComplete: async (upload) => {
    // upload.path is the disk key the file was written to.
  },
})

const router = createRouter()
tus.register(router, '/files')
```

- **Ids and paths.** Each upload gets a random 128-bit id (base64url). The id is validated before any file is touched, and the client never supplies a path. A malformed id is refused by the router; an unknown one is `404`.
- **Chunks.** A `PATCH` must send `Content-Type: application/offset+octet-stream` and the current `Upload-Offset`. A wrong offset is `409`. The request body may be as large as `maxSize`, and a body over the declared length or `maxSize` is `413`. If a `PATCH` is interrupted, the bytes already received are kept and `HEAD` reports them, so the client resumes from that offset.
- **Checksums.** `Upload-Checksum` accepts `sha1`, `sha256` or `md5`. A mismatch is `460` and the chunk is discarded.
- **Concurrency.** Only one `PATCH` per upload runs at a time, enforced in-process and with a lock file. A second concurrent `PATCH` is `409`.
- **Expiry and deletion.** An upload expires `expireMs` after its last change (default 24 hours) and then answers `410`. `DELETE` terminates an upload.
- **Completion.** When the last byte arrives, the type is sniffed from the first bytes and checked against `accept` (`415` on mismatch), the file is written with `disk.putFile`, `onComplete` runs, and the staging files are removed.
- **Errors** are `FCT_E150` with the tus status and `meta.reason`: `412` for a missing or wrong `Tus-Resumable`, `413` for size, `415` for a wrong content type or type, `460` for checksum, `410` for expiry, `404` for an unknown id.

These work on any `Disk` whose operations they need. A disk without an operation throws `FCT_E140` that names it.

### Changing visibility in bulk: `setVisibilityMany`

`setVisibilityMany(disk, paths, { visibility, concurrency = 8, dryRun = true, signal })` reads each path's visibility and changes the ones that differ, with at most `concurrency` in flight. It returns `{ checked, changed, wouldChange, failed }`. A path that cannot be read or changed goes into `failed` with its error, and the others carry on.

`dryRun` defaults to `true`, so a call that forgets it only reports what would change. A dry run never calls `setVisibility`. On a dry run `wouldChange` counts the paths that differ, and on a real run it counts the paths changed.

```ts
import { local, setVisibilityMany } from '@factoria-js/storage'

const disk = local({ root: 'storage/private' })

export async function publish(paths: string[]) {
  const preview = await setVisibilityMany(disk, paths, { visibility: 'public' })
  const applied = await setVisibilityMany(disk, paths, { visibility: 'public', dryRun: false })
  return { wouldChange: preview.wouldChange, changed: applied.changed, failed: applied.failed.map((failure) => failure.path) }
}
```

### Quarantining files: `quarantine` and `restoreQuarantine`

`quarantine(disk, paths, { folder = 'quarantine', runId, data, apply = false, signal })` moves files out of the way without losing them:

1. each existing file is copied to `<folder>/<runId>/<path>`;
2. the copy is verified against the original by size and SHA-256 (the disk needs `stat` and `stream`);
3. `<folder>/<runId>/manifest.json` is written: `{ version: 1, runId, createdAt, entries: [{ path, quarantined, size, checksum, visibility?, data? }] }`, recording `visibility` when the disk supports `getVisibility` and `data` from `options.data(path)`;
4. only after the manifest is written are the originals deleted.

A file whose copy does not verify keeps its original and appears in `failed`. A missing path is listed in `skipped`. `runId` defaults to the UTC time `yyyyMMddTHHmmssZ` followed by `-` and six random hex digits, and it must be a single path segment. With `apply: false` (the default) nothing is written and the result is the plan: `moved` lists what would move.

The result is `{ runId, manifestPath, moved, skipped, failed }`.

`restoreQuarantine(disk, manifestPath, { apply = false, visibility? })` puts the files back. It reads the manifest and validates all of it before it touches a file: version 1, the entries under the manifest's own run folder, and every path normalised. Anything else is refused with `FCT_E104`, so a `../` entry is never followed. A path whose original exists again is left alone and reported in `skipped` with `reason: 'exists'`. A restored file is checked against the manifest before its quarantined copy is deleted, and its recorded `visibility` (or `options.visibility` when given) is restored; manifests without `visibility` continue to work. With `apply: false` nothing is written.

```ts
import { local, quarantine, restoreQuarantine } from '@factoria-js/storage'

const disk = local({ root: 'storage/private' })

export async function quarantineBadFiles(paths: string[]) {
  const report = await quarantine(disk, paths, { apply: true, data: () => ({ reason: 'failed scan' }) })
  return report.manifestPath
}

export async function undoQuarantine(manifestPath: string) {
  return restoreQuarantine(disk, manifestPath, { apply: true })
}
```

## File registry (`@factoria-js/storage/registry`)

A registry keeps one row per stored file (disk, path, owner, kind, mime, size, checksum, meta), so an app can list and look up its uploads. It lives on its own subpath, so the main entry never loads `@factoria-js/database`. `@factoria-js/database` is an optional peer and is needed only here.

```ts
import { defineFileRegistry, fileRegistryChecksumIndexMigration, fileRegistryMigration } from '@factoria-js/storage/registry'
import type { Database } from '@factoria-js/database'
import type { StoredUpload } from '@factoria-js/storage'

declare const db: Database
declare const stored: StoredUpload
declare const user: { readonly id: string }

export default fileRegistryMigration() // creates `files` with a unique (disk, path) index
export const addChecksumIndex = fileRegistryChecksumIndexMigration() // non-unique index on (checksum)

const files = defineFileRegistry({ database: () => db })
const record = await files.record({ disk: 'uploads', path: stored.path, size: stored.size, mimeType: stored.mimeType, owner: user.id })
const mine = await files.findOwned(record.id, user.id) // undefined for another owner: answer 404, not 403
const page = await files.list(user.id, { limit: 20 }) // newest first; pass before: { createdAt, id } of the last row
const duplicates = await files.findDuplicates({ owner: user.id }) // groups sharing a checksum, oldest first
```

`record()` generates the `id` (or uses the caller's validated `id` ≤ 64 chars and optional `createdAt`) and returns the row. `find`, `findByPath` and `findOwned` return `undefined` when nothing matches. `findOwned` answers `undefined` for another owner, so the caller should answer 404 and not reveal that the id exists. `list` pages by `created_at` descending, with `id` breaking ties, and accepts `limit` from 1 to 500 (default 50). `findDuplicates({ owner?, kind?, since?, until?, limit? })` returns groups of records that share a non-null checksum (oldest first within each group); pair it with `fileRegistryChecksumIndexMigration()` to index `(checksum)`. `delete(id)` removes the row only: the file is removed from its disk separately, so call the disk's `delete` as well. A second row with the same `(disk, path)` fails with the database's unique-constraint error, which is not wrapped.

## The Filesystem: the Laravel `Storage` methods

`storage.disk()` returns a `Filesystem`: a disk with the method set of Laravel's `Storage` facade. Every `Disk` method still works on it, so existing code keeps compiling.

```ts
import { createStorageManager, local } from '@factoria-js/storage'

const manager = createStorageManager({ default: 'private', disks: { private: local({ root: 'storage/private' }) } })

export async function publishReport() {
  const files = manager.disk('private')
  await files.put('reports/q1.txt', 'hello')
  const text = await files.text('reports/q1.txt')
  const size = await files.size('reports/q1.txt')
  await files.copy('reports/q1.txt', 'archive/q1.txt')
  await files.move('archive/q1.txt', 'archive/2026/q1.txt')
  return { text, size, files: await files.allFiles('reports') }
}
```

On-demand disks, without the plugin, use `filesystem()`:

```ts
import { filesystem, local } from '@factoria-js/storage'

export async function readSettings() {
  const files = filesystem(local({ root: 'storage/private' }))
  return files.json<{ theme: string }>('settings.json')
}
```

### Metadata

- `missing(path)` is the inverse of `exists`.
- `text(path)` decodes UTF-8; `json<T>(path)` parses it. A parse error names the path and keeps the `SyntaxError` as `cause`.
- `size(path)` and `lastModified(path)` read `stat()`. A disk without `stat` throws `FCT_E140`.
- `mimeType(path)` uses the stored `contentType` when set (S3), otherwise sniffs the first 4 KiB (ZIP and OLE files take the Office type of their extension, so an `.xlsx` is a ZIP), otherwise uses the extension, otherwise `application/octet-stream`.
- `checksum(path, 'sha256' | 'md5')` hashes while the file streams (`sha256` by default).

### Copy and move

`copy(from, to)` and `move(from, to)` use the disk's native operation when it has one (both built-in disks do). Otherwise they stream the file through `put`, and `move` then deletes the source.

Pass `{ visibility: 'public' | 'private' }` to set who may read the copy: the local file mode (0o644 or 0o600), or `x-amz-acl` on S3, including the copy step of `move`. Without it, nothing changes.

```ts
import { filesystem, local } from '@factoria-js/storage'

const files = filesystem(local({ root: 'storage/private' }))
await files.copy('reports/q1.txt', 'public/q1.txt', { visibility: 'public' })
```

### Writing and appending

`prepend(path, data)` and `append(path, data)` accept a string or bytes. A missing file counts as empty. They are **not atomic**: they read the whole file and write it back, so use them for small files only.

`delete(paths)` accepts one path or an array.

### Directories

```ts
import { filesystem, local } from '@factoria-js/storage'

const files = filesystem(local({ root: 'storage/private' }))
await files.makeDirectory('exports/2026')
const names = await files.files('exports')          // direct children that are files
const all = await files.allFiles('exports')         // every file below, at any depth
const dirs = await files.directories('exports')
const exists = await files.directoryExists('exports/2026')
await files.deleteDirectory('exports/2026')         // deletes everything in it
```

On the local disk an existing empty directory counts as existing. On S3, directories are only prefixes: `directoryExists` is true when at least one entry is stored under the directory, and `makeDirectory` does nothing. A disk without `list` throws `FCT_E140` from the listing methods.

### Visibility

`getVisibility(path)` and `setVisibility(path, 'public' | 'private', { signal? })` work on the local disk (the other-read bit, ignoring `signal`) and on S3 (the object ACL, where `signal` aborts the `PutObjectAcl` request).

### Downloads

`download(path, name?)` returns a `Response` that streams the file as an attachment. `response(path, name?)` does the same as `inline`.

```ts
import { filesystem, local } from '@factoria-js/storage'

const files = filesystem(local({ root: 'storage/private' }))

export async function download(): Promise<Response> {
  return files.download('exports/2026.xlsx', 'Laporan 2026.xlsx')
}
```

The response has `content-type` (from `mimeType`), `content-length` (when the disk has `stat`), `content-disposition` and `x-content-type-options: nosniff`. The file name is quoted as ASCII, with the UTF-8 form in `filename*`, and a name with a carriage return, line feed or NUL is refused with `FCT_E104`.

`download` and `response` take a third argument, `{ contentType?, cacheControl?, headers?, sandbox? }`:

- `contentType` replaces the sniffed type.
- `cacheControl` sets `cache-control`.
- `headers` adds caller headers. They are applied first, so `content-disposition`, `x-content-type-options`, `content-length` and (when `sandbox` is set) `content-security-policy` cannot be dropped or overridden.
- `sandbox` (default `false`) adds `content-security-policy: sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'` alongside `x-content-type-options: nosniff` so untrusted inline files cannot run scripts or fetch external resources.

A carriage return, line feed or NUL in any of these values is refused with `FCT_E104`.

```ts
import { filesystem, local } from '@factoria-js/storage'

const files = filesystem(local({ root: 'storage/private' }))

export async function download(): Promise<Response> {
  return files.download('exports/2026.xlsx', 'Laporan 2026.xlsx', { cacheControl: 'private, max-age=60' })
}
```

`contentDisposition(kind, name)` and `mimeTypeOf(path)` are exported for code that builds these headers itself.

### S3 Cache-Control

`put(path, contents, { cacheControl })` stores `Cache-Control` on an S3 object, on the single `PUT` and on `CreateMultipartUpload`. The local disk ignores it. A carriage return, line feed or NUL is refused with `FCT_E104`.

### Temporary upload URLs (S3 only)

`temporaryUploadUrl(path, expiresInSeconds, { contentType? })` returns a presigned `PUT` URL and the headers the upload must send. The local disk throws `FCT_E140`.

<!-- no-test -->
```ts
const { url, headers } = await files.temporaryUploadUrl('uploads/photo.png', 300, { contentType: 'image/png' })
// The client sends: PUT <url> with the headers above and the file as the body.
```

### Scoped and read-only disks

`scoped(disk, prefix)` limits a disk to one directory: every path is stored under `prefix/`, and a `..` cannot leave it. `readOnly(disk)` refuses every write with `FCT_E139` (`meta.operation` names the call) and lets reads through. Both return a `Disk`, so they can go in `defineStorageConfig`:

```ts
import { defineStorageConfig, local, readOnly, scoped, storage } from '@factoria-js/storage'

const base = local({ root: 'storage/private' })

export const plugin = storage(defineStorageConfig({
  default: 'private',
  disks: {
    private: base,
    tenant: scoped(base, 'tenants/acme'),
    archive: readOnly(base),
  },
}))
```

`files.scoped(prefix)` and `files.readOnly()` do the same on a `Filesystem`.

`restrictVisibility(disk, { publicPrefixes })` lets writes stay private anywhere but refuses to make a file public (`FCT_E104`, `meta.reason: 'visibility'`) unless its path is one of `publicPrefixes` or inside one. It covers `visibility: 'public'` on `put`, `putFile`, `copy` and `move`, and `setVisibility(path, 'public')`. `uploads` does not match `uploads-private/x`, and an empty list makes nothing public. It guards explicit requests only: a disk whose default visibility is public is not changed by it.

```ts
import { local, restrictVisibility } from '@factoria-js/storage'

const files = restrictVisibility(local({ root: 'storage/files' }), { publicPrefixes: ['uploads'] })
const bytes = new TextEncoder().encode('hello')
await files.put('uploads/avatar.png', bytes, { visibility: 'public' }) // allowed
await files.put('reports/q1.pdf', bytes, { visibility: 'public' }) // FCT_E104
```

### Testing with `fake()`

`storage.fake(name?)` replaces a disk with an empty local disk in a temporary directory. `assertExists` and `assertMissing` throw an `AssertionError` naming the path and the disk. `cleanup()` removes the directory and puts the original disk back. Call `cleanup()` when the test ends.

```ts
import { test } from 'node:test'
import { createStorageManager, local } from '@factoria-js/storage'

test('the report is stored', async () => {
  const manager = createStorageManager({ default: 'private', disks: { private: local({ root: 'storage/private' }) } })
  const fake = await manager.fake()
  try {
    await manager.disk().put('reports/q1.txt', 'hello')
    await fake.assertExists('reports/q1.txt')
    await fake.assertMissing('reports/q2.txt')
  } finally {
    await fake.cleanup()
  }
})
```

### Laravel `Storage::` mapping

| Laravel | Factoria |
|---|---|
| `Storage::disk('x')` | `storage.disk('x')` (or `filesystem(disk)`) |
| `Storage::put`, `putFile` | `put`, `putFile` |
| `Storage::get` | `get` (bytes), `text`, `json` |
| `Storage::readStream` | `stream` |
| `Storage::exists` | `exists`; `missing` |
| `Storage::delete` | `delete` (one path or an array) |
| `Storage::copy`, `move` | `copy`, `move` |
| `Storage::size`, `lastModified` | `size`, `lastModified` |
| `Storage::mimeType`, `checksum` | `mimeType`, `checksum` |
| `Storage::prepend`, `append` | `prepend`, `append` (not atomic) |
| `Storage::files`, `allFiles` | `files`, `allFiles` |
| `Storage::directories`, `allDirectories` | `directories`, `allDirectories` |
| `Storage::directoryExists` | `directoryExists` |
| `Storage::makeDirectory`, `deleteDirectory` | `makeDirectory`, `deleteDirectory` |
| `Storage::getVisibility`, `setVisibility` | `getVisibility`, `setVisibility` |
| `Storage::url` | `url` |
| `Storage::temporaryUrl` | `temporaryUrl` (local and S3); `temporaryUploadUrl` (S3 only) |
| `Storage::download`, `response` | `download`, `response` |
| `Storage::path` | `path` (local disk only) |
| `Storage::scoped`, `build` read-only | `scoped`, `readOnly` |
| `Storage::fake`, `assertExists`, `assertMissing` | `fake`, `assertExists`, `assertMissing`, `cleanup` |

### Not included

- `storage:link`. Serve stored files through a route that checks permissions (see [Safe uploads](#safe-uploads)); do not expose a public folder.
- SFTP and FTP drivers.
- Image processing (resizing, conversion).

## S3 request signing

`signRequest()` and `presignUrl()` are exported, and tested against the examples in the AWS Signature Version 4 documentation, so you can sign requests for other S3 calls yourself.

<!-- no-test -->
```ts
signRequest({ method, url, headers?, payloadHash, date, credentials: { accessKeyId, secretAccessKey, region, service: 's3' } })
presignUrl({ method: 'GET', url, expiresInSeconds, date, credentials })
```

## Public entry point

`packages/storage/src/index.ts`

```ts
/**
 * Public API of `@factoria-js/storage`: local and S3 disks (SigV4 with `node:crypto`),
 * path safety and safe multipart uploads.
 */
export type * from './contracts.ts'
export { checksumFile, local } from './local.ts'
export { contentDisposition, filesystem, mimeTypeOf, readOnly, restrictVisibility, scoped } from './filesystem.ts'
export { createStorageManager, defineStorageConfig } from './manager.ts'
export { normalizePath, slugFilename } from './paths.ts'
export { storage } from './plugin.ts'
export { s3 } from './s3.ts'
export { azure } from './azure.ts'
export { presignUrl, signRequest } from './sigv4.ts'
export { sniffType, spoolUploads, storeUpload, storeUploads } from './upload.ts'
export { tusUploads } from './tus.ts'
export { quarantine, restoreQuarantine, setVisibilityMany } from './maintenance.ts'
export type { QuarantineEntry, QuarantineManifest, QuarantineOptions, QuarantineReport, RestoreOptions, RestoreReport, SetVisibilityManyOptions, VisibilityReport } from './maintenance.ts'
```
