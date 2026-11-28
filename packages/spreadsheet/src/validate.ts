/**
 * A structural check of a written XLSX, with no Excel and no dependency. It reads the package the way the reader
 * does: the ZIP through its central directory, the XML through the streaming scanner, and each sheet streamed in
 * chunks. It reports the defects that make Excel refuse a file or open it with a repair. It is not a renderer: it
 * cannot say how a sheet looks, so a workbook that passes still has to be opened in Excel before it ships.
 *
 * Rules, by their `rule` id: `content-types`, `relationship-target`, `sheet-order`, `sheet-names`, `defined-names`,
 * `cell-refs`, `styles`, and `part-readable` for a part that cannot be read at all.
 */
import { FactoriaError } from '@factoria-js/core'
import { ZipArchive, ZipFormatError } from './zip/reader.ts'
import type { ReadLimits } from './zip/reader.ts'
import { XmlScanner, scanXml } from './xml/scan.ts'
import type { XmlHandler } from './xml/scan.ts'

/** One problem found in a workbook: the part it is in, the rule it breaks and what is wrong. */
export interface WorkbookIssue {
  /** The archive part, such as `xl/worksheets/sheet1.xml`. */
  readonly part: string
  /** The stable kebab-case id of the rule that fired. */
  readonly rule: string
  /** What is wrong, in English. */
  readonly message: string
}

/** The result of `validateWorkbook`: `ok` is true when no rule fired. */
export interface WorkbookIssues {
  /** True when the workbook breaks no rule. */
  readonly ok: boolean
  /** Each problem found. A rule that fires many times in one part lists its first problems and one line counting the rest. */
  readonly issues: readonly WorkbookIssue[]
}

const CONTENT_TYPES = '[Content_Types].xml'
const WORKBOOK = 'xl/workbook.xml'
const WORKBOOK_RELS = 'xl/_rels/workbook.xml.rels'
const STYLES = 'xl/styles.xml'
/** Extensions whose parts must have a content type (a Default for the extension, or an Override for the part). */
const TYPED_EXTENSIONS = new Set(['xml', 'rels', 'png', 'jpeg', 'gif'])
/** The direct children of CT_Worksheet in schema order (ECMA-376 §18.3.1.99). */
const SHEET_ORDER = [
  'sheetPr', 'dimension', 'sheetViews', 'sheetFormatPr', 'cols', 'sheetData', 'sheetCalcPr', 'sheetProtection', 'protectedRanges', 'scenarios',
  'autoFilter', 'sortState', 'dataConsolidate', 'customSheetViews', 'mergeCells', 'phoneticPr', 'conditionalFormatting', 'dataValidations',
  'hyperlinks', 'printOptions', 'pageMargins', 'pageSetup', 'headerFooter', 'rowBreaks', 'colBreaks', 'customProperties', 'cellWatches',
  'ignoredErrors', 'smartTags', 'drawing', 'legacyDrawing', 'legacyDrawingHF', 'drawingHF', 'picture', 'oleObjects', 'controls',
  'webPublishItems', 'tableParts', 'extLst',
] as const
/** The direct children of CT_SheetPr in schema order. */
const SHEET_PR_ORDER = ['tabColor', 'outlinePr', 'pageSetUpPr'] as const
const rankOf = (order: readonly string[]): ReadonlyMap<string, number> => new Map(order.map((name, index) => [name, index]))
const SHEET_RANK = rankOf(SHEET_ORDER)
const SHEET_PR_RANK = rankOf(SHEET_PR_ORDER)
/** Issues listed per part and rule. Past this, one line counts the rest, so a broken million-row sheet stays small. */
const LISTED_PER_RULE = 50

interface Report {
  add(part: string, rule: string, message: string): void
  result(): WorkbookIssues
}

