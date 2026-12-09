/**
 * Template IR optimizer and static view graph verifier. The AST types are structurally identical to `@factoria-js/template`'s
 * `Expr`, `Node` and `Template`, so a parsed template is assignable here without a runtime import of that package.
 */
import { escapeHtml } from '@factoria-js/support'
import { createDiagnostic } from './diagnostics.ts'
import type { CompilerDiagnostic } from './contracts.ts'

/** A template expression. Mirrors `@factoria-js/template`'s `Expr`: literals, names, member and index access, calls, operators and literals of arrays and objects. */
export type TemplateExpr =
  | { readonly t: 'lit'; readonly v: string | number | boolean | null | undefined }
  | { readonly t: 'id'; readonly name: string }
  | { readonly t: 'member'; readonly obj: TemplateExpr; readonly prop: string; readonly opt: boolean }
  | { readonly t: 'index'; readonly obj: TemplateExpr; readonly index: TemplateExpr; readonly opt: boolean }
  | { readonly t: 'call'; readonly callee: TemplateExpr; readonly args: readonly TemplateExpr[]; readonly opt: boolean }
  | { readonly t: 'unary'; readonly op: string; readonly arg: TemplateExpr }
  | { readonly t: 'bin'; readonly op: string; readonly l: TemplateExpr; readonly r: TemplateExpr }
  | { readonly t: 'cond'; readonly test: TemplateExpr; readonly yes: TemplateExpr; readonly no: TemplateExpr }
  | { readonly t: 'array'; readonly items: readonly TemplateExpr[] }
  | { readonly t: 'object'; readonly props: readonly { readonly key: string; readonly value: TemplateExpr }[] }

/** A template node. Mirrors `@factoria-js/template`'s `Node`: text, output, control flow, sections, layouts, components and fragments. */
export type TemplateNode =
  | { readonly type: 'text'; readonly value: string }
  | { readonly type: 'output'; readonly raw: boolean; readonly expr: TemplateExpr; readonly line: number }
  | { readonly type: 'if'; readonly branches: readonly { readonly test: TemplateExpr; readonly body: readonly TemplateNode[]; readonly line: number }[]; readonly otherwise: readonly TemplateNode[] | undefined }
  | { readonly type: 'each'; readonly item: string; readonly list: TemplateExpr; readonly body: readonly TemplateNode[]; readonly empty: readonly TemplateNode[] | undefined; readonly line: number }
  | { readonly type: 'section'; readonly name: string; readonly body: readonly TemplateNode[]; readonly line: number }
  | { readonly type: 'yield'; readonly name: string; readonly fallback: TemplateExpr | undefined; readonly line: number }
  | { readonly type: 'include'; readonly name: TemplateExpr; readonly data: TemplateExpr | undefined; readonly line: number }
  | { readonly type: 'component'; readonly name: string; readonly props: readonly { readonly key: string; readonly value: TemplateExpr }[]; readonly body: readonly TemplateNode[]; readonly slots: readonly { readonly name: string; readonly body: readonly TemplateNode[] }[]; readonly line: number }
  | { readonly type: 'fragment'; readonly name: string; readonly inline: boolean; readonly body: readonly TemplateNode[]; readonly line: number }
  | { readonly type: 'renderFragment'; readonly name: string; readonly data: TemplateExpr | undefined; readonly line: number }
  | { readonly type: 'csrf'; readonly line: number }
  | { readonly type: 'cspNonce'; readonly line: number }
  | { readonly type: 'formTrap'; readonly line: number }
  | { readonly type: 'vite'; readonly entries: readonly TemplateExpr[]; readonly line: number }
  | { readonly type: 'json'; readonly expr: TemplateExpr; readonly line: number }
  | { readonly type: 'inertia'; readonly line: number }
  | { readonly type: 'inertiaHead'; readonly line: number }

/** A parsed template: its `@layout` name when it has one, and its top-level nodes. */
export interface TemplateAst {
  readonly layout: string | undefined
  readonly body: readonly TemplateNode[]
}

/** Counts of what `optimizeTemplate` changed, and whether the result is static text that needs no runtime. */
export interface OptimizeStats {
  readonly foldedExpressions: number
  readonly eliminatedBranches: number
  readonly coalescedTexts: number
  readonly staticOnly: boolean
}

/** What `optimizeTemplate` returns: the optimized template and the stats of the pass. */
export interface OptimizeResult {
  readonly template: TemplateAst
  readonly stats: OptimizeStats
}

