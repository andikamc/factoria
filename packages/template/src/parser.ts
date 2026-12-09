/**
 * Parser of `.tpl.html` templates: tokens → a tree of nodes. Directive pairs (`@if`/`@endif`,
 * `@each`/`@endeach`, `@section`/`@endsection`, `<x-card>`/`</x-card>`) are matched here, and every
 * expression is parsed (and checked against the safe subset) with the line it appears on.
 */
import { ExprError, isBlockedName, parseEachClause, parseExpression, parseExpressionList } from './expression.ts'
import type { Expr } from './expression.ts'
import { TemplateSyntaxError, tokenize } from './lexer.ts'
import type { Token } from './lexer.ts'

/** One node of a parsed template: literal text, an output, a directive (`if`, `each`, `section`, …) or a component. */
export type Node =
  | { readonly type: 'text'; readonly value: string }
  | { readonly type: 'output'; readonly raw: boolean; readonly expr: Expr; readonly line: number }
  | { readonly type: 'if'; readonly branches: readonly { readonly test: Expr; readonly body: readonly Node[]; readonly line: number }[]; readonly otherwise: readonly Node[] | undefined }
  | { readonly type: 'each'; readonly item: string; readonly list: Expr; readonly body: readonly Node[]; readonly empty: readonly Node[] | undefined; readonly line: number }
  | { readonly type: 'section'; readonly name: string; readonly body: readonly Node[]; readonly line: number }
  | { readonly type: 'yield'; readonly name: string; readonly fallback: Expr | undefined; readonly line: number }
  | { readonly type: 'include'; readonly name: Expr; readonly data: Expr | undefined; readonly line: number }
  | { readonly type: 'component'; readonly name: string; readonly props: readonly { readonly key: string; readonly value: Expr }[]; readonly body: readonly Node[]; readonly slots: readonly { readonly name: string; readonly body: readonly Node[] }[]; readonly line: number }
  | { readonly type: 'fragment'; readonly name: string; readonly inline: boolean; readonly body: readonly Node[]; readonly line: number }
  | { readonly type: 'renderFragment'; readonly name: string; readonly data: Expr | undefined; readonly line: number }
  | { readonly type: 'csrf'; readonly line: number }
  | { readonly type: 'cspNonce'; readonly line: number }
  | { readonly type: 'formTrap'; readonly line: number }
  | { readonly type: 'vite'; readonly entries: readonly Expr[]; readonly line: number }
  | { readonly type: 'json'; readonly expr: Expr; readonly line: number }
  | { readonly type: 'inertia'; readonly line: number }
  | { readonly type: 'inertiaHead'; readonly line: number }

/** A parsed `.tpl.html` file: the name of its `@layout` (if any) and its top-level nodes. */
export interface Template {
  readonly layout: string | undefined
  readonly body: readonly Node[]
}

const MAX_NESTING = 100

/** Names of `@fragment`s: they are also the part after `#` in `render('view#name')`. */
export const FRAGMENT_NAME = /^[A-Za-z][A-Za-z0-9_-]*$/

function kebabToCamel(name: string): string {
  return name.replace(/-([a-z0-9])/g, (_, c: string) => c.toUpperCase())
}

class TemplateParser {
  readonly #tokens: readonly Token[]
  #index = 0
  #depth = 0
  readonly #fragments = new Set<string>()
  layout: string | undefined

  constructor(source: string) {
    this.#tokens = tokenize(source)
  }

  /** Parses nodes until a token that `stop` accepts (left unconsumed) or the end. */
  parseBody(stop: (token: Token) => boolean): Node[] {
    if (++this.#depth > MAX_NESTING) throw new TemplateSyntaxError('Template is nested too deeply', this.#tokens[this.#index]?.line ?? 1)
    const nodes: Node[] = []
    while (this.#index < this.#tokens.length) {
      const token = this.#tokens[this.#index]!
      if (stop(token)) break
      this.#index++
      nodes.push(...this.#node(token))
    }
    this.#depth--
    return nodes
  }

  atEnd(): boolean {
    return this.#index >= this.#tokens.length
  }

  next(): Token | undefined {
    return this.#tokens[this.#index++]
  }

  peek(): Token | undefined {
    return this.#tokens[this.#index]
  }

  #expr(source: string, line: number): Expr {
    try {
      return parseExpression(source)
    } catch (error) {
      throw asSyntaxError(error, line)
    }
  }

  #args(token: Token & { readonly type: 'directive' }): Expr[] {
    try {
      return parseExpressionList(token.args ?? '')
    } catch (error) {
      throw asSyntaxError(error, token.line)
    }
  }

