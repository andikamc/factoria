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
import type { Node, Template } from './parser.ts'

/** Bump when the generated code or the runtime contract changes; it is part of every cache hash. */
export const COMPILER_VERSION = '3'

type Locals = ReadonlyMap<string, string>

class Generator {
  #counter = 0
  readonly #fragments: string[] = []
  readonly #hasLayout: boolean

  constructor(hasLayout: boolean) {
    this.#hasLayout = hasLayout
  }

  /** The `name: function` entries of every `@fragment`, in source order. */
  get fragments(): readonly string[] {
    return this.#fragments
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
      case 'fragment': {
        const fragment = `${JSON.stringify(node.name)}: async (d, r, s, x) => { let l = ${node.line}; let o = ""; ${this.body(node.body, new Map())}\nreturn o; }`
        this.#fragments.push(fragment)
        return node.inline ? `l = ${node.line}; o += await fragments[${JSON.stringify(node.name)}](d, r, s, x);` : ''
      }
      case 'renderFragment': {
        const data = node.data === undefined ? 'undefined' : this.#expr(node.data, locals)
        return `l = ${node.line}; o += await r.fragment(fragments, ${JSON.stringify(node.name)}, d, ${data}, x);`
      }
      case 'cspNonce':
        return `l = ${node.line}; o += r.cspNonce(x);`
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
  return compileTemplateAst(template, file)
}

/** A template with no layout, no fragment and no output: its HTML is known at compile time. */
function isStaticTemplate(template: Template): boolean {
  if (template.layout !== undefined) return false
  if (template.body.some((node) => node.type === 'fragment')) return false
  if (template.body.length === 0) return true
  return template.body.length === 1 && template.body[0]!.type === 'text'
}

/**
 * Compiles a parsed template to the source of an ES module. Static templates get a fast module that returns
 * the HTML as a constant; `staticOnly: false` forces the standard render module for every template.
 */
export function compileTemplateAst(template: Template, file: string, options: { readonly staticOnly?: boolean } = {}): string {
  const header = ['// Generated by @factoria-js/template. Do not edit: it is rebuilt from the .tpl.html source.', `export const file = ${JSON.stringify(file)};`]
  if (options.staticOnly !== false && isStaticTemplate(template)) {
    const only = template.body[0]
    const html = only?.type === 'text' ? only.value : ''
    return [
      ...header,
      'export const layout = null;',
      'export const fragments = {};',
      'export const staticOnly = true;',
      `const STATIC = ${JSON.stringify(html)};`,
      'export default async function render() { return STATIC; }',
      '',
    ].join('\n')
  }
  const generator = new Generator(template.layout !== undefined)
  const body = generator.body(template.body, new Map())
  const tail = template.layout === undefined ? 'return o;' : `return await r.layout(${JSON.stringify(template.layout)}, d, s, x);`
  return [
    ...header,
    `export const layout = ${JSON.stringify(template.layout ?? null)};`,
    `export const fragments = {${generator.fragments.join(',\n')}};`,
    'export const staticOnly = false;',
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