/** A view or component after parsing, ready for `verifyViewGraph` and `optimizeTemplate`. */
export interface ParsedViewFile {
  readonly name: string
  readonly kind: 'view' | 'component'
  readonly file: string
  readonly source: string
  readonly ast: TemplateAst
}

type Literal = string | number | boolean | null | undefined
type LitExpr = { readonly t: 'lit'; readonly v: Literal }
type IfBranch = Extract<TemplateNode, { type: 'if' }>['branches'][number]

interface Counters {
  folded: number
  eliminated: number
  coalesced: number
}

function isLit(expr: TemplateExpr): expr is LitExpr {
  return expr.t === 'lit'
}

function foldUnary(op: string, v: Literal): Literal | undefined {
  if (op === '!') return !v
  if (op !== '+' && op !== '-') return undefined
  const n = op === '+' ? Number(v) : -Number(v)
  return Number.isFinite(n) ? n : undefined
}

/**
 * Folds a binary operator on two literals with JavaScript's own semantics. The operands are typed as numbers only where
 * an arithmetic or relational operator needs it; at runtime `+` still concatenates strings. A result that is `NaN` or
 * infinite is not folded, so the expression is left for runtime.
 */
function foldBinary(op: string, a: Literal, b: Literal): Literal | undefined {
  switch (op) {
    case '+': {
      const result = (a as number) + (b as number)
      return typeof result === 'number' && !Number.isFinite(result) ? undefined : result
    }
    case '-':
    case '*':
    case '/':
    case '%': {
      if (typeof a !== 'number' || typeof b !== 'number') return undefined
      const result = op === '-' ? a - b : op === '*' ? a * b : op === '/' ? a / b : a % b
      return Number.isFinite(result) ? result : undefined
    }
    case '===':
      return a === b
    case '!==':
      return a !== b
    case '==':
      return a == b
    case '!=':
      return a != b
    case '<':
      return (a as number) < (b as number)
    case '<=':
      return (a as number) <= (b as number)
    case '>':
      return (a as number) > (b as number)
    case '>=':
      return (a as number) >= (b as number)
    default:
      return undefined
  }
}

/** Folds constant subexpressions bottom-up. Anything not provably constant is returned rebuilt from its folded children. */
function foldExpr(expr: TemplateExpr, counters: Counters): TemplateExpr {
  switch (expr.t) {
    case 'lit':
    case 'id':
      return expr
    case 'unary': {
      const arg = foldExpr(expr.arg, counters)
      if (isLit(arg)) {
        const value = foldUnary(expr.op, arg.v)
        if (value !== undefined) {
          counters.folded++
          return { t: 'lit', v: value }
        }
      }
      return { ...expr, arg }
    }
    case 'bin': {
      const l = foldExpr(expr.l, counters)
      const r = foldExpr(expr.r, counters)
      if (isLit(l)) {
        if (expr.op === '&&' || expr.op === '||') {
          // `false && x` is `false`, `true || x` is `true`; otherwise the result is the right operand.
          const shortCircuits = expr.op === '&&' ? !l.v : Boolean(l.v)
          counters.folded++
          return shortCircuits ? l : r
        }
        if (expr.op === '??') {
          counters.folded++
          return l.v === null || l.v === undefined ? r : l
        }
        if (isLit(r)) {
          const value = foldBinary(expr.op, l.v, r.v)
          if (value !== undefined) {
            counters.folded++
            return { t: 'lit', v: value }
          }
        }
      }
      return { ...expr, l, r }
    }
    case 'cond': {
      const test = foldExpr(expr.test, counters)
      const yes = foldExpr(expr.yes, counters)
      const no = foldExpr(expr.no, counters)
      if (isLit(test)) {
        counters.folded++
        return test.v ? yes : no
      }
      return { ...expr, test, yes, no }
    }
    case 'member':
      return { ...expr, obj: foldExpr(expr.obj, counters) }
    case 'index':
      return { ...expr, obj: foldExpr(expr.obj, counters), index: foldExpr(expr.index, counters) }
    case 'call':
      return { ...expr, callee: foldExpr(expr.callee, counters), args: expr.args.map((arg) => foldExpr(arg, counters)) }
    case 'array':
      return { ...expr, items: expr.items.map((item) => foldExpr(item, counters)) }
    case 'object':
      return { ...expr, props: expr.props.map((prop) => ({ key: prop.key, value: foldExpr(prop.value, counters) })) }
  }
}

function outputText(value: Literal, raw: boolean): string {
  const text = value === null || value === undefined ? '' : String(value)
  return raw ? text : escapeHtml(text)
}

