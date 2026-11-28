/**
 * Language server for `.tpl.html` templates, speaking LSP 3.17 over stdio with no
 * dependencies (Content-Length framed JSON-RPC). Features:
 * - completion: `<x-` lists components from `<viewsDir>/components`, `@` lists directives;
 * - hover: a component shows its file and the props it reads, a directive its syntax;
 * - diagnostics: the real template compiler runs on every change; FCT_E109 errors become
 *   diagnostics on their line, and an unknown `<x-name>` is a warning;
 * - go to definition: `<x-card>`, `@include('a.b')` and `@layout('base')` open the file.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { Readable, Writable } from 'node:stream'
import { compileTemplate, TEMPLATE_EXTENSION } from '@factoria-js/template'

export interface LspOptions {
  /** Directory with the views. Default: `<workspace root>/resources/views`. */
  readonly viewsDir?: string
  readonly componentsDir?: string
}

const DIRECTIVES: Readonly<Record<string, string>> = {
  if: "@if(condition) … @elseif(other) … @else … @endif",
  elseif: '@elseif(condition)',
  else: '@else',
  endif: '@endif',
  each: '@each(item in items) … @endeach — `$loop.index`, `$loop.first`, `$loop.last` inside',
  endeach: '@endeach',
  layout: "@layout('base') — renders inside resources/views/base.tpl.html",
  section: "@section('name') … @endsection",
  endsection: '@endsection',
  yield: "@yield('name', 'default')",
  include: "@include('partials.nav', { key: value })",
  csrf: '@csrf — hidden _csrf input (needs @factoria-js/security)',
  vite: "@vite('resources/app.ts') — script and style tags from the Vite manifest",
  inertia: '@inertia — the Inertia root element',
}

interface Message {
  readonly jsonrpc: '2.0'
  readonly id?: number | string
  readonly method?: string
  readonly params?: Record<string, unknown>
}

interface Position {
  readonly line: number
  readonly character: number
}

