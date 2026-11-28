# 0019. Pictures in the streaming workbook writer

- **Status:** Accepted (2026-11-25, approved by the maintainer; the code shipped in @factoria-js/spreadsheet 1.7.0 and 1.8.0)
- **Date:** 2026-11-24
- **Amends:** the public types `CellValue`, `WorkbookOptions` and `WriteResult` of `@factoria-js/spreadsheet`, which [ADR 0006](0006-monorepo-tooling-and-locked-contracts.md) locks.

## Context

> **Note:** "the PRD" and the requirement ids `SPR-P01`–`SPR-P26` below refer to the requirements document this decision was made against. It is a planning document and is not published in this repository; every requirement the code implements is restated here.

`@factoria-js/spreadsheet` could not write a picture: its README listed images under "Not included". Reports that need a photo in each row could only write a text link where a thumbnail was expected. This record covers the decisions D1 to D6 for adding pictures, the names of the new public types, and which component owns the picture files on disk.

The forces:

- The writer streams. A sheet's ZIP entry is closed when the next sheet starts, long before a slow photo host has answered.
- Photos come from URLs found in data. Downloads fail, and one failed photo must not lose a report.
- The licence gate refuses LGPL (`scripts/license-check.ts`), and the PRD records that libvips, which sharp uses, is LGPL. The package cannot resize pixels.
- Existing engines show two ways this goes wrong (PRD §1): one held every photo in memory, the other rewrote the whole archive after the export and placed no picture above 10 000 photos.

## Decision

1. **Deferred, single pass (D1).** We will register a picture when its row is written and never make `addRow()` wait for it. The cell is written at once as its link text. `close()` awaits the pending pictures after the last sheet has ended, then writes the drawing parts, their relationships and the media parts, and then the workbook parts. We will not rewrite the archive in a second pass. A sheet part on which a picture was registered carries `<drawing r:id="rId1"/>` and always gets a drawing part, also when none of its pictures could be placed.

2. **One picture kind (D2).** We will write the classic anchored picture, `xdr:oneCellAnchor`: it moves with its cell and keeps its size. "Place in Cell" pictures and `=IMAGE()` are not the default, because both need recent Excel versions (PRD D2).

3. **One media part per distinct picture (D3).** Two pictures are the same when their sources carry the same `key`, or when their bytes have the same SHA-256. Every anchor of the same picture points at one media part.

4. **Resizing stays in the app (D4).** The package reads the format (JPEG, PNG or GIF, from magic bytes) and the pixel size from the file header and never decodes pixels. The loader takes the app's resizer as a `transform` function.

5. **A picture that cannot be placed keeps its link (D5).** A source that rejects, a file that is not a JPEG, PNG or GIF, and a limit that has stopped the pictures all leave the cell as written. `close()` reports the counts. The export fails only when the caller chose `onLimit: 'error'`.

6. **`maxCount` bounds memory (D6).** The writer keeps one small record per registered picture until `close()`. Past `maxCount`, picture cells are written as links and no record is kept.

7. **Two spools, each removed by its owner.** The PRD does not say who owns the files. We will give the workbook a spool for `{ bytes }` sources: bytes are written to it when they arrive and are not kept in memory, and `close()`, a failure and a cancel remove it. `createPictureLoader()` writes each download to its own spool directory and resolves to `{ path, key }`, which the writer streams from disk without copying. The loader is `AsyncDisposable`; the app closes it after the workbook, for example with `await using`. Rejected: a loader created from the workbook (`book.pictureLoader()`), which would share one spool. The PRD names a standalone `createPictureLoader()`, and SPR-P25 passes a loader to `xlsxWriter()` before any workbook exists.

8. **Loader results.** `load(url)` rejects when its download or transform fails, and resolves to `undefined` once a loader budget has stopped it. The writer counts a rejection as `failed` and `undefined` as `skipped`. The loader marks its own promises as handled, so a rejection that no workbook has taken yet is not an unhandled rejection.

9. **Geometry.** `box` is the largest size in pixels (default 60 × 60). A picture is scaled down to fit and never up, with 4 px of padding, and sizes are written in EMU (9 525 per pixel). A row that holds a picture gets a height of the tallest box plus the padding, unless the caller sets `height`; the height is final when the row is written. A box whose row would pass Excel's 409-point limit is `FCT_E136`. Column width stays the caller's.

10. **Spool space.** Before its first spool write, the workbook compares the free space of `spoolDir` with `maxBytes`. Less free space than `maxBytes` trips the limit as `spoolSpace`. The PRD says "too little" without a number; this is the number.