/** Optimizes the nodes of a body, then merges adjacent text and drops empty text. */
function optimizeBody(body: readonly TemplateNode[], counters: Counters): TemplateNode[] {
  const out: TemplateNode[] = []
  for (const node of body) {
    for (const next of optimizeNode(node, counters)) {
      const previous = out.at(-1)
      if (next.type === 'text') {
        if (next.value === '') continue
        if (previous?.type === 'text') {
          out[out.length - 1] = { type: 'text', value: previous.value + next.value }
          counters.coalesced++
          continue
        }
      }
      out.push(next)
    }
  }
  return out
}

function optimizeNode(node: TemplateNode, counters: Counters): TemplateNode[] {
  switch (node.type) {
    case 'output': {
      const expr = foldExpr(node.expr, counters)
      if (isLit(expr)) return [{ type: 'text', value: outputText(expr.v, node.raw) }]
      return [{ ...node, expr }]
    }
    case 'if':
      return optimizeIf(node, counters)
    case 'each': {
      const list = foldExpr(node.list, counters)
      if (list.t === 'array' && list.items.length === 0) {
        counters.eliminated++
        return node.empty === undefined ? [] : optimizeBody(node.empty, counters)
      }
      return [{ ...node, list, body: optimizeBody(node.body, counters), empty: node.empty === undefined ? undefined : optimizeBody(node.empty, counters) }]
    }
    case 'section':
      return [{ ...node, body: optimizeBody(node.body, counters) }]
    case 'component':
      return [
        {
          ...node,
          props: node.props.map((prop) => ({ key: prop.key, value: foldExpr(prop.value, counters) })),
          body: optimizeBody(node.body, counters),
          slots: node.slots.map((slot) => ({ name: slot.name, body: optimizeBody(slot.body, counters) })),
        },
      ]
    case 'fragment':
      return [{ ...node, body: optimizeBody(node.body, counters) }]
    case 'include':
      return [{ ...node, name: foldExpr(node.name, counters), data: node.data === undefined ? undefined : foldExpr(node.data, counters) }]
    case 'yield':
      return [{ ...node, fallback: node.fallback === undefined ? undefined : foldExpr(node.fallback, counters) }]
    case 'renderFragment':
      return [{ ...node, data: node.data === undefined ? undefined : foldExpr(node.data, counters) }]
    case 'json':
      return [{ ...node, expr: foldExpr(node.expr, counters) }]
    case 'vite':
      return [{ ...node, entries: node.entries.map((entry) => foldExpr(entry, counters)) }]
    case 'text':
    case 'csrf':
    case 'cspNonce':
    case 'formTrap':
    case 'inertia':
    case 'inertiaHead':
      return [node]
  }
}

/**
 * Removes the dead branches of an `@if`. A falsy literal test drops its branch. A truthy literal test ends the chain:
 * the branches after it and `@else` are dropped, and when it is the first survivor its body replaces the whole `@if`.
 */
function optimizeIf(node: Extract<TemplateNode, { type: 'if' }>, counters: Counters): TemplateNode[] {
  const surviving: IfBranch[] = []
  for (let index = 0; index < node.branches.length; index++) {
    const branch = node.branches[index]!
    const test = foldExpr(branch.test, counters)
    if (isLit(test) && !test.v) {
      counters.eliminated++
      continue
    }
    const body = optimizeBody(branch.body, counters)
    if (isLit(test)) {
      counters.eliminated += node.branches.length - index - 1 + (node.otherwise === undefined ? 0 : 1)
      if (surviving.length === 0) {
        counters.eliminated++
        return body
      }
      return [{ type: 'if', branches: [...surviving, { test, body, line: branch.line }], otherwise: undefined }]
    }
    surviving.push({ test, body, line: branch.line })
  }
  if (surviving.length === 0) return node.otherwise === undefined ? [] : optimizeBody(node.otherwise, counters)
  return [{ type: 'if', branches: surviving, otherwise: node.otherwise === undefined ? undefined : optimizeBody(node.otherwise, counters) }]
}

function staticOnlyOf(template: TemplateAst): boolean {
  return template.layout === undefined && !template.body.some((node) => node.type === 'fragment') && (template.body.length === 0 || (template.body.length === 1 && template.body[0]!.type === 'text'))
}

/**
 * Optimizes a parsed template: folds constant expressions, removes dead `@if` and `@each` branches, turns constant
 * output into text and merges adjacent text. The input is not changed.
 */
