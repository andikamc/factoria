# @factoria-js/spreadsheet

- **Version**: `1.1.0`
- **Directory**: `packages/spreadsheet`
- **Description**: Factoria spreadsheet: streaming XLSX writer and reader with flat memory and no runtime dependency

## README

# @factoria-js/spreadsheet

Streaming XLSX writer and reader for Factoria. Memory stays flat whatever the row count, writes wait for the output (backpressure), and there are no runtime dependencies: the ZIP container uses `node:zlib`, the XML is read by a small tokenizer that refuses `DOCTYPE`.

## Write a workbook

```ts
import { createWorkbook } from '@factoria-js/spreadsheet'

export async function exportStock(rows: AsyncIterable<{ id: number; store: string; amount: number; at: Date }>) {
  const book = createWorkbook('storage/stock.xlsx', { timezone: 'Asia/Jakarta', properties: { title: 'Stok' } })
  const sheet = book.addWorksheet('Stok', {
    freeze: { rows: 1 },
    autoFilter: true,
    columns: [
      { key: 'id', header: 'ID', width: 8 },
      { key: 'store', header: 'Toko', width: 'auto' },
      { key: 'amount', header: 'Jumlah', style: { numFmt: '#,##0.00' } },
      { key: 'at', header: 'Waktu' },
    ],
  })
  for await (const row of rows) await sheet.addRow(row)
  return book.close() // { sheets: [{ name, rows }], rows, bytes }
}
```

