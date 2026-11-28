/**
 * The safe expression subset of `@factoria-js/template`: identifiers, member access, calls, literals,
 * operators and the ternary. An expression is parsed into a small tree and printed as JavaScript that
 * reads only from the frozen `d` scope and the template's own loop variables; nothing is evaluated here.
 */

export type Expr =
  | { readonly t: 'lit'; readonly v: string | number | boolean | null | undefined }
  | { readonly t: 'id'; readonly name: string }
  | { readonly t: 'member'; readonly obj: Expr; readonly prop: string; readonly opt: boolean }
  | { readonly t: 'index'; readonly obj: Expr; readonly index: Expr; readonly opt: boolean }
  | { readonly t: 'call'; readonly callee: Expr; readonly args: readonly Expr[]; readonly opt: boolean }
  | { readonly t: 'unary'; readonly op: string; readonly arg: Expr }
  | { readonly t: 'bin'; readonly op: string; readonly l: Expr; readonly r: Expr }
  | { readonly t: 'cond'; readonly test: Expr; readonly yes: Expr; readonly no: Expr }
  | { readonly t: 'array'; readonly items: readonly Expr[] }
  | { readonly t: 'object'; readonly props: readonly { readonly key: string; readonly value: Expr }[] }

/** Thrown for any expression the subset does not allow; `offset` is a position in the expression text. */
export class ExprError extends Error {
  readonly offset: number
  constructor(message: string, offset: number) {
    super(message)
    this.name = 'ExprError'
    this.offset = offset
  }
}

/** Member names that reach the prototype chain or the `Function` constructor. */
export function isBlockedName(name: string): boolean {
  return name === 'constructor' || name === 'prototype' || name.startsWith('__')
}

type Token =
  | { readonly k: 'num'; readonly v: number; readonly pos: number }
  | { readonly k: 'str'; readonly v: string; readonly pos: number }
  | { readonly k: 'id'; readonly v: string; readonly pos: number }
  | { readonly k: 'p'; readonly v: string; readonly pos: number }
  | { readonly k: 'eof'; readonly v: ''; readonly pos: number }

const PUNCTUATORS = ['===', '!==', '==', '!=', '<=', '>=', '&&', '||', '??', '?.', '+', '-', '*', '/', '%', '<', '>', '!', '?', ':', '(', ')', '[', ']', '{', '}', ',', '.']
const ID_START = /[A-Za-z_$]/
const ID_PART = /[\w$]/
const SIMPLE_ESCAPES: Readonly<Record<string, string>> = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', '0': '\0' }

function tokenize(source: string): Token[] {
  const tokens: Token[] = []
  let i = 0
  while (i < source.length) {
    const c = source[i]!
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') {
      i++
      continue
    }
    if ((c >= '0' && c <= '9') || (c === '.' && source[i + 1] !== undefined && source[i + 1]! >= '0' && source[i + 1]! <= '9')) {
      const match = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(source.slice(i))!
      tokens.push({ k: 'num', v: Number(match[0]), pos: i })
      i += match[0].length
      if (i < source.length && ID_PART.test(source[i]!)) throw new ExprError(`Unexpected character "${source[i]}" after a number`, i)
      continue
    }
    if (ID_START.test(c)) {
      let end = i + 1
      while (end < source.length && ID_PART.test(source[end]!)) end++
      tokens.push({ k: 'id', v: source.slice(i, end), pos: i })
      i = end
      continue
    }
    if (c === '"' || c === "'") {
      const start = i
      let value = ''
      i++
      for (;;) {
        if (i >= source.length) throw new ExprError('Unterminated string', start)
        const ch = source[i]!
        if (ch === c) break
        if (ch === '\n') throw new ExprError('Unterminated string', start)
        if (ch !== '\\') {
          value += ch
          i++
          continue
        }
        const esc = source[i + 1]
        if (esc === undefined) throw new ExprError('Unterminated string', start)
        if (esc === 'x' || esc === 'u') {
          const braced = esc === 'u' && source[i + 2] === '{'
          const match = braced ? /^\{([0-9a-fA-F]{1,6})\}/.exec(source.slice(i + 2)) : new RegExp(`^([0-9a-fA-F]{${esc === 'x' ? 2 : 4}})`).exec(source.slice(i + 2))
          if (match === null) throw new ExprError(`Invalid \\${esc} escape`, i)
          const code = Number.parseInt(match[1]!, 16)
          if (code > 0x10ffff) throw new ExprError(`Invalid \\${esc} escape`, i)
          value += String.fromCodePoint(code)
          i += 2 + match[0].length
          continue
        }
        value += Object.hasOwn(SIMPLE_ESCAPES, esc) ? SIMPLE_ESCAPES[esc]! : esc
        i += 2
      }
      tokens.push({ k: 'str', v: value, pos: start })
      i++
      continue
    }
    const punct = PUNCTUATORS.find((p) => source.startsWith(p, i))
    if (punct === undefined) throw new ExprError(`Unexpected character "${c}"`, i)
    // `a?.5:1` is a ternary, not an optional chain.
    if (punct === '?.' && source[i + 2] !== undefined && source[i + 2]! >= '0' && source[i + 2]! <= '9') {
      tokens.push({ k: 'p', v: '?', pos: i })
      i++
      continue
    }
    tokens.push({ k: 'p', v: punct, pos: i })
    i += punct.length
  }
  tokens.push({ k: 'eof', v: '', pos: source.length })
  return tokens
}

