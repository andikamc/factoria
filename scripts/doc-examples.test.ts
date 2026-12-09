/**
 * every `ts` code block in the docs is type-checked, and blocks that import `node:test`
 * also run as tests, so changing an API without updating its documentation fails `pnpm test`.
 *
 * Block markers, on the line right before the fence:
 *   <!-- file: app.ts -->   writes the block as that file, so other blocks can import it
 *   <!-- no-test -->        illustrative only: not type-checked and not run
 * Each document's blocks are written to their own folder under `.doc-examples/` inside the repo,
 * so workspace packages resolve exactly as they do for application code.
 */
import { strict as assert } from 'node:assert'
import { execFile } from 'node:child_process'
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from '@factoria-js/support/fs'
import { dirname, join, relative, resolve } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { promisify } from 'node:util'

const run = promisify(execFile)
const root = resolve(import.meta.dirname, '..')
const work = join(root, '.doc-examples')

interface Block {
  readonly doc: string
  readonly file: string
  readonly line: number
  readonly code: string
}

/** Markdown files that hold user-facing examples: package READMEs and the guides. */
function docFiles(): string[] {
  const files: string[] = []
  for (const pkg of readdirSync(join(root, 'packages'))) {
    try {
      readFileSync(join(root, 'packages', pkg, 'README.md'))
      files.push(`packages/${pkg}/README.md`)
    } catch {
      // Package without a README.
    }
  }
  // Forward slashes on every OS: these names key the map and are mapped back from tsc output.
  for (const section of ['guide', 'how-to', 'tutorial']) {
    let entries: string[]
    try {
      entries = readdirSync(join(root, 'docs', section))
    } catch {
      continue
    }
    for (const entry of entries) if (entry.endsWith('.md')) files.push(`docs/${section}/${entry}`)
  }
  return files.toSorted()
}

/** `ts` blocks of one document, with their marker and starting line. */
export function extractBlocks(doc: string, markdown: string): Block[] {
  const lines = markdown.split('\n')
  const blocks: Block[] = []
  let unnamed = 0
  for (let index = 0; index < lines.length; index++) {
    if (lines[index] !== '```ts') continue
    const marker = (lines[index - 1] ?? '').trim()
    const end = lines.indexOf('```', index + 1)
    assert.ok(end !== -1, `${doc}:${index + 1}: unclosed \`\`\`ts block`)
    if (marker === '<!-- no-test -->') {
      index = end
      continue
    }
    const named = marker.startsWith('<!-- file: ') && marker.endsWith(' -->') ? marker.slice(11, -4).trim() : undefined
    const file = named ?? `example-${++unnamed}.ts`
    assert.ok(!file.includes('..') && !file.startsWith('/'), `${doc}:${index}: file marker must be a relative path inside the example`)
    blocks.push({ doc, file, line: index + 2, code: `${lines.slice(index + 1, end).join('\n')}\n` })
    index = end
  }
  return blocks
}

const docs = docFiles()
const byDoc = new Map(docs.map((doc) => [doc, extractBlocks(doc, readFileSync(join(root, doc), 'utf8'))]))

describe('documentation examples', () => {
  before(() => {
    rmSync(work, { recursive: true, force: true })
    for (const [doc, blocks] of byDoc) {
      const folder = join(work, doc.replaceAll('/', '__').replace(/\.md$/, ''))
      for (const block of blocks) {
        const target = join(folder, block.file)
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(target, block.code)
      }
    }
    writeFileSync(
      join(work, 'tsconfig.json'),
      JSON.stringify({ extends: '../tsconfig.base.json', compilerOptions: { noEmit: true }, include: ['**/*.ts'] }, null, 2),
    )
  })

  after(() => rmSync(work, { recursive: true, force: true }))

  it('every documented ts block type-checks against the real exports', async () => {
    const total = [...byDoc.values()].reduce((sum, blocks) => sum + blocks.length, 0)
    assert.ok(total > 30, `expected the docs to hold more than 30 checked examples, found ${total}`)
    try {
      // The JS entry, not node_modules/.bin/tsc: that shim is not executable on Windows.
      await run(process.execPath, [join(root, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', join(work, 'tsconfig.json')], { cwd: root })
    } catch (error) {
      const output = String((error as { stdout?: string }).stdout ?? error)
      // Map `.doc-examples/<doc>/<file>(line,col)` back to the markdown line, so the failure points at the doc.
      // tsc prints `\` separators on Windows; accept both.
      const mapped = output.replace(/\.doc-examples[/\\]([^/\\]+)[/\\]([^(\s]+)\((\d+),(\d+)\)/g, (_match, folder: string, rawFile: string, line: string) => {
        const file = rawFile.replaceAll('\\', '/')
        const doc = `${folder.replaceAll('__', '/')}.md`
        const block = byDoc.get(doc)?.find((candidate) => candidate.file === file)
        return block === undefined ? `${doc} ${file}:${line}` : `${doc}:${block.line + Number(line) - 1}`
      })
      assert.fail(`Documentation examples no longer type-check:\n${mapped}`)
    }
  })

  for (const [doc, blocks] of byDoc) {
    for (const block of blocks.filter((candidate) => candidate.code.includes("from 'node:test'"))) {
      it(`${doc}:${block.line} runs (${block.file})`, async () => {
        const folder = join(work, doc.replaceAll('/', '__').replace(/\.md$/, ''))
        const env = { ...process.env }
        delete env.NODE_TEST_CONTEXT
        try {
          const { stdout } = await run(process.execPath, ['--no-warnings', '--test', join(folder, block.file)], { cwd: root, env, timeout: 60_000 })
          assert.match(stdout, /ℹ fail 0/)
        } catch (error) {
          assert.fail(`${relative(root, join(root, doc))}:${block.line} failed:\n${String((error as { stdout?: string }).stdout ?? error)}`)
        }
      })
    }
  }
})