- **Targets.** A file path, any `Writable`, or `{ disk, key }`: the workbook is written to a temporary file and uploaded with `disk.putFile()` on close.
- **Values.** `string`, `number`, `boolean`, `bigint` (as text above 2^53), `null`, `Date`, `Temporal.Instant`, `ZonedDateTime`, `PlainDate`, `PlainDateTime`, `{ formula, result? }`, `{ text, hyperlink }` (a `HYPERLINK()` formula: no per-link state; when the URL or text exceeds Excel's 255-character formula string limit, it is written as a plain string cell instead), `{ error: '#N/A' }`, and binary data (`Uint8Array`, any `ArrayBufferView`), which is written as an empty cell with its style, never as JSON. A cell with its own style is `{ value, style }`.
- **Time zones.** `Date` and `Instant` are shown as the wall-clock time in `timezone` (default `UTC`, never the server's zone). A `ZonedDateTime` keeps its own clock; `PlainDate`/`PlainDateTime` are never shifted. Date columns get a `yyyy-mm-dd` or `yyyy-mm-dd hh:mm:ss` format unless the column sets one. An unknown zone is refused when the workbook is created.
- **Styles.** `numFmt`, `font`, `fill`, `border`, `alignment`, `protection` on a column, a row (`addRow(values, { style, height, hidden })`) or a cell, plus workbook-level `linkStyle` (default none) applied to link cells. Identical styles share one entry, so a million rows with three styles write three. Colours accept `#RRGGBB`, `RRGGBB` or `AARRGGBB` (case-insensitive) and refuse any other value with `FCT_E136`. The header row uses the sheet's `headerStyle` (default bold), and a column's `headerStyle` goes over it, for a fill colour per column. A column's `cellStyle(value, row)` styles each data cell by its value, empty cells included: it goes over the column and row styles and under the cell's own style.
- **Header block.** `headerRows` (rows above the column header, at most 100), `headerMerges` (merged ranges inside the block) and `headerHeight` (points, above 0 and at most 409) are written at the top of every part, including each `Name (2)`. Header rows never count as data rows: `rows`, `WriteResult.rows` and progress leave them out. `autoFilter: true` starts at the column header row, and `print.repeatHeader` repeats the whole block (`$1:$N`). Without these options the output is unchanged.
- **Sheets.** `freeze`, `autoFilter`, `mergeCells(range)` (at most 10 000; refused with `FCT_E136` when it is outside the sheet, starts after it ends, or overlaps another merge, including header merges; `A1:A1` is allowed), `tabColor`, `state: 'hidden' | 'veryHidden'`, `showGridLines`, column `width` (a number, or `'auto'`: estimated from the header and the first 100 rows, which are held back until then), `hidden`, `outlineLevel`, `as` (`'number'`, `'date'`, `'datetime'`, `'auto'` or `'text'`: a string value that parses as that type is written as the typed value, with `'auto'` trying `'number'`, then `'date'`, then `'datetime'`, so `'007'` and `'2026-02-31'` stay text, and a number with more than 15 significant digits stays text; `'text'` keeps the column's strings as written). The sheet-level `as` (on `addWorksheet`) is the default for every column that does not set its own; a column's `as` always wins, and header cells are never typed. `autoWidth: { sample, min, max, padding }` tunes `'auto'` widths (defaults 100 rows, 8 to 80 characters, padding 2); `max` may not exceed 255.
- **Safe output.** Characters XML 1.0 forbids (database control bytes, lone surrogates) are removed, text past Excel's 32 767 characters is cut, sheet names are cleaned to 31 characters and made unique case-insensitively (`sheetNameReplacement` picks what replaces a forbidden character; default `-`). These are the causes of Excel's "unreadable content" dialog.
- **Limits.** Past 1 048 576 rows a sheet continues on `Name (2)` with the header repeated (`maxRows: 'split'`, the default) or throws `FCT_E136` (`'error'`). More than 16 384 columns, a row after its sheet ended, and a malformed merge range are `FCT_E136` too: nothing is dropped silently.
- **Cancel and progress.** `signal` stops the write at the next row with `FCT_E133`, and the partial file is removed. `onProgress({ sheet, rows, bytes })` runs every `progressEvery` rows. Any failure removes the partial output.
- **Compression.** `compressionLevel` 0–9 (default 6). ZIP64 is written when an entry or offset passes 4 GiB.

Strings are written inline (`t="inlineStr"`), never through a shared-string table: that table grows with every distinct string, which is the memory growth this package exists to avoid. Uncompressed sheets are larger; the compressed file is close.

## Pictures

```ts
import { createHttpClient } from '@factoria-js/http-client'
import { createPictureLoader, createWorkbook } from '@factoria-js/spreadsheet'

/** The app's resizer (sharp, for example). The package never decodes pixels. */
declare function toThumbnail(bytes: Uint8Array, signal: AbortSignal): Promise<Uint8Array>

export async function exportVisits(rows: AsyncIterable<{ store: string; photoUrl: string }>) {
  const client = createHttpClient()
  await using load = createPictureLoader({ fetch: (url, signal) => client.userUrl(url, { signal }), transform: toThumbnail, concurrency: 8 })
  const book = createWorkbook('storage/visits.xlsx', { pictures: { maxCount: 10_000 } })
  const sheet = book.addWorksheet('Kunjungan', { columns: [{ key: 'store', header: 'Toko' }, { key: 'photo', header: 'Foto', width: 11 }] })
  for await (const row of rows) await sheet.addRow({ store: row.store, photo: { picture: load(row.photoUrl), link: row.photoUrl, text: 'Lihat foto' } })
  const { pictures } = await book.close()
  return pictures // { requested, placed, failed, skipped, distinct, bytes, stoppedBy? }
}
```

The types are exported for your own code: `PictureValue` (the cell), `PictureSource` (`{ path }` or `{ bytes }`), `PictureBox`, `PictureOptions` (the workbook's `pictures` option), `PictureResult` (what `close()` returns under `pictures`), and `PictureLoader` with `PictureLoaderOptions`.

- **Privacy.** Picture bytes are embedded as given. EXIF data such as a GPS position stays in the file unless `transform` removes it, and `transform` should also apply the EXIF orientation.
- **Fetch with `client.userUrl()`.** Photo URLs come from data, so they must not reach private or loopback addresses. `userUrl()` from `@factoria-js/http-client` refuses those. The package makes no network call of its own: `fetch` is yours.
- **The cell.** `{ picture, box?, alt?, link?, text? }`. `picture` is `{ path }`, `{ bytes }`, or a promise of either (`undefined` means no picture). The cell is written at once as `text` linked to `link`, so `addRow()` never waits for a download. Pictures are placed at `close()`. A picture whose cell has a `link` opens that link when clicked; a link that is not a URL, or is longer than 2 079 characters, stays on the cell only.
- **A picture that cannot be placed keeps its link.** A failed download, a file that is not a JPEG, PNG or GIF, and a limit that stopped the pictures never fail the export. `close()` returns the counts.
- **Size.** `box` is the largest size in pixels (default 60 × 60). A picture is scaled down to fit, never up. The row gets a height that fits its tallest box unless you set `height`. Column width is yours to set.
- **The same picture is stored once.** Pictures with the same `key` (the loader uses the URL) or the same bytes share one media part.
- **Limits.** `pictures: { maxCount, maxBytes, spoolDir, onLimit }`. Defaults: 10 000 pictures, 300 MiB, the OS temp directory, `'stop'` (later pictures keep their link and `stoppedBy` names the limit). `onLimit: 'error'` throws `FCT_E136` with `meta.limit`. `{ bytes }` pictures wait in a spool under `spoolDir`; when it has less free space than `maxBytes`, pictures stop with `stoppedBy: 'spoolSpace'`. The spool is removed on close, on failure and on cancel.
- **The loader.** `createPictureLoader({ fetch, transform?, concurrency, transformConcurrency?, maxSourceBytes?, timeoutMs?, timeBudgetMs?, failRatio?, failSample?, retries?, retryDelayMs?, spoolDir?, signal? })`. A URL is fetched once. A network error, a 429 or a 5xx is tried once more after 500 ms (`retries`, `retryDelayMs`); any other 4xx is not. Defaults: 40 MiB per photo, 20 s per photo, 30 minutes for all photos, and a stop when more than 30 % of at least 50 photos failed. When a budget stops it, every later `load()` resolves to `undefined` and the photos already loaded are still placed. It keeps its own spool: close it after the workbook (`await using` does that).
- **`imageFormula(url, alt?)`.** A cell with Excel's `IMAGE()` function, for apps that accept its limits. Nothing is embedded, so the file stays small, but the picture shows only in Excel 365, Excel 2024, Excel for the web and mobile, needs the network, and takes an `https` URL of at most 255 characters that is not redirected and needs no sign-in. Other versions show an error. A longer URL is refused with `FCT_E136`.
- **`imageExtensionFromUrl(value)`.** Returns `'jpg' | 'png' | 'gif' | 'webp' | undefined` from an image URL path or `data:image/...` URI, ignoring query strings and fragments.
- **`imageFileExtension(value)`.** For naming and detecting image links. Returns `'jpg' | 'png' | 'gif' | 'webp' | 'bmp' | 'tiff' | 'svg' | 'heic' | 'heif' | 'avif' | undefined` from an image URL path or `data:image/...` URI, ignoring query strings and fragments. Not every returned type can be embedded as a picture: use `imageExtensionFromUrl` for that.
- **Not included.** Resizing, charts, shapes, SVG, cropping, rotation, and reading pictures back.
- **Not yet checked in Excel.** Files are checked with this package's reader and Python's `zipfile`. A check in Excel is still open, which is why the default `maxCount` stays at 10 000.

## Read a workbook

```ts
import { readWorkbook } from '@factoria-js/spreadsheet'

export async function importStores(path: string) {
  const stores: Record<string, unknown>[] = []
  for await (const row of readWorkbook(path, { sheets: ['Toko'], headers: 'slug' })) stores.push(row.values as Record<string, unknown>)
  return stores
}
```

- Entries are found through the ZIP central directory, so their order does not matter and nothing is copied to a temporary file.
- `headers: 'raw'` keys rows by the first non-empty row; `'slug'` makes keys `lower_snake_case`, unique, with `col_N` for a blank header. Cells past the header are kept as `col_N`, or dropped with `extraCells: 'drop'` so every row has exactly the header's keys. `onHeader({ sheet, keys, labels })` reports the header once, also for a sheet with no data rows; `labels` are the original header texts, one per key.
- `values: 'value'` (default) gives numbers, `Date`s and booleans; `values: 'php'` gives the strings PHP's spreadsheet importers produce (numbers as PHP `(string)` at precision 14, dates as `Y-m-d` or `Y-m-d H:i:s`, booleans as `'1'`/`'0'`), for apps replacing a PHP importer. The number format was compared with PHP 8.4 on 92 031 doubles, including halfway cases (PHP rounds to even) and subnormals, with no difference **(tested)**.
- Dates are recognised from Excel's built-in formats and from custom formats containing `d m y h s` outside quotes and brackets; the 1904 date system is honoured.
- `openWorkbook(path)` lists the sheets with their state and reads any of them by name (case-insensitive) or index. `readWorkbook(path, { sheetAny: ['Toko', 0] })` reads the first candidate that exists; if none does, it is `FCT_E135` naming all of them. It cannot be combined with `sheets`.
- A workbook with pictures is read like any other: media and drawing parts are never opened. Each distinct picture is one more ZIP entry, and the entry limit is 10 000, so a trusted workbook with more distinct pictures needs `limits: { maxEntries }`.
- Date-styled cells whose serial falls outside JavaScript's `Date` range (`|ms| > 8.64e15`) return the raw number (`phpNumber` in `values: 'php'` mode) instead of failing.

### Preview a workbook

`previewWorkbook(path, { maxSheets?, maxRows?, maxCellChars?, booleanCase?, limits? })` returns `{ sheets: [{ name, rows, truncated }], sheetCount }` with each sheet's name and first rows formatted as bounded strings (defaults: 10 sheets, 20 rows per sheet, 200 characters per cell). `sheetCount` is the number of sheets in the whole workbook, including those not previewed. `maxCellChars` counts Unicode code points, so a cut never splits an emoji. `booleanCase` is `'lower'` (`true`/`false`, the default) or `'upper'` (`TRUE`/`FALSE`). It uses the streaming reader and never opens media or drawing parts.

```ts
import { previewWorkbook } from '@factoria-js/spreadsheet'

export async function previewUpload(path: string) {
  return previewWorkbook(path, { maxSheets: 3, maxRows: 10, maxCellChars: 120 })
}
```

### Read errors

Every read error is a `FactoriaError` with a stable `code`, a `meta.reason` that does not change, and the values its message uses in `meta`. The English message is the default. Pass `messages` to translate it:

```ts
import { readWorkbook } from '@factoria-js/spreadsheet'

const messages = {
  'not-xlsx': 'Berkas ini bukan workbook Excel.',
  'no-such-sheet': 'Sheet tidak ditemukan.',
  limit: 'Berkas melewati batas pembacaan.',
}

export async function importStores(path: string) {
  const stores: Record<string, unknown>[] = []
  for await (const row of readWorkbook(path, {
    sheets: ['Toko'],
    messages: (error) => messages[error.reason as keyof typeof messages],
  })) stores.push(row.values as Record<string, unknown>)
  return stores
}
```

`messages` receives `{ code, reason, meta }` and returns the text, or `undefined` to keep the English default. The code, reason and meta are the same either way, so an app can branch on them too. `@factoria-js/spreadsheet` does not depend on `@factoria-js/i18n`.

| Reason | Code | When | `meta` |
|---|---|---|---|
| `not-xlsx` | FCT_E135 | The ZIP has no `xl/workbook.xml` | none |
| `not-readable` | FCT_E135 | The ZIP or an XML part cannot be parsed | none |
| `corrupt-part` | FCT_E135 | A compressed part is damaged | none |
| `no-sheets` | FCT_E135 | The workbook lists no sheets | none |
| `no-such-sheet` | FCT_E135 | `sheets` or `openWorkbook().rows()` names a sheet that does not exist | `sheet`, `sheets` (the sheet names) |
| `no-candidate-sheet` | FCT_E135 | None of the `sheetAny` candidates exists | `sheetAny`, `sheets` |
| `sheets-and-sheet-any` | FCT_E135 | `sheets` and `sheetAny` are both given | none |
| `no-data-part` | FCT_E135 | A listed sheet has no data part | `sheet`, `part` |
| `no-header-row` | FCT_E135 | A header mode is set and the sheet has no header row | `sheet` |
| `limit` | FCT_E134 | A read limit is passed | `limit` (for example `rows`, `maxEntries`, `maxRatio`, `sharedStringBytes`) |

### Read cell styles (for tests)

`readCellStyles(path, { sheet? })` returns the style of each non-empty cell of one sheet (the first sheet by default), read from `xl/styles.xml` and the sheet's `s` attributes:

```ts
import { readCellStyles } from '@factoria-js/spreadsheet'

export async function styleOf(path: string) {
  return readCellStyles(path, { sheet: 'Toko' })
  // [{ ref: 'A1', bold: true }, { ref: 'B2', numFmt: '#,##0.00', fill: 'FF00FF00' }]
}
```

Each entry has `ref` (the `A1` reference) and only the parts the file sets: `numFmt`, `bold`, `italic`, `fill` (a solid fill, ARGB) and `color` (font colour, ARGB). The format `General` (id 0) is left out. Built-in number formats map to their standard codes for ids 0, 1, 2, 3, 4, 9, 10, 14, 22 and 49; any other built-in id is `builtin:<id>`. It reads with the same ZIP limits as `readWorkbook`, is read-only, and is meant for tests that check what a written workbook looks like, not for importing data.

**Uploads are untrusted.** Every limit is checked while inflating, not after: uncompressed bytes per entry and in total, compression ratio (default 200×, which refuses a zip bomb before it is inflated), entry count, shared-string bytes and rows. Over a limit is `FCT_E134` with `meta.limit` naming it. A `DOCTYPE` is refused, so no entity can be declared or expanded, and an entry name that leaves the archive (`../`) is refused. A file that is not a workbook, a missing sheet or a missing header is `FCT_E135` (422, safe to show the uploader).

## With `@factoria-js/reports`

```ts
import { defineExport } from '@factoria-js/reports'
import { xlsxWriter } from '@factoria-js/spreadsheet/reports'
import { schema } from '@factoria-js/validator'

export const ordersExport = defineExport({
  name: 'orders.xlsx',
  params: schema.object({ status: schema.string() }),
  columns: ['id', { key: 'status', label: 'Status' }, { key: 'amount', label: 'Amount' }],
  format: xlsxWriter({ columns: { amount: { style: { numFmt: '#,##0.00' } } } }),
  query: ({ status }, ctx) => ctx.db.from('orders').where('status', status).orderBy('id'),
})
```

`xlsxWriter()` implements `ExportWriter.open()`, so a tracked export streams straight into the workbook with the run's cancellation signal; column labels become the header row, which is frozen. `xlsxRows(path, { headers })` is an `ImportSource` for a staged import. `@factoria-js/reports` is an optional peer dependency, loaded only from the `/reports` subpath.

A column of photo URLs becomes picture cells with `picture`:

```ts
import { createHttpClient } from '@factoria-js/http-client'
import { defineExport } from '@factoria-js/reports'
import { createPictureLoader } from '@factoria-js/spreadsheet'
import { xlsxWriter } from '@factoria-js/spreadsheet/reports'
import type { PictureResult } from '@factoria-js/spreadsheet/reports'
import { schema } from '@factoria-js/validator'

/** Where the app keeps the counts: a log line, a metric, its own table. */
declare function recordPictures(result: PictureResult): Promise<void>

const client = createHttpClient()

export const visitsExport = defineExport({
  name: 'visits.xlsx',
  params: schema.object({}),
  columns: ['store', { key: 'photo', label: 'Foto' }],
  format: xlsxWriter({
    columns: {
      photo: {
        width: 11,
        picture: {
          loader: (signal) => createPictureLoader({ fetch: (url, photoSignal) => client.userUrl(url, { signal: photoSignal }), concurrency: 8, signal }),
          text: 'Lihat foto',
        },
      },
    },
    onPictures: recordPictures,
  }),
  query: (_params, ctx) => ctx.db.from('visits').orderBy('id'),
})
```

`loader(signal)` is called once per export run, and the writer closes that loader after the run's workbook, also when the run fails: a loader's spool and time budget belong to one run. A value that is not a non-empty text is written as it is. `onPictures(result)` receives the counts after the workbook has closed; the export run's own row does not store them.

`xlsxWriter()` also writes multi-sheet tracked exports: `defineExport({ sheets: [{ name, columns, query }, …], format: xlsxWriter() })` writes each sheet with its own query and columns into one workbook, and `options.columns` and picture columns apply per sheet by column key.

## Performance

Measured on an Apple Silicon laptop under normal load, Node 26.13, 20 columns of mixed text, numbers, dates, booleans and URLs **(tested)**:

| Rows | Write | Read | Peak RSS | File |
|---|---|---|---|---|
| 230 000 | 5.2 s | 4.1 s | 175 MB | 24 MB |
| 1 000 000 | 22.8 s | 17.3 s | 177 MB | 104 MB |

Peak RSS is the same at 230 000 and 1 000 000 rows; JavaScript heap stays near 40 MB. The same 230 000 rows written by ExcelJS 4.4.0's streaming writer, back to back on the same machine: 10.4 s and 365 MB, growing with the row count. Files are verified with openpyxl (an independent reader) and read back by ExcelJS in the test suite.

## ZIP archives

The streaming ZIP writer and reader under the workbook are exported for any archive, a ZIP of photos for example. `ZipWriter` writes one entry at a time with backpressure (`openEntry(name, { compress })` returns `{ write, close }`) and ZIP64 when needed; `ZipArchive.open(path, limits)` lists entries through the central directory and reads or streams one, with the same limits as the workbook reader. `archive.raw(name)` with `zip.copyEntry(name, raw)` copies an entry as it is stored, without inflating or deflating it; the read limits are about inflating and do not apply to a raw copy. Each `ZipEntry` carries its `crc`.

`zipFromUrls(file, entries, { fetch, maxBytes?, timeoutMs?, concurrency?, retries?, compress?, transform?, onProgress?, signal? })` builds a ZIP from `{ name, url }` pairs. Downloads use the `fetch` you pass in, `concurrency` at a time (default 4), and each body goes into the archive as it arrives. `maxBytes` defaults to 40 MiB per file, `timeoutMs` to 20 s, and a network error, a 429 or a 5xx is retried once. `compress` defaults to `true` (pass `false` to store already-compressed media without deflating), `transform(bytes, entry, signal)` converts downloaded bytes before writing, and `onProgress({ done, failed, total })` runs after each finished or failed entry. It resolves to `{ written, failed }`, where each `failed` item has the `name`, `url` and `error` text. A failed entry is recorded and skipped, and the archive stays valid; aborting `signal` (which rejects with `FCT_E133`) or an output failure removes any partial ZIP file on disk. Only `http:` and `https:` URLs are fetched. `zipEntryName(...parts)` builds a safe entry name: it joins the parts with `/`, drops `..`, empty segments and control characters, removes characters Windows refuses, caps each part at 120 characters, and adds ` (2)`, ` (3)`, … before the extension to a duplicate name.

## Print setup

`WorksheetOptions.print` sets how a sheet prints: `orientation` (`'portrait' | 'landscape'`), `paperSize` (`'a4' | 'letter' | 'legal' | 'a3'`), `fitToWidth` and `fitToHeight` (`fitToWidth: 1, fitToHeight: 1` fits one page; `fitToHeight: 0` means as many pages tall as needed), `margins` in inches, `repeatHeader` (repeats row 1 on every printed page), `gridLines` and `center`. Each part is optional, and a sheet without `print` is written exactly as before.

```ts
import { createWorkbook } from '@factoria-js/spreadsheet'

const book = createWorkbook('report.xlsx')
const sheet = book.addWorksheet('Report', {
  columns: [{ header: 'Name' }, { header: 'Amount' }],
  print: { orientation: 'landscape', paperSize: 'a4', fitToWidth: 1, fitToHeight: 1, repeatHeader: true },
})
await sheet.addRow(['Ada', 12])
await book.close()
```

`xlsxWriter({ worksheet: { print } })` passes the same options through to the export's sheet. A `fitToWidth` or `fitToHeight` below its minimum is refused with `FCT_E136`.

## Validate a workbook

`validateWorkbook(path)` checks the structure of an XLSX file without Excel, so CI can catch a file Excel would refuse or repair. It reads the package the same way the reader does and reports `{ ok, issues }`, where each issue names the `part`, the `rule` and a `message`. It checks: `content-types` (every part has a content type, and every override names a part), `relationship-target` (every internal relationship points at a part), `sheet-order` (worksheet children follow the schema order, and `sheetPr` children too), `sheet-names` (unique case-insensitively, 1 to 31 characters, no forbidden characters), `defined-names` (a `localSheetId` names a sheet, and names are unique per scope), `cell-refs` (rows and cells strictly increase and match their row), and `styles` (every cell style index exists in `cellXfs`). It streams each sheet, so a sheet of a million rows is checked in flat memory.

It is not a renderer: it cannot say how a sheet looks, and a passing check does not replace opening the file in Excel. It throws only when the file is not a ZIP archive, with `FCT_E135`. The second argument takes the ZIP reader's limits (`ZipReadLimits`: default 10 000 entries and 2 GiB per entry); raise `maxEntries` for a trusted workbook with very many pictures.

```ts
import { validateWorkbook } from '@factoria-js/spreadsheet'

const result = await validateWorkbook('report.xlsx')
if (!result.ok) {
  for (const issue of result.issues) console.error(`${issue.part} [${issue.rule}] ${issue.message}`)
}
```

## Not included

Charts, pivot tables, comments, conditional formatting, data validation, rich-text cells, encryption, `.xls`/`.xlsb`, and editing an existing workbook in memory. Formulas are stored with their cached result; the spreadsheet application recalculates them (`fullCalcOnLoad` is on by default).

## Public entry point

`packages/spreadsheet/src/index.ts`

```ts
/** Public API of `@factoria-js/spreadsheet`: streaming XLSX writer and reader with no runtime dependency. */
export { createWorkbook, MAX_COLUMNS, MAX_MERGES, MAX_ROWS } from './write/workbook.ts'
export type {
  ColumnDefinition,
  DocumentProperties,
  RowCell,
  RowOptions,
  RowValues,
  StyledCell,
  Workbook,
  WorkbookOptions,
  WorkbookTarget,
  Worksheet,
  WorksheetOptions,
  WriteProgress,
  WriteResult,
} from './write/workbook.ts'
export type { AlignmentSpec, BorderSide, BorderSpec, CellStyle, FillSpec, FontSpec, ProtectionSpec } from './write/styles.ts'
export { columnLetter, imageFormula } from './write/values.ts'
export type { CellValue, ErrorValue, FormulaValue, LinkValue } from './write/values.ts'
export { imageExtensionFromUrl, imageFileExtension } from './write/picture-info.ts'
export type { ImageExtension, ImageFileExtension } from './write/picture-info.ts'
export type { PictureBox, PictureOptions, PictureResult, PictureSource, PictureValue } from './write/picture-types.ts'
export { createPictureLoader } from './write/picture-loader.ts'
export type { PictureLoader, PictureLoaderOptions } from './write/picture-types.ts'
export { columnIndex, headerKeys, isDateFormat, openWorkbook, phpDate, phpNumber, previewWorkbook, readCellStyles, readWorkbook, slugHeader } from './read/workbook.ts'
/** The streaming ZIP writer and reader under the workbook, for any archive (a ZIP of photos, say). */
export { zipEntryName, zipFromUrls } from './zip-from-urls.ts'
export type { ZipFromUrlsFailure, ZipFromUrlsOptions, ZipFromUrlsProgress, ZipFromUrlsResult, ZipUrlEntry } from './zip-from-urls.ts'
export { ZipWriter } from './zip/writer.ts'
export type { EntrySink } from './zip/writer.ts'
export { ZipArchive, ZipFormatError, ZipLimitError } from './zip/reader.ts'
export type { RawEntry, ReadLimits as ZipReadLimits, ZipEntry } from './zip/reader.ts'
export type { CellStyleInfo, OpenedWorkbook, PreviewOptions, PreviewSheet, ReadCellStylesOptions, ReadErrorInfo, ReadLimits, ReadOptions, ReadValue, SheetInfo, SheetRow, WorkbookPreview } from './read/workbook.ts'
/** Checks an XLSX file's structure without Excel; see `validateWorkbook`. */
export { validateWorkbook } from './validate.ts'
export type { WorkbookIssue, WorkbookIssues } from './validate.ts'
```