  /** A string literal argument (names of layouts, sections and yields). */
  #literal(token: Token & { readonly type: 'directive' }, index = 0): string {
    const arg = this.#args(token)[index]
    if (arg === undefined || arg.t !== 'lit' || typeof arg.v !== 'string') {
      throw new TemplateSyntaxError(`@${token.name} needs a quoted name, as in @${token.name}('name')`, token.line)
    }
    return arg.v
  }

  #node(token: Token): Node[] {
    switch (token.type) {
      case 'text':
        return [{ type: 'text', value: token.value }]
      case 'output':
        return [{ type: 'output', raw: token.raw, expr: this.#expr(token.code, token.line), line: token.line }]
      case 'close':
        throw new TemplateSyntaxError(`Unexpected closing tag </${token.tag}>`, token.line)
      case 'open':
        return [this.#component(token)]
      case 'directive':
        return this.#directive(token)
    }
  }

  #directive(token: Token & { readonly type: 'directive' }): Node[] {
    const { name, line } = token
    switch (name) {
      case 'if':
        return [this.#if(token)]
      case 'each':
        return [this.#each(token)]
      case 'layout': {
        if (this.layout !== undefined) throw new TemplateSyntaxError('A template can have only one @layout', line)
        if (this.#depth > 1) throw new TemplateSyntaxError('@layout must be at the top level of the template', line)
        this.layout = this.#literal(token)
        return []
      }
      case 'section': {
        const sectionName = this.#literal(token)
        const body = this.parseBody((t) => t.type === 'directive' && t.name === 'endsection')
        this.#expectEnd('endsection', `@section('${sectionName}')`, line)
        return [{ type: 'section', name: sectionName, body, line }]
      }
      case 'yield': {
        const args = this.#args(token)
        const first = args[0]
        if (first === undefined || first.t !== 'lit' || typeof first.v !== 'string' || args.length > 2) {
          throw new TemplateSyntaxError("@yield needs a quoted name and an optional default, as in @yield('title', 'Home')", line)
        }
        return [{ type: 'yield', name: first.v, fallback: args[1], line }]
      }
      case 'include': {
        const args = this.#args(token)
        if (args[0] === undefined || args.length > 2) throw new TemplateSyntaxError("@include needs a name and optional data, as in @include('partial', { a: 1 })", line)
        return [{ type: 'include', name: args[0], data: args[1], line }]
      }
      case 'fragment': {
        const args = this.#args(token)
        const first = args[0]
        const second = args[1]
        if (first === undefined || first.t !== 'lit' || typeof first.v !== 'string' || args.length > 2 || (second !== undefined && (second.t !== 'lit' || second.v !== false))) {
          throw new TemplateSyntaxError("@fragment needs a quoted name and an optional false, as in @fragment('rows') or @fragment('rows', false)", line)
        }
        if (!FRAGMENT_NAME.test(first.v)) throw new TemplateSyntaxError(`Invalid fragment name "${first.v}"`, line)
        if (this.#depth > 1) throw new TemplateSyntaxError('@fragment must be at the top level of the template', line)
        if (this.#fragments.has(first.v)) throw new TemplateSyntaxError(`A template can define the fragment "${first.v}" only once`, line)
        this.#fragments.add(first.v)
        const body = this.parseBody((t) => t.type === 'directive' && t.name === 'endfragment')
        this.#expectEnd('endfragment', `@fragment('${first.v}')`, line)
        return [{ type: 'fragment', name: first.v, inline: second === undefined, body, line }]
      }
      case 'renderFragment': {
        const args = this.#args(token)
        const first = args[0]
        if (first === undefined || first.t !== 'lit' || typeof first.v !== 'string' || args.length > 2) {
          throw new TemplateSyntaxError("@renderFragment needs a quoted name and optional data, as in @renderFragment('row', { user })", line)
        }
        return [{ type: 'renderFragment', name: first.v, data: args[1], line }]
      }
      case 'cspNonce':
        return [{ type: 'cspNonce', line }]
      case 'csrf':
        return [{ type: 'csrf', line }]
      case 'formTrap':
        return [{ type: 'formTrap', line }]
      case 'vite':
        return [{ type: 'vite', entries: this.#args(token), line }]
      case 'json': {
        const args = this.#args(token)
        if (args.length !== 1) throw new TemplateSyntaxError('@json needs one expression, as in @json(data)', line)
        return [{ type: 'json', expr: args[0]!, line }]
      }
      case 'inertia':
        return [{ type: 'inertia', line }]
      case 'inertiaHead':
        return [{ type: 'inertiaHead', line }]
      case 'endfragment':
        throw new TemplateSyntaxError('Unexpected @endfragment without a matching @fragment', line)
      case 'elseif':
      case 'else':
      case 'endif':
      case 'empty':
      case 'endeach':
      case 'endsection':
        throw new TemplateSyntaxError(`Unexpected @${name} without a matching ${name === 'endsection' ? '@section' : name.includes('each') || name === 'empty' ? '@each' : '@if'}`, line)
      default:
        throw new TemplateSyntaxError(`Unknown directive @${name}`, line)
    }
  }

  #expectEnd(name: string, opener: string, line: number): void {
    const token = this.next()
    if (token === undefined || token.type !== 'directive' || token.name !== name) {
      throw new TemplateSyntaxError(`${opener} is not closed: missing @${name}`, line)
    }
  }

  #if(opener: Token & { readonly type: 'directive' }): Node {
    const branches: { test: Expr; body: Node[]; line: number }[] = []
    let otherwise: Node[] | undefined
    let current: Token & { readonly type: 'directive' } = opener
    for (;;) {
      if (current.name === 'else') {
        otherwise = this.parseBody((t) => t.type === 'directive' && t.name === 'endif')
        this.#expectEnd('endif', '@if', opener.line)
        break
      }
      const test = this.#expr(current.args ?? '', current.line)
      const body = this.parseBody((t) => t.type === 'directive' && (t.name === 'elseif' || t.name === 'else' || t.name === 'endif'))
      branches.push({ test, body, line: current.line })
      const following = this.next()
      if (following === undefined || following.type !== 'directive') throw new TemplateSyntaxError('@if is not closed: missing @endif', opener.line)
      if (following.name === 'endif') break
      current = following
    }
    return { type: 'if', branches, otherwise }
  }

  #each(opener: Token & { readonly type: 'directive' }): Node {
    let clause: { item: string; list: Expr }
    try {
      clause = parseEachClause(opener.args ?? '')
    } catch (error) {
      throw asSyntaxError(error, opener.line)
    }
    const body = this.parseBody((t) => t.type === 'directive' && (t.name === 'empty' || t.name === 'endeach'))
    let empty: Node[] | undefined
    const stop = this.next()
    if (stop === undefined || stop.type !== 'directive') throw new TemplateSyntaxError('@each is not closed: missing @endeach', opener.line)
    if (stop.name === 'empty') {
      empty = this.parseBody((t) => t.type === 'directive' && t.name === 'endeach')
      this.#expectEnd('endeach', '@each', opener.line)
    }
    return { type: 'each', item: clause.item, list: clause.list, body, empty, line: opener.line }
  }

  #component(open: Token & { readonly type: 'open' }): Node {
    if (open.tag.startsWith('x-slot:') || open.tag === 'x-slot') {
      throw new TemplateSyntaxError(`<${open.tag}> is only allowed directly inside an <x-…> component`, open.line)
    }
    const name = open.tag.slice(2)
    const props: { key: string; value: Expr }[] = []
    for (const attr of open.attrs) {
      const key = kebabToCamel(attr.name)
      if (isBlockedName(key)) throw new TemplateSyntaxError(`"${attr.name}" is not allowed as a component attribute`, open.line)
      if (attr.value === true) props.push({ key, value: { t: 'lit', v: true } })
      else if (attr.dynamic) props.push({ key, value: this.#expr(attr.value, open.line) })
      else props.push({ key, value: { t: 'lit', v: attr.value } })
    }
    if (open.selfClosing) return { type: 'component', name, props, body: [], slots: [], line: open.line }

    const slots: { name: string; body: Node[] }[] = []
    const body: Node[] = []
    for (;;) {
      const part = this.parseBody((t) => t.type === 'close' || (t.type === 'open' && t.tag.startsWith('x-slot:')))
      body.push(...part)
      const token = this.next()
      if (token === undefined) throw new TemplateSyntaxError(`<${open.tag}> is not closed: missing </${open.tag}>`, open.line)
      if (token.type === 'close') {
        if (token.tag !== open.tag) throw new TemplateSyntaxError(`Expected </${open.tag}> but found </${token.tag}>`, token.line)
        break
      }
      if (token.type !== 'open') continue
      const slotName = kebabToCamel(token.tag.slice('x-slot:'.length))
      if (isBlockedName(slotName)) throw new TemplateSyntaxError(`"${slotName}" is not allowed as a slot name`, token.line)
      if (token.selfClosing) {
        slots.push({ name: slotName, body: [] })
        continue
      }
      const slotBody = this.parseBody((t) => t.type === 'close')
      const close = this.next()
      if (close === undefined || close.type !== 'close' || close.tag !== token.tag) {
        throw new TemplateSyntaxError(`<${token.tag}> is not closed: missing </${token.tag}>`, token.line)
      }
      slots.push({ name: slotName, body: slotBody })
    }
    return { type: 'component', name, props, body, slots, line: open.line }
  }
}

function asSyntaxError(error: unknown, line: number): Error {
  if (error instanceof ExprError) return new TemplateSyntaxError(error.message, line)
  return error as Error
}

/** Parses a template source. Throws {@link TemplateSyntaxError} with the offending line. */
export function parseTemplate(source: string): Template {
  const parser = new TemplateParser(source)
  const body = parser.parseBody(() => false)
  const leftover = parser.peek()
  if (leftover !== undefined) throw new TemplateSyntaxError('Unexpected token', leftover.line)
  return { layout: parser.layout, body }
}