/** Pure language features; the transport below only frames messages. */
export function createTemplateLanguageService(options: { readonly viewsDir: string; readonly componentsDir?: string }) {
  const componentsRoot = join(options.viewsDir, options.componentsDir ?? 'components')

  const components = (): { name: string; file: string }[] => {
    if (!existsSync(componentsRoot)) return []
    const out: { name: string; file: string }[] = []
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name)
        if (entry.isDirectory()) walk(path)
        else if (entry.name.endsWith(TEMPLATE_EXTENSION)) out.push({ name: relative(componentsRoot, path).slice(0, -TEMPLATE_EXTENSION.length).split(sep).join('.'), file: path })
      }
    }
    walk(componentsRoot)
    return out.toSorted((a, b) => a.name.localeCompare(b.name))
  }

  /** The props a component reads: `{{ title }}`, `@if(count)` … top-level identifiers. */
  const propsOf = (file: string): string[] => {
    const source = readFileSync(file, 'utf8')
    const names = new Set<string>()
    for (const match of source.matchAll(/\{\{\s*([A-Za-z_]\w*)|@(?:if|elseif|each)\(\s*(?:\w+\s+in\s+)?([A-Za-z_]\w*)/g)) {
      const name = match[1] ?? match[2]
      if (name !== undefined && !name.startsWith('$')) names.add(name)
    }
    return [...names].toSorted()
  }

  const lineAt = (text: string, line: number): string => text.split('\n')[line] ?? ''

  /** The word under the cursor and what kind of reference it is. */
  type Reference = { readonly kind: 'component' | 'view'; readonly name: string } | { readonly kind: 'directive'; readonly name: string }
  const referenceAt = (text: string, position: Position): Reference | undefined => {
    const line = lineAt(text, position.line)
    for (const match of line.matchAll(/<\/?x-([\w.-]+)/g)) {
      if (position.character >= match.index && position.character <= match.index + match[0].length) return { kind: 'component' as const, name: match[1]! }
    }
    for (const match of line.matchAll(/@(include|layout)\(\s*(['"])([\w.-]+)\2/g)) {
      if (position.character >= match.index && position.character <= match.index + match[0].length) return { kind: 'view', name: match[3]! }
    }
    for (const match of line.matchAll(/@(\w+)/g)) {
      if (position.character >= match.index && position.character <= match.index + match[0].length && match[1]! in DIRECTIVES) return { kind: 'directive', name: match[1]! }
    }
    return undefined
  }

  const fileOf = (reference: { kind: 'component' | 'view'; name: string }): string => join(reference.kind === 'component' ? componentsRoot : options.viewsDir, ...reference.name.split('.')) + TEMPLATE_EXTENSION

  return {
    components,

    complete(text: string, position: Position) {
      const before = lineAt(text, position.line).slice(0, position.character)
      const tag = /<x-([\w.-]*)$/.exec(before)
      if (tag !== null) {
        return components().map((component) => ({
          label: `x-${component.name}`,
          kind: 10,
          detail: relative(options.viewsDir, component.file),
          // Replace the typed `x-…` prefix with the full tag name.
          textEdit: { range: { start: { line: position.line, character: position.character - tag[1]!.length - 2 }, end: position }, newText: `x-${component.name}` },
        }))
      }
      const directive = /@(\w*)$/.exec(before)
      if (directive !== null) {
        return Object.entries(DIRECTIVES)
          .filter(([name]) => name.startsWith(directive[1]!))
          .map(([name, documentation]) => ({ label: `@${name}`, kind: 14, documentation, insertText: name }))
      }
      return []
    },

    hover(text: string, position: Position) {
      const reference = referenceAt(text, position)
      if (reference === undefined) return null
      if (reference.kind === 'directive') return { contents: { kind: 'markdown', value: `\`${DIRECTIVES[reference.name]!}\`` } }
      const file = fileOf(reference)
      if (!existsSync(file)) return { contents: { kind: 'markdown', value: `**${reference.name}**: no file at \`${relative(options.viewsDir, file)}\`` } }
      const props = reference.kind === 'component' ? propsOf(file) : []
      return { contents: { kind: 'markdown', value: `**${reference.kind === 'component' ? `<x-${reference.name}>` : reference.name}** — \`${relative(options.viewsDir, file)}\`${props.length === 0 ? '' : `\n\nprops: ${props.map((prop) => `\`${prop}\``).join(', ')}`}` } }
    },

    definition(text: string, position: Position) {
      const reference = referenceAt(text, position)
      if (reference === undefined || reference.kind === 'directive') return null
      const file = fileOf(reference)
      return existsSync(file) ? { uri: pathToFileURL(file).href, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } } } : null
    },

    diagnose(text: string, file: string) {
      const diagnostics: { range: { start: Position; end: Position }; severity: number; source: string; message: string; code?: string }[] = []
      try {
        compileTemplate(text, file)
      } catch (error) {
        const meta = (error as { meta?: { line?: number } }).meta
        const line = Math.max(0, (meta?.line ?? 1) - 1)
        const message = (error instanceof Error ? error.message : String(error)).replace(/^[^:]+\.tpl\.html:\d+: /, '')
        diagnostics.push({ range: { start: { line, character: 0 }, end: { line, character: lineAt(text, line).length } }, severity: 1, source: 'factoria-template', message, code: (error as { code?: string }).code })
      }
      const known = new Set(components().map((component) => component.name))
      text.split('\n').forEach((content, line) => {
        for (const match of content.matchAll(/<x-([\w.-]+)/g)) {
          if (match[1]!.startsWith('slot:') || known.has(match[1]!)) continue
          diagnostics.push({ range: { start: { line, character: match.index + 1 }, end: { line, character: match.index + match[0].length } }, severity: 2, source: 'factoria-template', message: `Unknown component <x-${match[1]}>: no ${relative(options.viewsDir, fileOf({ kind: 'component', name: match[1]! }))}` })
        }
      })
      return diagnostics
    },
  }
}

/** Reads Content-Length framed messages. */
async function* frames(input: Readable): AsyncGenerator<Message> {
  let buffer = Buffer.alloc(0)
  for await (const chunk of input) {
    buffer = Buffer.concat([buffer, chunk as Buffer])
    for (;;) {
      const headerEnd = buffer.indexOf('\r\n\r\n')
      if (headerEnd < 0) break
      const length = Number(/content-length:\s*(\d+)/i.exec(buffer.subarray(0, headerEnd).toString())?.[1])
      if (!Number.isFinite(length) || buffer.length < headerEnd + 4 + length) break
      const body = buffer.subarray(headerEnd + 4, headerEnd + 4 + length).toString('utf8')
      buffer = buffer.subarray(headerEnd + 4 + length)
      yield JSON.parse(body) as Message
    }
  }
}

/** Serves LSP on the given streams (stdio by default) until `exit`. */
export async function serveLanguageServer(options: LspOptions & { readonly input?: Readable; readonly output?: Writable } = {}): Promise<void> {
  const output = options.output ?? process.stdout
  const send = (message: object): void => {
    const body = JSON.stringify({ jsonrpc: '2.0', ...message })
    output.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
  }
  const documents = new Map<string, string>()
  let service: ReturnType<typeof createTemplateLanguageService> | undefined
  const publish = (uri: string): void => {
    if (service === undefined) return
    const text = documents.get(uri) ?? ''
    send({ method: 'textDocument/publishDiagnostics', params: { uri, diagnostics: service.diagnose(text, uri.startsWith('file:') ? fileURLToPath(uri) : uri) } })
  }

  for await (const message of frames(options.input ?? process.stdin)) {
    const params = message.params ?? {}
    const doc = params.textDocument as { uri: string; text?: string } | undefined
    const position = params.position as Position | undefined
    switch (message.method) {
      case 'initialize': {
        const rootUri = (params.rootUri as string | null) ?? null
        const root = rootUri === null ? process.cwd() : fileURLToPath(rootUri)
        service = createTemplateLanguageService({ viewsDir: options.viewsDir ?? join(root, 'resources', 'views'), ...(options.componentsDir === undefined ? {} : { componentsDir: options.componentsDir }) })
        send({ id: message.id, result: { capabilities: { textDocumentSync: 1, completionProvider: { triggerCharacters: ['-', '@'] }, hoverProvider: true, definitionProvider: true }, serverInfo: { name: 'factoria-lsp', version: '1.0.0' } } })
        break
      }
      case 'textDocument/didOpen':
        documents.set(doc!.uri, doc!.text ?? '')
        publish(doc!.uri)
        break
      case 'textDocument/didChange': {
        const changes = params.contentChanges as { text: string }[]
        documents.set(doc!.uri, changes.at(-1)?.text ?? '')
        publish(doc!.uri)
        break
      }
      case 'textDocument/didClose':
        documents.delete(doc!.uri)
        break
      case 'textDocument/completion':
        send({ id: message.id, result: { isIncomplete: false, items: service?.complete(documents.get(doc!.uri) ?? '', position!) ?? [] } })
        break
      case 'textDocument/hover':
        send({ id: message.id, result: service?.hover(documents.get(doc!.uri) ?? '', position!) ?? null })
        break
      case 'textDocument/definition':
        send({ id: message.id, result: service?.definition(documents.get(doc!.uri) ?? '', position!) ?? null })
        break
      case 'shutdown':
        send({ id: message.id, result: null })
        break
      case 'exit':
        return
      default:
        if (message.id !== undefined && message.method !== undefined) send({ id: message.id, error: { code: -32601, message: `Method not found: ${message.method}` } })
    }
  }
}