11. **Public types.** These are added. `CellValue` gains `PictureValue`, `WorkbookOptions` gains `pictures?: PictureOptions`, and `WriteResult` gains `pictures?: PictureResult`, present when at least one picture cell was written.

   ```ts
   export type PictureSource = { readonly path: string; readonly key?: string } | { readonly bytes: Uint8Array; readonly key?: string }

   export interface PictureBox {
     readonly width: number
     readonly height: number
   }

   export interface PictureValue {
     readonly picture: PictureSource | undefined | Promise<PictureSource | undefined>
     readonly box?: PictureBox
     readonly alt?: string
     readonly link?: string
     /** Default: `link`. */
     readonly text?: string
   }

   export interface PictureOptions {
     /** Default 10 000. */
     readonly maxCount?: number
     /** Default 300 MiB. */
     readonly maxBytes?: number
     /** Default: the OS temp directory. */
     readonly spoolDir?: string
     /** Default 'stop': later pictures keep their link. 'error' throws FCT_E136 with meta.limit. */
     readonly onLimit?: 'stop' | 'error'
   }

   export interface PictureResult {
     readonly requested: number
     readonly placed: number
     readonly failed: number
     readonly skipped: number
     readonly distinct: number
     readonly bytes: number
     readonly stoppedBy?: 'maxCount' | 'maxBytes' | 'spoolSpace'
   }

   export interface PictureLoaderOptions {
     fetch(url: string, signal: AbortSignal): Promise<Response>
     transform?(bytes: Uint8Array, signal: AbortSignal): Promise<Uint8Array>
     readonly concurrency: number
     /** Default: `concurrency`. */
     readonly transformConcurrency?: number
     /** Default 40 MiB. */
     readonly maxSourceBytes?: number
     /** Default 20 000. */
     readonly timeoutMs?: number
     /** Default 30 minutes. */
     readonly timeBudgetMs?: number
     /** Default 0.3, checked after `failSample` (default 50) photos. */
     readonly failRatio?: number
     readonly failSample?: number
     /** Default 1: one more try after a network error, a 429 or a 5xx. */
     readonly retries?: number
     /** Default 500 ms, times the attempt number. */
     readonly retryDelayMs?: number
     readonly spoolDir?: string
     readonly signal?: AbortSignal
   }

   export interface PictureLoader extends AsyncDisposable {
     (url: string): Promise<PictureSource | undefined>
     readonly stats: { readonly requested: number; readonly loaded: number; readonly failed: number; readonly skipped: number; readonly stoppedBy?: 'timeBudget' | 'failRatio' }
     close(): Promise<void>
   }
   ```

12. **Errors.** No new error code. `FCT_E136` covers the picture limits in `'error'` mode and a box that is too tall; `FCT_E133` covers a cancel.

13. **Additions after the first release (2026-11-24).** The Should and Could requirements of the PRD, each additive:
    - **Picture links (SPR-P09).** A picture whose cell has a `link` carries `a:hlinkClick` and an external hyperlink relationship in its drawing. One relationship serves every picture with the same link, and a sheet part holds at most 65 530 of them; past that a picture is placed without a link of its own. A link that is not a URL, or is longer than 2 079 characters, stays on the cell only.
    - **Retries (SPR-P15).** The loader tries a download once more after a wait for a network error, a 429 or a 5xx, inside the photo's own timeout. Another 4xx, an oversized body and a failed transform are final.
    - **`imageFormula(url, alt?)` (SPR-P11).** Returns the formula cell `_xlfn.IMAGE(…)`, the form Excel stores. A URL over 255 characters is `FCT_E136`.
    - **Raw entry copy (SPR-P24).** `ZipArchive.raw(name)` hands out an entry's stored bytes and `ZipWriter.copyEntry(name, raw)` writes them without inflating or deflating. `ZipEntry` gains `crc`. The read limits are about inflating and do not apply to a raw copy.
    - **Picture columns in `xlsxWriter()` (SPR-P25).** `columns: { key: { picture: { loader, box?, text? } } }`. `loader(signal)` is a factory called once per export run, and the writer closes that loader after the run's workbook, because a loader's spool and time budget belong to one run. The PRD's sketch passed one `load` function; a writer defined once and run many times cannot share it. The counts go to `onPictures(result)`: the `ExportSink` contract of `@factoria-js/reports` is not changed, so the run's row does not store them.

## Consequences

- Positive: one pass over the archive, and memory bounded by `maxCount`, not by rows or by photo size.
- Positive: a photo outage costs pictures, never the report, and the result says how many were placed.
- Negative: three locked types change in a released package. Each change is additive: a new union member, an optional option and an optional result field.
- Negative: there are two spools, so an app that never closes its loader leaves files behind. `await using` in the README example is the mitigation.
- Negative: a row stays tall when its picture was not placed, and a sheet whose pictures all failed still carries an empty drawing part.
- Negative: the default `maxCount` of 10 000 meets the reader's default `maxEntries` of 10 000. A workbook with that many distinct pictures holds more entries than its own reader accepts until `limits.maxEntries` is raised (SPR-P23).
- Neutral: nothing here was opened in Excel when this was written. SPR-P26 requires that check before the default `maxCount` is raised.
- Neutral: the Should and Could requirements (SPR-P09, P11, P15, P24, P25) came after the first release; decision 13 records them. SPR-P25 is met in part: the picture counts reach `onPictures`, not the export run's row.
- Negative: the loader now retries by default, so a photo host that answers 5xx is asked twice per photo before the failure ratio stops the loader.
- Neutral: this package has no `src/contracts.ts`. The new types live beside the existing public types in `src/write/`.