const createReport = (): Report => {
  const issues: WorkbookIssue[] = []
  const counts = new Map<string, { readonly part: string; readonly rule: string; count: number }>()
  return {
    add(part, rule, message) {
      const key = `${part}\u0000${rule}`
      const seen = counts.get(key) ?? { part, rule, count: 0 }
      counts.set(key, seen)
      seen.count += 1
      if (seen.count <= LISTED_PER_RULE) issues.push({ part, rule, message })
    },
    result() {
      for (const { part, rule, count } of counts.values()) {
        if (count > LISTED_PER_RULE) issues.push({ part, rule, message: `${count - LISTED_PER_RULE} more ${rule} problems in this part are not listed.` })
      }
      return { ok: issues.length === 0, issues }
    },
  }
}

/** Runs one part's check; a part that cannot be read is reported under `part-readable` and yields undefined. */
async function readPart<T>(report: Report, part: string, read: () => Promise<T>): Promise<T | undefined> {
  try {
    return await read()
  } catch (error) {
    report.add(part, 'part-readable', `${part} could not be read: ${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
}

const extensionOf = (name: string): string => {
  const dot = name.lastIndexOf('.')
  return dot > name.lastIndexOf('/') ? name.slice(dot + 1).toLowerCase() : ''
}

/** Zero-based column number of letters such as `AB`, counted from 1 (`A` is 1). */
const columnNumber = (letters: string): number => [...letters].reduce((total, letter) => total * 26 + letter.charCodeAt(0) - 64, 0)

/** The folder a `.rels` part's targets are relative to: the folder that holds its `_rels` folder (`xl` for `xl/_rels/x.rels`). */
const relsBase = (relsName: string): string => {
  const parts = relsName.split('/')
  parts.pop()
  if (parts[parts.length - 1] === '_rels') parts.pop()
  return parts.join('/')
}

/** The archive path a relationship target names, from the folder `base`; undefined when it climbs above the package root. */
const resolveTarget = (base: string, target: string): string | undefined => {
  const segments = target.startsWith('/') ? [] : base.split('/').filter((segment) => segment !== '')
  for (const segment of target.replace(/^\//, '').split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment !== '..') {
      segments.push(segment)
    } else if (segments.length === 0) {
      return undefined
    } else {
      segments.pop()
    }
  }
  return segments.join('/')
}

interface Relationship {
  readonly id: string | undefined
  readonly target: string | undefined
  readonly external: boolean
}

const readRelationships = (xml: string): Relationship[] => {
  const relationships: Relationship[] = []
  scanXml(xml, {
    open: (name, attributes) => {
      if (name === 'Relationship') relationships.push({ id: attributes.Id, target: attributes.Target, external: attributes.TargetMode === 'External' })
    },
    close: () => undefined,
    text: () => undefined,
  })
  return relationships
}

interface ContentTypes {
  /** Lower-cased extensions that have a Default. */
  readonly extensions: ReadonlySet<string>
  /** Lower-cased archive paths that have an Override. */
  readonly overrides: ReadonlySet<string>
}

const readContentTypes = (xml: string): ContentTypes => {
  const extensions = new Set<string>()
  const overrides = new Set<string>()
  scanXml(xml, {
    open: (name, attributes) => {
      if (name === 'Default' && attributes.Extension !== undefined) extensions.add(attributes.Extension.toLowerCase())
      else if (name === 'Override' && attributes.PartName !== undefined) overrides.add(attributes.PartName.replace(/^\//, '').toLowerCase())
    },
    close: () => undefined,
    text: () => undefined,
  })
  return { extensions, overrides }
}

/** The number of `xf` entries directly inside `cellXfs`, which is what a cell's `s` index must stay below. */
const countCellFormats = (xml: string): number => {
  let inside = false
  let count = 0
  scanXml(xml, {
    open: (name) => {
      if (name === 'cellXfs') inside = true
      else if (name === 'xf' && inside) count += 1
    },
    close: (name) => {
      if (name === 'cellXfs') inside = false
    },
    text: () => undefined,
  })
  return count
}

async function checkContentTypes(archive: ZipArchive, parts: ReadonlyMap<string, string>, report: Report): Promise<void> {
  const part = parts.get(CONTENT_TYPES.toLowerCase())
  if (part === undefined) {
    report.add(CONTENT_TYPES, 'content-types', `${CONTENT_TYPES} is missing, so no part has a content type.`)
    return
  }
  const declared = await readPart(report, CONTENT_TYPES, async () => readContentTypes(await archive.text(part)))
  if (declared === undefined) return
  for (const name of declared.overrides) {
    if (!parts.has(name)) report.add(CONTENT_TYPES, 'content-types', `An Override names "${name}", which is not a part of the archive.`)
  }
  for (const entry of archive.entries) {
    if (entry.name.toLowerCase() === CONTENT_TYPES.toLowerCase() || entry.name.endsWith('/')) continue
    const extension = extensionOf(entry.name)
    if (!TYPED_EXTENSIONS.has(extension) || declared.extensions.has(extension) || declared.overrides.has(entry.name.toLowerCase())) continue
    report.add(entry.name, 'content-types', `The part has no content type: no Default for .${extension} and no Override names it.`)
  }
}

async function checkRelationships(archive: ZipArchive, parts: ReadonlyMap<string, string>, report: Report): Promise<void> {
  for (const entry of archive.entries) {
    if (!entry.name.endsWith('.rels')) continue
    const base = relsBase(entry.name)
    await readPart(report, entry.name, async () => {
      for (const relationship of readRelationships(await archive.text(entry.name))) {
        if (relationship.external) continue
        const target = relationship.target ?? ''
        const resolved = resolveTarget(base, target)
        if (resolved === undefined || !parts.has(resolved.toLowerCase())) {
          report.add(entry.name, 'relationship-target', `Relationship ${relationship.id ?? '(no Id)'} targets "${target}", which is not a part of the archive.`)
        }
      }
    })
  }
}

interface WorkbookXml {
  readonly sheets: { readonly name: string | undefined; readonly id: string | undefined }[]
  readonly definedNames: { readonly name: string | undefined; readonly localSheetId: string | undefined }[]
}

const readWorkbookXml = (xml: string): WorkbookXml => {
  const sheets: WorkbookXml['sheets'][number][] = []
  const definedNames: WorkbookXml['definedNames'][number][] = []
  scanXml(xml, {
    open: (name, attributes) => {
      if (name === 'sheet') sheets.push({ name: attributes.name, id: attributes.id })
      else if (name === 'definedName') definedNames.push({ name: attributes.name, localSheetId: attributes.localSheetId })
    },
    close: () => undefined,
    text: () => undefined,
  })
  return { sheets, definedNames }
}

function checkSheetNames(sheets: WorkbookXml['sheets'], report: Report): void {
  const seen = new Map<string, string>()
  for (const sheet of sheets) {
    const name = sheet.name ?? ''
    const length = name.length
    if (length < 1 || length > 31) report.add(WORKBOOK, 'sheet-names', `Sheet name "${name}" has ${length} characters; Excel allows 1 to 31.`)
    if (/[[\]:*?/\\]/.test(name)) report.add(WORKBOOK, 'sheet-names', `Sheet name "${name}" contains a character Excel forbids: []:*?/\\`)
    if (name.startsWith("'") || name.endsWith("'")) report.add(WORKBOOK, 'sheet-names', `Sheet name "${name}" starts or ends with an apostrophe.`)
    const key = name.toLowerCase()
    const first = seen.get(key)
    if (first === undefined) seen.set(key, name)
    else report.add(WORKBOOK, 'sheet-names', `Sheet name "${name}" repeats "${first}"; sheet names are unique whatever their case.`)
  }
}

function checkDefinedNames(book: WorkbookXml, report: Report): void {
  const keys = new Set<string>()
  for (const definedName of book.definedNames) {
    const name = definedName.name ?? ''
    const scope = definedName.localSheetId
    if (scope !== undefined && (!/^\d+$/.test(scope) || Number(scope) >= book.sheets.length)) {
      report.add(WORKBOOK, 'defined-names', `Defined name "${name}" has localSheetId ${scope}; the workbook has ${book.sheets.length} sheets.`)
    }
    const key = `${scope ?? 'workbook'}\u0000${name.toLowerCase()}`
    if (keys.has(key)) {
      report.add(WORKBOOK, 'defined-names', `Defined name "${name}" is defined twice in the ${scope === undefined ? 'workbook' : `sheet ${scope}`} scope.`)
    }
    keys.add(key)
  }
}

/**
 * Streams one worksheet and checks its element order (`sheet-order`), its row and cell references (`cell-refs`) and
 * each cell's style index (`styles`, when `formats` is known). Only the tags are kept, never the sheet's values.
 */
async function checkWorksheet(archive: ZipArchive, part: string, formats: number | undefined, report: Report): Promise<void> {
  const stack: string[] = []
  let lastRank = -1
  let lastPrRank = -1
  let lastRow = 0
  let row: number | undefined
  let lastColumn = 0
  const handler: XmlHandler = {
    open: (name, attributes) => {
      const parent = stack.length === 0 ? '' : stack[stack.length - 1]!
      if (stack.length === 1) {
        const rank = SHEET_RANK.get(name)
        if (rank !== undefined) {
          if (rank < lastRank) report.add(part, 'sheet-order', `<${name}> comes after <${SHEET_ORDER[lastRank]}>, but the schema puts it before.`)
          else if (rank === lastRank && name !== 'conditionalFormatting') report.add(part, 'sheet-order', `<${name}> appears more than once.`)
          lastRank = Math.max(lastRank, rank)
        }
      } else if (stack.length === 2 && parent === 'sheetPr') {
        const rank = SHEET_PR_RANK.get(name)
        if (rank !== undefined) {
          if (rank < lastPrRank) report.add(part, 'sheet-order', `<sheetPr> child <${name}> comes after <${SHEET_PR_ORDER[lastPrRank]}>, but the schema puts it before.`)
          else if (rank === lastPrRank) report.add(part, 'sheet-order', `<sheetPr> child <${name}> appears more than once.`)
          lastPrRank = Math.max(lastPrRank, rank)
        }
      } else if (stack.length === 2 && parent === 'sheetData' && name === 'row') {
        const number = attributes.r
        lastColumn = 0
        if (number === undefined) {
          row = undefined
        } else if (!/^[1-9]\d*$/.test(number)) {
          row = undefined
          report.add(part, 'cell-refs', `Row number "${number}" is not a positive integer.`)
        } else {
          row = Number(number)
          if (row <= lastRow) report.add(part, 'cell-refs', `Row ${row} comes after row ${lastRow}; row numbers must strictly increase.`)
          lastRow = row
        }
      } else if (stack.length === 3 && parent === 'row' && name === 'c') {
        const ref = attributes.r
        if (ref !== undefined) {
          const match = /^([A-Z]{1,3})([1-9]\d*)$/.exec(ref)
          if (match === null) {
            report.add(part, 'cell-refs', `Cell reference "${ref}" is not an A1 reference.`)
          } else {
            const column = columnNumber(match[1]!)
            if (row !== undefined && Number(match[2]) !== row) report.add(part, 'cell-refs', `Cell ${ref} sits in row ${match[2]}, but its row is ${row}.`)
            if (column <= lastColumn) report.add(part, 'cell-refs', `Cell ${ref} is not to the right of the cell before it in its row.`)
            lastColumn = column
          }
        }
        const style = attributes.s
        if (style !== undefined && formats !== undefined && (!/^\d+$/.test(style) || Number(style) >= formats)) {
          report.add(part, 'styles', `Cell ${ref ?? '(no reference)'} uses style ${style}; cellXfs holds ${formats}.`)
        }
      }
      stack.push(name)
    },
    close: () => {
      stack.pop()
    },
    text: () => undefined,
  }
  const scanner = new XmlScanner(handler)
  const decoder = new TextDecoder()
  for await (const chunk of archive.stream(part)) scanner.write(decoder.decode(chunk, { stream: true }))
  scanner.write(decoder.decode())
  scanner.end()
}

async function styleCount(archive: ZipArchive, parts: ReadonlyMap<string, string>, report: Report): Promise<number | undefined> {
  const part = parts.get(STYLES.toLowerCase())
  if (part === undefined) return 0
  return readPart(report, STYLES, async () => countCellFormats(await archive.text(part)))
}

async function checkWorkbook(archive: ZipArchive, parts: ReadonlyMap<string, string>, report: Report): Promise<void> {
  const workbookPart = parts.get(WORKBOOK.toLowerCase())
  if (workbookPart === undefined) {
    report.add(WORKBOOK, 'part-readable', `${WORKBOOK} is missing, so the file is not an XLSX workbook.`)
    return
  }
  const book = await readPart(report, WORKBOOK, async () => readWorkbookXml(await archive.text(workbookPart)))
  if (book === undefined) return
  checkSheetNames(book.sheets, report)
  checkDefinedNames(book, report)

  const relsPart = parts.get(WORKBOOK_RELS.toLowerCase())
  if (relsPart === undefined) {
    report.add(WORKBOOK_RELS, 'part-readable', `${WORKBOOK_RELS} is missing, so no sheet can be found.`)
    return
  }
  // Relationship id to the archive path it names, for the sheets.
  const relations = await readPart(report, WORKBOOK_RELS, async () => {
    const targets = new Map<string, string | undefined>()
    for (const relationship of readRelationships(await archive.text(relsPart))) {
      if (relationship.id !== undefined) targets.set(relationship.id, resolveTarget('xl', relationship.target ?? ''))
    }
    return targets
  })
  if (relations === undefined) return

  const formats = await styleCount(archive, parts, report)
  for (const sheet of book.sheets) {
    if (sheet.id === undefined || !relations.has(sheet.id)) {
      report.add(WORKBOOK, 'relationship-target', `Sheet "${sheet.name ?? ''}" has no relationship (r:id "${sheet.id ?? ''}").`)
      continue
    }
    // A target that leaves the package, or a missing part, is already reported by the relationship check.
    const resolved = relations.get(sheet.id)
    const sheetPart = resolved === undefined ? undefined : parts.get(resolved.toLowerCase())
    if (sheetPart === undefined) continue
    await readPart(report, sheetPart, () => checkWorksheet(archive, sheetPart, formats, report))
  }
}

/**
 * Checks the structure of an XLSX file without Excel. It reports the defects that make Excel refuse or repair a file:
 * content types, relationship targets, worksheet element order, sheet names, defined names, cell references and
 * style indexes. It does not render the workbook and does not replace opening the file in Excel.
 *
 * A malformed workbook is reported in the result, never thrown. It throws only when the file is not a ZIP archive
 * (FCT_E135), or when the file cannot be opened at all. `limits` are the ZIP reader's limits (default 10 000 entries,
 * 2 GiB per entry); raise `maxEntries` for a trusted workbook with very many pictures.
 */
export async function validateWorkbook(path: string, limits: ReadLimits = {}): Promise<WorkbookIssues> {
  let archive: ZipArchive
  try {
    archive = await ZipArchive.open(path, limits)
  } catch (error) {
    if (error instanceof ZipFormatError) {
      throw new FactoriaError('FCT_E135', `The file is not a readable workbook: ${error.message}`, { expose: true, meta: { reason: 'not-readable' }, cause: error })
    }
    throw error
  }
  const report = createReport()
  try {
    const parts = new Map(archive.entries.map((entry) => [entry.name.toLowerCase(), entry.name] as const))
    await checkContentTypes(archive, parts, report)
    await checkRelationships(archive, parts, report)
    await checkWorkbook(archive, parts, report)
  } finally {
    await archive.close()
  }
  return report.result()
}