const BINARY_PRECEDENCE: Readonly<Record<string, number>> = {
  '??': 1,
  '||': 2,
  '&&': 3,
  '==': 4,
  '!=': 4,
  '===': 4,
  '!==': 4,
  '<': 5,
  '>': 5,
  '<=': 5,
  '>=': 5,
  '+': 6,
  '-': 6,
  '*': 7,
  '/': 7,
  '%': 7,
}

const MAX_DEPTH = 64

class Parser {
  readonly #tokens: readonly Token[]
  #index = 0
  #depth = 0

  constructor(source: string) {
    this.#tokens = tokenize(source)
  }

  get #current(): Token {
    return this.#tokens[this.#index]!
  }

  #is(value: string): boolean {
    const token = this.#current
    return token.k === 'p' && token.v === value
  }

  #eat(value: string): boolean {
    if (!this.#is(value)) return false
    this.#index++
    return true
  }

  #expect(value: string): void {
    if (!this.#eat(value)) throw new ExprError(`Expected "${value}" but found ${describe(this.#current)}`, this.#current.pos)
  }

  /** The whole input must be one expression. */
  parseAll(): Expr {
    const expr = this.parseExpression()
    if (this.#current.k !== 'eof') throw new ExprError(`Unexpected ${describe(this.#current)}`, this.#current.pos)
    return expr
  }

  /** Comma-separated expressions up to the end of the input (directive arguments). */
  parseList(): Expr[] {
    const items: Expr[] = []
    if (this.#atEnd()) return items
    for (;;) {
      items.push(this.parseExpression())
      if (this.#atEnd()) return items
      this.#expect(',')
      if (this.#atEnd()) return items
    }
  }

  #atEnd(): boolean {
    return this.#current.k === 'eof'
  }

  /** `item in list` of `@each`. */
  parseEach(): { readonly item: string; readonly list: Expr } {
    const first = this.#current
    if (first.k !== 'id') throw new ExprError('Expected a loop variable name, as in "item in items"', first.pos)
    if (isBlockedName(first.v)) throw new ExprError(`"${first.v}" is not allowed as a name`, first.pos)
    this.#index++
    const word = this.#current
    if (word.k !== 'id' || word.v !== 'in') throw new ExprError('Expected "in" after the loop variable, as in "item in items"', word.pos)
    this.#index++
    return { item: first.v, list: this.parseAll() }
  }

  parseExpression(): Expr {
    if (++this.#depth > MAX_DEPTH) throw new ExprError('Expression is nested too deeply', this.#current.pos)
    try {
      const test = this.#binary(1)
      if (!this.#eat('?')) return test
      const yes = this.parseExpression()
      this.#expect(':')
      const no = this.parseExpression()
      return { t: 'cond', test, yes, no }
    } finally {
      this.#depth--
    }
  }

  #binary(minPrecedence: number): Expr {
    let left = this.#unary()
    for (;;) {
      const token = this.#current
      const op = token.k === 'p' ? token.v : ''
      const precedence = Object.hasOwn(BINARY_PRECEDENCE, op) ? BINARY_PRECEDENCE[op]! : 0
      if (precedence === 0 || precedence < minPrecedence) return left
      this.#index++
      left = { t: 'bin', op, l: left, r: this.#binary(precedence + 1) }
    }
  }

  #unary(): Expr {
    const token = this.#current
    if (token.k === 'p' && (token.v === '!' || token.v === '-' || token.v === '+')) {
      if (++this.#depth > MAX_DEPTH) throw new ExprError('Expression is nested too deeply', token.pos)
      this.#index++
      try {
        return { t: 'unary', op: token.v, arg: this.#unary() }
      } finally {
        this.#depth--
      }
    }
    return this.#postfix()
  }

  #postfix(): Expr {
    let expr = this.#primary()
    for (;;) {
      if (this.#eat('.')) {
        expr = { t: 'member', obj: expr, prop: this.#memberName(), opt: false }
      } else if (this.#is('?.')) {
        this.#index++
        if (this.#eat('[')) {
          expr = { t: 'index', obj: expr, index: this.#closeIndex(), opt: true }
        } else if (this.#eat('(')) {
          expr = { t: 'call', callee: expr, args: this.#args(), opt: true }
        } else {
          expr = { t: 'member', obj: expr, prop: this.#memberName(), opt: true }
        }
      } else if (this.#eat('[')) {
        expr = { t: 'index', obj: expr, index: this.#closeIndex(), opt: false }
      } else if (this.#eat('(')) {
        expr = { t: 'call', callee: expr, args: this.#args(), opt: false }
      } else {
        return expr
      }
    }
  }

  #memberName(): string {
    const token = this.#current
    if (token.k !== 'id') throw new ExprError(`Expected a property name but found ${describe(token)}`, token.pos)
    if (isBlockedName(token.v)) throw new ExprError(`Access to "${token.v}" is not allowed in templates`, token.pos)
    this.#index++
    return token.v
  }

  #closeIndex(): Expr {
    const index = this.parseExpression()
    this.#expect(']')
    return index
  }

  #args(): Expr[] {
    const args: Expr[] = []
    if (this.#eat(')')) return args
    for (;;) {
      args.push(this.parseExpression())
      if (this.#eat(')')) return args
      this.#expect(',')
      if (this.#eat(')')) return args
    }
  }

  #primary(): Expr {
    const token = this.#current
    switch (token.k) {
      case 'num':
      case 'str':
        this.#index++
        return { t: 'lit', v: token.v }
      case 'id': {
        this.#index++
        if (token.v === 'true') return { t: 'lit', v: true }
        if (token.v === 'false') return { t: 'lit', v: false }
        if (token.v === 'null') return { t: 'lit', v: null }
        if (token.v === 'undefined') return { t: 'lit', v: undefined }
        if (isBlockedName(token.v)) throw new ExprError(`Access to "${token.v}" is not allowed in templates`, token.pos)
        return { t: 'id', name: token.v }
      }
      case 'p':
        if (token.v === '(') {
          this.#index++
          const inner = this.parseExpression()
          this.#expect(')')
          return inner
        }
        if (token.v === '[') {
          this.#index++
          const items: Expr[] = []
          while (!this.#eat(']')) {
            items.push(this.parseExpression())
            if (!this.#is(']')) this.#expect(',')
          }
          return { t: 'array', items }
        }
        if (token.v === '{') {
          this.#index++
          return this.#object()
        }
        throw new ExprError(`Unexpected ${describe(token)}`, token.pos)
      case 'eof':
        throw new ExprError('Unexpected end of expression', token.pos)
    }
  }

  #object(): Expr {
    const props: { key: string; value: Expr }[] = []
    while (!this.#eat('}')) {
      const keyToken = this.#current
      if (keyToken.k !== 'id' && keyToken.k !== 'str') throw new ExprError(`Expected an object key but found ${describe(keyToken)}`, keyToken.pos)
      if (isBlockedName(keyToken.v)) throw new ExprError(`"${keyToken.v}" is not allowed as an object key`, keyToken.pos)
      this.#index++
      const key = keyToken.v
      if (this.#eat(':')) {
        props.push({ key, value: this.parseExpression() })
      } else if (keyToken.k === 'id') {
        props.push({ key, value: { t: 'id', name: key } })
      } else {
        throw new ExprError('Expected ":" after an object key', this.#current.pos)
      }
      if (!this.#is('}')) this.#expect(',')
    }
    return { t: 'object', props }
  }
}

function describe(token: Token): string {
  return token.k === 'eof' ? 'the end of the expression' : `"${token.k === 'str' ? JSON.stringify(token.v) : String(token.v)}"`
}

/** Parses one expression. Throws {@link ExprError}. */
export function parseExpression(source: string): Expr {
  return new Parser(source).parseAll()
}

/** Parses `a, b, c` (directive arguments). Throws {@link ExprError}. */
export function parseExpressionList(source: string): Expr[] {
  return new Parser(source).parseList()
}

/** Parses `item in list` (`@each`). Throws {@link ExprError}. */
export function parseEachClause(source: string): { readonly item: string; readonly list: Expr } {
  return new Parser(source).parseEach()
}

function label(expr: Expr): string {
  switch (expr.t) {
    case 'id':
      return expr.name
    case 'member':
      return `${label(expr.obj)}.${expr.prop}`
    case 'index':
      return `${label(expr.obj)}[…]`
    case 'call':
      return `${label(expr.callee)}(…)`
    default:
      return 'expression'
  }
}

/**
 * Prints the expression as JavaScript. `locals` maps the template variables in scope (loop items, `$loop`) to their JS variable;
 * every other identifier is read from the frozen `d` scope. Member access goes through `r.p`, which
 * refuses `constructor`, `prototype` and `__*` keys at run time too (computed keys).
 */
export function generate(expr: Expr, locals: ReadonlyMap<string, string>): string {
  switch (expr.t) {
    case 'lit':
      if (expr.v === undefined) return 'undefined'
      return typeof expr.v === 'string' ? JSON.stringify(expr.v) : String(expr.v)
    case 'id':
      return locals.get(expr.name) ?? `d[${JSON.stringify(expr.name)}]`
    case 'member':
      return `r.${expr.opt ? 'q' : 'p'}(${generate(expr.obj, locals)}, ${JSON.stringify(expr.prop)})`
    case 'index':
      return `r.${expr.opt ? 'q' : 'p'}(${generate(expr.obj, locals)}, ${generate(expr.index, locals)})`
    case 'call': {
      const args = `[${expr.args.map((arg) => generate(arg, locals)).join(', ')}]`
      const callee = expr.callee
      // Method calls keep `this`: flags are 1 = optional member, 2 = optional call.
      if (callee.t === 'member' || callee.t === 'index') {
        const key = callee.t === 'member' ? JSON.stringify(callee.prop) : generate(callee.index, locals)
        return `(await r.m(${generate(callee.obj, locals)}, ${key}, ${args}, ${(callee.opt ? 1 : 0) | (expr.opt ? 2 : 0)}))`
      }
      return `(await r.c(${generate(callee, locals)}, ${args}, ${JSON.stringify(label(callee))}, ${expr.opt}))`
    }
    case 'unary':
      return `(${expr.op}${generate(expr.arg, locals)})`
    case 'bin':
      return `(${generate(expr.l, locals)} ${expr.op} ${generate(expr.r, locals)})`
    case 'cond':
      return `(${generate(expr.test, locals)} ? ${generate(expr.yes, locals)} : ${generate(expr.no, locals)})`
    case 'array':
      return `[${expr.items.map((item) => generate(item, locals)).join(', ')}]`
    case 'object':
      return `{${expr.props.map((prop) => `${JSON.stringify(prop.key)}: ${generate(prop.value, locals)}`).join(', ')}}`
  }
}
