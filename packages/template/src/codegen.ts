/**
 * Code generator: a parsed template becomes the source of an ES module. The module has no imports and
 * exports one async function `(d, r, s, x)`: `d` is the frozen data scope, `r` the runtime helpers,
 * `s` the section map and `x` the render context. It is loaded with `import()` from the cache dir, so
 * nothing is ever evaluated from a string.
 */
import { FactoriaError } from '@factoria-js/core'
import { generate } from './expression.ts'
import type { Expr } from './expression.ts'
import { TemplateSyntaxError } from './lexer.ts'
import { parseTemplate } from './parser.ts'
import type { Node } from './parser.ts'

/** Bump when the generated code or the runtime contract changes; it is part of every cache hash. */
export const COMPILER_VERSION = '1'

type Locals = ReadonlyMap<string, string>

class Generator {
  #counter = 0
  readonly #hasLayout: boolean

  constructor(hasLayout: boolean) {
    this.#hasLayout = hasLayout
  }

  #expr(expr: Expr, locals: Locals): string {
    return generate(expr, locals)
  }

  /** Statements that leave the rendered HTML of `nodes` in a `SafeString`, in the caller's scope. */
  #capture(nodes: readonly Node[], locals: Locals): string {
    return `(await (async () => { let o = ''; ${this.body(nodes, locals)} return new r.S(o); })())`
  }

  body(nodes: readonly Node[], locals: Locals): string {
    return nodes.map((node) => this.#node(node, locals)).join('\n')
  }

  #node(node: Node, locals: Locals): string {
    switch (node.type) {
      case 'text':
        return `o += ${JSON.stringify(node.value)};`
      case 'output':
        return `l = ${node.line}; o += r.${node.raw ? 's' : 'e'}(${this.#expr(node.expr, locals)});`
      case 'if': {
        let code = ''
        node.branches.forEach((branch, index) => {
          code += `${index === 0 ? 'if' : ' else if'} ((l = ${branch.line}, ${this.#expr(branch.test, locals)})) {\n${this.body(branch.body, locals)}\n}`
        })
        if (node.otherwise !== undefined) code += ` else {\n${this.body(node.otherwise, locals)}\n}`
        return code
      }
      case 'each': {
        const n = ++this.#counter
        const inner = new Map(locals)
        inner.set(node.item, `$i${n}`)
        inner.set('$loop', `$p${n}`)
        const parent = locals.get('$loop') ?? 'undefined'
        const empty = node.empty === undefined ? '' : this.body(node.empty, locals)
        return [
          `l = ${node.line};`,
          `{ const $l${n} = r.list(${this.#expr(node.list, locals)});`,
          `if ($l${n}.length === 0) {`,
          empty,
          `} else { for (let $n${n} = 0; $n${n} < $l${n}.length; $n${n}++) {`,
          `const $i${n} = $l${n}[$n${n}]; const $p${n} = r.loop($l${n}, $n${n}, ${parent});`,
          this.body(node.body, inner),
          `} } }`,
        ].join('\n')
      }
      case 'section': {
        const name = JSON.stringify(node.name)
        // The first definition wins, so a child's section beats the default written in its layout.
        const set = `l = ${node.line}; if (!s.has(${name})) s.set(${name}, ${this.#capture(node.body, locals)});`
        return this.#hasLayout ? set : `${set} o += s.get(${name}).toString();`
      }
      case 'yield':
        return `l = ${node.line}; o += r.y(s, ${JSON.stringify(node.name)}, ${node.fallback === undefined ? 'undefined' : this.#expr(node.fallback, locals)});`
      case 'include':
        return `l = ${node.line}; o += await r.include(${this.#expr(node.name, locals)}, d, ${node.data === undefined ? 'undefined' : this.#expr(node.data, locals)}, x);`
      case 'component': {
        const props = `{${node.props.map((prop) => `${JSON.stringify(prop.key)}: ${this.#expr(prop.value, locals)}`).join(', ')}}`
        const slots = `{${node.slots.map((slot) => `${JSON.stringify(slot.name)}: ${this.#capture(slot.body, locals)}`).join(', ')}}`
        const slot = node.body.length === 0 ? 'new r.S("")' : this.#capture(node.body, locals)
        return `l = ${node.line}; o += await r.component(${JSON.stringify(node.name)}, ${props}, ${slot}, ${slots}, x);`
      }
      case 'csrf':
        return `l = ${node.line}; o += await r.csrf(x);`
      case 'formTrap':
        return `l = ${node.line}; o += r.formTrap();`
      case 'vite':
        return `l = ${node.line}; o += await r.vite([${node.entries.map((entry) => this.#expr(entry, locals)).join(', ')}], x);`
      case 'json':
        return `l = ${node.line}; o += r.j(${this.#expr(node.expr, locals)});`
      case 'inertia':
        return `l = ${node.line}; o += r.inertia(d);`
      case 'inertiaHead':
        return `l = ${node.line}; o += r.inertiaHead(d);`
    }
  }
}

/**
 * Compiles template `source` to the source of an ES module. `file` is the name shown in errors.
 * Throws `FCT_E109` with the file and line of the problem, e.g. a forbidden member such as `constructor`.
 */
export function compileTemplate(source: string, file: string): string {
  let template
  try {
    template = parseTemplate(source)
  } catch (error) {
    if (error instanceof TemplateSyntaxError) {
      throw new FactoriaError('FCT_E109', `${file}:${error.line}: ${error.message}`, { meta: { file, line: error.line }, cause: error })
    }
    throw error
  }
  const generator = new Generator(template.layout !== undefined)
  const body = generator.body(template.body, new Map())
  const tail = template.layout === undefined ? 'return o;' : `return await r.layout(${JSON.stringify(template.layout)}, d, s, x);`
  return [
    '// Generated by @factoria-js/template. Do not edit: it is rebuilt from the .tpl.html source.',
    `export const file = ${JSON.stringify(file)};`,
    `export const layout = ${JSON.stringify(template.layout ?? null)};`,
    'export default async function render(d, r, s, x) {',
    '  let l = 0;',
    '  let o = "";',
    '  try {',
    body,
    tail,
    `  } catch (e) { throw r.fail(e, ${JSON.stringify(file)}, l); }`,
    '}',
    '',
  ].join('\n')
}