export function optimizeTemplate(template: TemplateAst): OptimizeResult {
  const counters: Counters = { folded: 0, eliminated: 0, coalesced: 0 }
  const optimized: TemplateAst = { layout: template.layout, body: optimizeBody(template.body, counters) }
  return {
    template: optimized,
    stats: {
      foldedExpressions: counters.folded,
      eliminatedBranches: counters.eliminated,
      coalescedTexts: counters.coalesced,
      staticOnly: staticOnlyOf(optimized),
    },
  }
}

function missing(entry: ParsedViewFile, line: number, message: string): CompilerDiagnostic {
  return createDiagnostic({ code: 'FCT_E109', file: entry.file, line, column: 1, message, source: entry.source })
}

interface GraphIndex {
  readonly views: ReadonlyMap<string, ParsedViewFile>
  readonly components: ReadonlyMap<string, ParsedViewFile>
}

/** Reports every component, literal include and fragment render of a body that cannot be resolved. */
function checkNodes(nodes: readonly TemplateNode[], entry: ParsedViewFile, graph: GraphIndex, fragments: ReadonlySet<string>, out: CompilerDiagnostic[]): void {
  const recurse = (body: readonly TemplateNode[]): void => checkNodes(body, entry, graph, fragments, out)
  for (const node of nodes) {
    switch (node.type) {
      case 'component':
        if (!graph.components.has(node.name)) out.push(missing(entry, node.line, `Unknown component <x-${node.name}>`))
        recurse(node.body)
        for (const slot of node.slots) recurse(slot.body)
        break
      case 'include':
        if (node.name.t === 'lit' && typeof node.name.v === 'string' && !graph.views.has(node.name.v)) {
          out.push(missing(entry, node.line, `@include('${node.name.v}') names a view that does not exist`))
        }
        break
      case 'renderFragment':
        if (!fragments.has(node.name)) out.push(missing(entry, node.line, `@renderFragment('${node.name}') names a fragment this view does not define`))
        break
      case 'if':
        for (const branch of node.branches) recurse(branch.body)
        if (node.otherwise !== undefined) recurse(node.otherwise)
        break
      case 'each':
        recurse(node.body)
        if (node.empty !== undefined) recurse(node.empty)
        break
      case 'section':
      case 'fragment':
        recurse(node.body)
        break
      default:
        break
    }
  }
}

/** The `@layout` chain from `start` when it loops back on itself, as the names from the loop's first view onward. */
function findLayoutCycle(start: string, views: ReadonlyMap<string, ParsedViewFile>): string[] | undefined {
  const path: string[] = []
  const finished = new Set<string>()
  const visit = (name: string): string[] | undefined => {
    const onPath = path.indexOf(name)
    if (onPath !== -1) return [...path.slice(onPath), name]
    if (finished.has(name)) return undefined
    path.push(name)
    const layout = views.get(name)?.ast.layout
    const cycle = layout === undefined ? undefined : visit(layout)
    path.pop()
    finished.add(name)
    return cycle
  }
  return visit(start)
}

/**
 * Verifies the static view graph: every `@layout` names a view and is free of cycles, every `<x-…>` names a component,
 * every literal `@include` names a view, and every `@renderFragment` names a fragment defined in the same view.
 * Returns one `FCT_E109` diagnostic per problem; an empty list means the graph is sound.
 */
export function verifyViewGraph(entries: readonly ParsedViewFile[]): CompilerDiagnostic[] {
  const views = new Map<string, ParsedViewFile>()
  const components = new Map<string, ParsedViewFile>()
  for (const entry of entries) {
    if (entry.kind === 'view') views.set(entry.name, entry)
    else components.set(entry.name, entry)
  }
  const graph: GraphIndex = { views, components }

  const diagnostics: CompilerDiagnostic[] = []
  const reportedCycles = new Set<string>()
  for (const entry of views.values()) {
    const layout = entry.ast.layout
    if (layout !== undefined && !views.has(layout)) {
      diagnostics.push(missing(entry, 1, `@layout('${layout}') names a view that does not exist`))
    }
    const cycle = findLayoutCycle(entry.name, views)
    if (cycle !== undefined) {
      // The same loop is reached from each of its views; report it once.
      const key = [...new Set(cycle)].toSorted().join(',')
      if (!reportedCycles.has(key)) {
        reportedCycles.add(key)
        diagnostics.push(missing(entry, 1, `Circular @layout chain: ${cycle.join(' -> ')}`))
      }
    }
  }

  for (const entry of entries) {
    const fragments = new Set<string>()
    for (const node of entry.ast.body) if (node.type === 'fragment') fragments.add(node.name)
    checkNodes(entry.ast.body, entry, graph, fragments, diagnostics)
  }
  return diagnostics
}
