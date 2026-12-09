/**
 * `fct docs --llms`: the docs index as an `llms.txt` file (https://llmstxt.org), so an agent can read the
 * framework's docs from one file, offline. It is built from the same index as `fct docs`, in a fixed order
 * and with no timestamps, so the file is the same on every run and can be committed and diffed.
 */
import { existsSync, readFileSync } from '@factoria-js/support/fs'
import { basename, isAbsolute, join, relative, sep } from 'node:path'
import { installedPackages } from './index.ts'
import type { DocEntry, DocsIndex, ErrorCodeLike } from './index.ts'

export interface LlmsOptions {
  /** The project root: the installed packages are read from here, and its package.json names the file's H1. */
  readonly root: string
  /** The folder the file is written to. Links are relative to it, so they resolve from the file's own location. */
  readonly outputDir: string
  /** The docs index of `root` (`buildDocsIndex`). */
  readonly index: DocsIndex
  /** The framework's error registry (`ERROR_CODES`), for the error code table of the full file. */
  readonly errors: Readonly<Record<string, ErrorCodeLike>>
  /** Write the full text of the guides, each package README and the error codes, not only links. */
  readonly full?: boolean
}

const SUMMARY = 'The framework docs of the @factoria-js packages installed in this project, for the versions it runs. Search them with `fct docs`.'

/** Whitespace collapsed, so a description or a table cell stays on one line. */
const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim()

/** The first line of prose in a section (not code, a table or HTML), shortened for a list note. */
function firstLine(text: string): string {
  const line = text
    .split('\n')
    .map((part) => part.trim())
    .find((part) => part !== '' && !/^(```|\||<)/.test(part)) ?? ''
  return line.length > 160 ? `${line.slice(0, 160)}…` : line
}

const note = (text: string): string => (text === '' ? '' : `: ${text}`)

/** One item of a file list: `- [title](link): note`. */
const listItem = (title: string, link: string, text: string): string => `- [${title}](${link})${note(text)}`

const cell = (text: string): string => oneLine(text).replace(/\|/g, '\\|')

function projectName(root: string): string {
  try {
    const name = (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { name?: unknown }).name
    if (typeof name === 'string' && name !== '') return name
  } catch {
    // No readable package.json: the folder name stands in.
  }
  return basename(root)
}

function packageDescription(dir: string): string {
  try {
    const description = (JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { description?: unknown }).description
    return typeof description === 'string' ? oneLine(description) : ''
  } catch {
    return ''
  }
}

/** The guides grouped by file: a page is the sections of one guide, in the order the index holds them. */
function guidePages(index: DocsIndex): { readonly title: string; readonly source: string; readonly sections: readonly DocEntry[] }[] {
  const pages = new Map<string, DocEntry[]>()
  for (const entry of index.entries) {
    // Guide ids are `<section>/<page>#<key>`; a package README's section ids start with its package name.
    if (entry.kind !== 'guide' || entry.id.startsWith('@')) continue
    const page = entry.id.slice(0, entry.id.indexOf('#'))
    pages.set(page, [...(pages.get(page) ?? []), entry])
  }
  return [...pages.values()].map((sections) => ({ title: sections[0]!.title.split(' › ')[0]!, source: sections[0]!.source, sections }))
}

/** The `llms.txt` text for the project's docs; with `full`, the `llms-full.txt` text that carries the docs themselves. */
export function buildLlmsTxt(options: LlmsOptions): string {
  const { root, outputDir, index, errors, full = false } = options
  const linkTo = (path: string): string => relative(outputDir, path).split(sep).join('/')
  const absolute = (source: string): string => (isAbsolute(source) ? source : join(root, source))
  const pages = guidePages(index)
  const packages = installedPackages(root)
  const head = [`# ${projectName(root)}`, '', `> ${SUMMARY}`, '']

  if (!full) {
    return [
      ...head,
      '## Guides',
      '',
      ...pages.map((page) => listItem(page.title, linkTo(absolute(page.source)), firstLine(page.sections[0]!.text))),
      '',
      '## Installed packages',
      '',
      ...packages.map((pkg) => {
        const readme = join(pkg.dir, 'README.md')
        return listItem(pkg.name, linkTo(existsSync(readme) ? readme : join(pkg.dir, 'package.json')), packageDescription(pkg.dir))
      }),
      '',
    ].join('\n')
  }

  const out = [...head, '## Guides', '']
  for (const page of pages) {
    out.push(`### ${page.title}`, '')
    for (const section of page.sections) {
      if (section.title !== page.title) out.push(`#### ${section.title.slice(page.title.length + ' › '.length)}`, '')
      out.push(section.text, '')
    }
  }
  out.push('## Installed packages', '')
  for (const pkg of packages) {
    out.push(`### ${pkg.name} ${pkg.version}`, '')
    for (const section of index.entries) {
      if (section.kind !== 'guide' || !section.id.startsWith(`${pkg.name}#`)) continue
      if (section.title !== 'Overview') out.push(`#### ${section.title}`, '')
      out.push(section.text, '')
    }
  }
  out.push('## Error codes', '', '| Code | Title | Fix |', '| --- | --- | --- |')
  for (const code of Object.keys(errors).toSorted()) out.push(`| ${code} | ${cell(errors[code]!.title)} | ${cell(errors[code]!.fix)} |`)
  return `${out.join('\n')}\n`
}
