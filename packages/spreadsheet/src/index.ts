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
