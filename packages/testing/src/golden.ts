import { AssertionError, deepStrictEqual } from 'node:assert'
import { mkdir, readFile, writeFile } from '@factoria-js/support/fs/promises'
import { dirname } from 'node:path'

export interface GoldenOptions {
  /** Rewrites the file instead of comparing. Default: `FCT_UPDATE_GOLDEN=1`. */
  readonly update?: boolean
}

/** Returns `value` with `toJSON` applied, keys sorted recursively, `undefined` dropped and bigint as a string. */
function canonical(value: unknown): unknown {
  let current = value
  if (typeof current === 'object' && current !== null && typeof (current as { toJSON?: unknown }).toJSON === 'function') {
    current = (current as { toJSON(): unknown }).toJSON()
  }
  if (typeof current === 'bigint') return current.toString()
  if (Array.isArray(current)) return current.map((entry) => (entry === undefined ? null : canonical(entry)))
  if (typeof current === 'object' && current !== null) {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(current).toSorted()) {
      const entry = canonical((current as Record<string, unknown>)[key])
      if (entry !== undefined) out[key] = entry
    }
    return out
  }
  return current
}

/** The canonical JSON text of `value`: 2-space indent and a trailing newline. */
function canonicalText(value: unknown): string {
  const text = JSON.stringify(canonical(value), null, 2)
  return text === undefined ? 'null\n' : `${text}\n`
}

/**
 * Compares `value` with the golden JSON file at `file`. When `update` is set or the file is missing, writes the
 * canonical JSON there (creating directories) instead. Otherwise throws an AssertionError that names the file.
 */
export async function expectGolden(file: string, value: unknown, { update = process.env.FCT_UPDATE_GOLDEN === '1' }: GoldenOptions = {}): Promise<void> {
  const text = canonicalText(value)
  let existing: string | undefined
  if (!update) {
    try {
      existing = await readFile(file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  if (update || existing === undefined) {
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, text)
    return
  }
  const expected = JSON.parse(text) as unknown
  const actual = JSON.parse(existing) as unknown
  try {
    deepStrictEqual(actual, expected)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new AssertionError({
      message: `Golden file ${file} does not match. Run with FCT_UPDATE_GOLDEN=1 to rewrite it.\n${reason}`,
      actual,
      expected,
      operator: 'deepStrictEqual',
    })
  }
}
