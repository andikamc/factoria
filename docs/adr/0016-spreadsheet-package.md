# 0016. A streaming spreadsheet package, and an asynchronous export writer in reports

- **Status:** Accepted (2026-11-25, approved by the maintainer)
- **Date:** 2026-11-06
- **Amends:** the locked `ExportWriter` contract in `packages/reports/src/contracts.ts` ([ADR 0006](0006-monorepo-tooling-and-locked-contracts.md)).

## Context

Internal reporting apps export and import XLSX files of hundreds of thousands of rows with ExcelJS 4.4.0. Its streaming writer never waits for the output (`StreamBuf.write()` is `async` and returns `true`), so memory grows with the row count: 1 118 MB at 230 000 rows × 20 columns, still growing at 600 000 **(tested)**. A pilot service replaced it with its own SpreadsheetML writer: 3.7 s and 172 MB for 230 000 rows, 16.2 s and 171 MB for 1 000 000 **(tested, synthetic cursor)**. Details: [design §20](../design/20-spreadsheet.md), [spreadsheet PRD](../prd/spreadsheet.md).

`@factoria-js/reports` ships CSV and NDJSON writers and tells apps to bring their own XLSX writer. Its `ExportWriter` is synchronous: `start`, `row` and `end` return bytes. `writeRows` already awaits every write and the file stream's `drain` **(tested)**. An XLSX writer cannot return finished bytes per row: each row goes through deflate and a ZIP container whose central directory is only known at the end.

Four questions were open: the package name, which package depends on which, whether to keep `yazl`/`yauzl`, and how much of ExcelJS's in-memory document model to copy.

## Decision

1. **Name.** We will publish the package as `@factoria-js/spreadsheet`, a functional name as [§3](../design/03-component-names.md) and [ADR 0004](0004-plain-names-and-fct-cli.md) require. It covers XLSX now and leaves room for other tabular formats.

2. **Dependency direction.** `@factoria-js/reports` will **not** depend on `@factoria-js/spreadsheet`. `reports` owns the writer contract; `spreadsheet` implements it. `spreadsheet` declares `@factoria-js/reports` as an **optional** peer dependency and imports it only from the `@factoria-js/spreadsheet/reports` subpath, which exports `xlsxWriter()` and `xlsxRows()`. An app that only writes workbooks installs `spreadsheet` alone; an app with tracked exports installs both and passes `format: xlsxWriter()`.

3. **Asynchronous writer.** We will add an optional asynchronous form to `ExportWriter`:

   ```ts
   export interface ExportWriter {
     readonly extension: string
     readonly contentType: string
     start(columns): string | Uint8Array | undefined
     row(values, columns): string | Uint8Array
     end(): string | Uint8Array | undefined
     /** When present, reports calls it instead of start/row/end and the writer owns the output stream. */
     open?(output: Writable, columns: readonly ExportColumn[], signal: AbortSignal): Promise<ExportSink>
   }
   export interface ExportSink {
     row(values: readonly unknown[]): Promise<void>
     close(): Promise<void>
   }
   ```

   `writeRows` uses `open` when the writer defines it, otherwise it behaves exactly as today. The CSV and NDJSON writers do not change.

   `writeRows` has no cancellation signal today **(tested: `packages/reports/src/exports.ts`)**. It will create an `AbortController` per run and abort it when the run is lost (the `FCT_E073` paths) or the job is stopped, and pass its signal to `open`. The output is the temporary file `writeRows` already creates, opened with `createWriteStream`; `close()` must end it, and `writeRows` keeps reading its size with `stat` for `byte_count`.

4. **No ZIP dependency.** We will write the ZIP container ourselves with `node:zlib` (`createDeflateRaw`, `crc32`, both available on Node 26.13 **(tested)**), including ZIP64, and read it through the central directory. `saxes` (ISC) stays as the only runtime dependency, for reading XML.

5. **Streaming only, plus templates.** We will not copy ExcelJS's load-edit-save document model. Report templates are served by `fillTemplate()`, which copies the template's parts and streams rows into one sheet.

## Consequences

- Positive: flat memory at any row count, cancellation through `AbortSignal`, clear time-zone handling, safe uploads (limits, no entity expansion), no deprecated transitive dependencies.
- Positive: `reports` gains XLSX without a new dependency; apps that never export through `reports` do not install it.
- Negative: `ExportWriter` changes in a released package. The change is additive and optional, so existing writers keep compiling and working; it still needs this ADR's approval.
- Negative: we own a ZIP implementation. It is covered by golden files opened in LibreOffice, round-trip tests and fuzzing, and it is small (about 300 lines **(proposal)**).
- Negative: no random-access editing. Apps that need it keep ExcelJS for that case; it is not a framework dependency.
- Neutral: inline strings instead of shared strings make uncompressed sheets larger; compressed files are close in size **(proposal: measured in phase 1)**.

- **Note (2026-11-25):** `ExportWriter.open` shipped as `open(file: string, columns, signal)`: the writer gets a file path, not a stream.
