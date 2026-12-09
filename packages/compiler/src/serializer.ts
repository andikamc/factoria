/**
 * Zero-eval JSON serializer compiled from a JSON Schema. `createSchemaSerializer` builds a closure tree once and reuses
 * it; `compileSchemaSerializer` writes the same rules out as a standalone ES module. Neither uses `eval` or `new Function`.
 */
import { FactoriaError } from '@factoria-js/core'

/**
 * The JSON Schema (draft 2020-12) subset that `@factoria-js/validator`'s `toJsonSchema` produces. Unknown keywords are
 * ignored, so a richer schema still serializes with the subset it describes.
 */
export interface JsonSchemaNode {
  /** One type, or a list of types (`['string', 'null']` makes the value nullable). */
  readonly type?: string | readonly string[]
  /** Schemas of the named object properties. */
  readonly properties?: Readonly<Record<string, JsonSchemaNode>>
  /** Property names that must be present. Informational for the serializer. */
  readonly required?: readonly string[]
  /** `false` drops extra own keys; `true` or a schema encodes them. Defaults to `true`. */
  readonly additionalProperties?: boolean | JsonSchemaNode
  /** Schema of every array element. */
  readonly items?: JsonSchemaNode
  /** The value takes the first branch that fits its runtime type. */
  readonly anyOf?: readonly JsonSchemaNode[]
  /** The value takes the first branch that fits its runtime type. */
  readonly oneOf?: readonly JsonSchemaNode[]
  /** Allowed values. Informational for the serializer. */
  readonly enum?: readonly unknown[]
  /** The single allowed value. Informational for the serializer. */
  readonly const?: unknown
  /** Default value. Informational for the serializer. */
  readonly default?: unknown
  /** `true` accepts `null` in addition to the declared type. */
  readonly nullable?: boolean
}

/** Encodes one value to JSON text. `undefined` when the value has no JSON form (`undefined`, functions, symbols). */
type Encoder = (value: unknown) => string | undefined

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/
/** Characters that need escaping in a JSON string: `"`, `\`, control characters below 0x20, and surrogates. */
// oxlint-disable-next-line eslint/no-control-regex -- matching the control characters is the purpose of this check
const NEEDS_ESCAPE = /[\u0000-\u001f"\\\ud800-\udfff]/

/** Escapes one string as a JSON literal. Matches `JSON.stringify`, including `\uXXXX` for lone surrogates. */
function encodeString(value: string): string {
  return NEEDS_ESCAPE.test(value) ? JSON.stringify(value) : `"${value}"`
}

/** `Number.isFinite` decides: `NaN` and the infinities become `null`, as `JSON.stringify` does. */
function encodeNumber(value: number): string {
  return Number.isFinite(value) ? String(value) : 'null'
}

/** The `JSON.stringify` fallback: `undefined`, functions and symbols have no JSON form. */
function encodeAny(value: unknown): string | undefined {
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') return undefined
  return JSON.stringify(value)
}

/** The declared types of a schema, without `null`. */
function typesOf(schema: JsonSchemaNode): string[] {
  const declared = schema.type === undefined ? [] : typeof schema.type === 'string' ? [schema.type] : schema.type
  return declared.filter((type) => type !== 'null')
}

/** Whether a schema accepts `null`: `nullable: true` or `'null'` among its types. */
function nullableOf(schema: JsonSchemaNode): boolean {
  const declared = schema.type === undefined ? [] : typeof schema.type === 'string' ? [schema.type] : schema.type
  return schema.nullable === true || declared.includes('null')
}

/** A cheap runtime type test that decides which `anyOf` / `oneOf` branch takes a value. */
function accepts(types: readonly string[], value: unknown): boolean {
  if (types.length === 0) return true
  return types.some((type) => {
    switch (type) {
      case 'string':
        return typeof value === 'string' || value instanceof Date
      case 'number':
        return typeof value === 'number'
      case 'integer':
        return typeof value === 'number' && Number.isInteger(value)
      case 'boolean':
        return typeof value === 'boolean'
      case 'array':
        return Array.isArray(value)
      case 'object':
        return typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Date)
      default:
        return false
    }
  })
}

/** Encoder for a schema with one declared type. */
function typedEncoder(schema: JsonSchemaNode, type: string): Encoder {
  switch (type) {
    case 'string':
      return (value) => {
        if (typeof value === 'string') return encodeString(value)
        if (value instanceof Date) return `"${value.toISOString()}"`
        return encodeAny(value)
      }
    case 'number':
    case 'integer':
      return (value) => (typeof value === 'number' ? encodeNumber(value) : encodeAny(value))
    case 'boolean':
      return (value) => (typeof value === 'boolean' ? (value ? 'true' : 'false') : encodeAny(value))
    case 'array': {
      const item = schema.items === undefined ? encodeAny : compileNode(schema.items)
      return (value) => {
        if (!Array.isArray(value)) return encodeAny(value)
        let out = '['
        for (let index = 0; index < value.length; index++) {
          if (index > 0) out += ','
          out += item(value[index]) ?? 'null'
        }
        return out + ']'
      }
    }
    case 'object':
      return compileObject(schema)
    default:
      return encodeAny
  }
}

/** Encoder for an object schema: each key is escaped once here, and properties are read in schema order. */
function compileObject(schema: JsonSchemaNode): Encoder {
  const entries = Object.entries(schema.properties ?? {}).map(([name, child]) => ({ name, prefix: `${encodeString(name)}:`, encode: compileNode(child) }))
  const known = new Set(entries.map((entry) => entry.name))
  const extra = extraEncoder(schema)
  return (value) => {
    if (typeof value !== 'object' || value === null || Array.isArray(value) || value instanceof Date) return encodeAny(value)
    const record = value as Record<string, unknown>
    let out = '{'
    let first = true
    for (const entry of entries) {
      const encoded = entry.encode(record[entry.name])
      if (encoded === undefined) continue
      out += (first ? '' : ',') + entry.prefix + encoded
      first = false
    }
    if (extra !== undefined) {
      for (const key of Object.keys(record)) {
        if (known.has(key)) continue
        const encoded = extra(record[key])
        if (encoded === undefined) continue
        out += (first ? '' : ',') + encodeString(key) + ':' + encoded
        first = false
      }
    }
    return out + '}'
  }
}

/** The encoder for extra keys: none when `additionalProperties` is `false`, `JSON.stringify` for `true` or absent. */
function extraEncoder(schema: JsonSchemaNode): Encoder | undefined {
  if (schema.additionalProperties === false) return undefined
  if (schema.additionalProperties === undefined || schema.additionalProperties === true) return encodeAny
  return compileNode(schema.additionalProperties)
}

/** Encoder that tries each branch whose type fits the value; falls back to `JSON.stringify` when none encodes it. */
function branchEncoder(branches: readonly JsonSchemaNode[]): Encoder {
  const arms = branches.map((branch) => ({ types: typesOf(branch), encode: compileNode(branch) }))
  return (value) => {
    for (const arm of arms) {
      if (!accepts(arm.types, value)) continue
      const encoded = arm.encode(value)
      if (encoded !== undefined) return encoded
    }
    return encodeAny(value)
  }
}

/** The branch list a schema encodes through, or `undefined` when it encodes directly. Shared by both emitters. */
function branchesOf(schema: JsonSchemaNode): readonly JsonSchemaNode[] | undefined {
  const types = typesOf(schema)
  if (types.length > 1) return types.map((type) => ({ ...schema, type, nullable: false, anyOf: undefined, oneOf: undefined }))
  if (schema.anyOf !== undefined) return schema.anyOf
  if (schema.oneOf !== undefined) return schema.oneOf
  return undefined
}

/** Compiles one schema node into an encoder. Runs once per schema, never per value. */
function compileNode(schema: JsonSchemaNode): Encoder {
  const base = compileBase(schema)
  if (!nullableOf(schema)) return base
  return (value) => (value === null ? 'null' : base(value))
}

function compileBase(schema: JsonSchemaNode): Encoder {
  const branches = branchesOf(schema)
  if (branches !== undefined) return branchEncoder(branches)
  const types = typesOf(schema)
  if (types.length === 1) return typedEncoder(schema, types[0]!)
  if (schema.properties !== undefined) return compileObject(schema)
  return encodeAny
}

/**
 * Compiles a JSON Schema into a serializer closure. The schema is walked once here; each call of the returned function
 * runs only the pre-built encoders. Its output equals `JSON.stringify(value)` for values that match the schema. A value
 * with no JSON form (`undefined`, a function) yields `'null'`.
 *
 * @example
 * const toJson = createSchemaSerializer({ type: 'object', properties: { id: { type: 'integer' } } })
 * toJson({ id: 7 }) // '{"id":7}'
 */
export function createSchemaSerializer<T = unknown>(schema: JsonSchemaNode): (value: T) => string {
  const encode = compileNode(schema)
  return (value: T) => encode(value) ?? 'null'
}

/** Runtime helpers written into every generated module, as plain JavaScript. Kept in sync with the encoders above. */
const GENERATED_HELPERS = String.raw`const $any = (v) => (v === undefined || typeof v === 'function' || typeof v === 'symbol' ? undefined : JSON.stringify(v))
const $accepts = (types, v) => {
  if (types.length === 0) return true
  return types.some((t) => {
    switch (t) {
      case 'string': return typeof v === 'string' || v instanceof Date
      case 'number': return typeof v === 'number'
      case 'integer': return typeof v === 'number' && Number.isInteger(v)
      case 'boolean': return typeof v === 'boolean'
      case 'array': return Array.isArray(v)
      case 'object': return typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof Date)
      default: return false
    }
  })
}
const $branch = (arms, v) => {
  for (const arm of arms) {
    if (!$accepts(arm.types, v)) continue
    const out = arm.run(v)
    if (out !== undefined) return out
  }
  return $any(v)
}
const $short = { 8: '\\b', 9: '\\t', 10: '\\n', 12: '\\f', 13: '\\r' }
const $str = (s) => {
  if (!/[\u0000-\u001f"\\\ud800-\udfff]/.test(s)) return '"' + s + '"'
  let out = '"'
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c === 34) out += '\\"'
    else if (c === 92) out += '\\\\'
    else if (c < 32) out += $short[c] ?? '\\u' + c.toString(16).padStart(4, '0')
    else if (c >= 0xd800 && c <= 0xdfff) {
      const next = s.charCodeAt(i + 1)
      if (c <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
        out += s[i] + s[i + 1]
        i++
      } else out += '\\u' + c.toString(16).padStart(4, '0')
    } else out += s[i]
  }
  return out + '"'
}`

/**
 * Emits a self-contained ES module (no imports, no `eval`) that exports `exportName(value)`, a serializer for `schema`.
 * Write it to disk and load it with `import()`. Throws `FCT_E098` when `exportName` is not a valid JavaScript identifier.
 */
export function compileSchemaSerializer(schema: JsonSchemaNode, exportName = 'serialize'): string {
  if (!IDENTIFIER.test(exportName)) {
    throw new FactoriaError('FCT_E098', `compileSchemaSerializer: "${exportName}" is not a valid JavaScript identifier.`)
  }
  return [
    '// Generated by @factoria-js/compiler compileSchemaSerializer. Do not edit.',
    GENERATED_HELPERS,
    `export function ${exportName}(value) {`,
    `  const out = ${emitNode(schema, 'value', 0)}`,
    "  return out === undefined ? 'null' : out",
    '}',
    '',
  ].join('\n')
}

/** Emits a JavaScript expression that encodes `access` against `schema`, mirroring `compileNode`. */
function emitNode(schema: JsonSchemaNode, access: string, depth: number): string {
  const base = emitBase(schema, access, depth)
  if (!nullableOf(schema)) return base
  return `(${access} === null ? 'null' : ${base})`
}

function emitBase(schema: JsonSchemaNode, access: string, depth: number): string {
  const branches = branchesOf(schema)
  if (branches !== undefined) {
    const arms = branches.map((branch) => `{ types: ${JSON.stringify(typesOf(branch))}, run: (v${depth}) => ${emitNode(branch, `v${depth}`, depth + 1)} }`)
    return `$branch([${arms.join(', ')}], ${access})`
  }
  const types = typesOf(schema)
  if (types.length === 1) return emitTyped(schema, types[0]!, access, depth)
  if (schema.properties !== undefined) return emitTyped(schema, 'object', access, depth)
  return `$any(${access})`
}

function emitTyped(schema: JsonSchemaNode, type: string, access: string, depth: number): string {
  switch (type) {
    case 'string':
      return `(typeof ${access} === 'string' ? $str(${access}) : ${access} instanceof Date ? '"' + ${access}.toISOString() + '"' : $any(${access}))`
    case 'number':
    case 'integer':
      return `(typeof ${access} === 'number' ? (Number.isFinite(${access}) ? String(${access}) : 'null') : $any(${access}))`
    case 'boolean':
      return `(typeof ${access} === 'boolean' ? (${access} ? 'true' : 'false') : $any(${access}))`
    case 'array': {
      const index = `i${depth}`
      const item = `item${depth}`
      const element = emitNode(schema.items ?? {}, `${access}[${index}]`, depth + 1)
      return `(!Array.isArray(${access}) ? $any(${access}) : (() => { let s = '['; for (let ${index} = 0; ${index} < ${access}.length; ${index}++) { if (${index} > 0) s += ','; const ${item} = ${element}; s += ${item} === undefined ? 'null' : ${item} } return s + ']' })())`
    }
    case 'object': {
      const props = Object.entries(schema.properties ?? {}).map(([name, child]) => {
        const prefix = JSON.stringify(`${encodeString(name)}:`)
        const expr = emitNode(child, `${access}[${JSON.stringify(name)}]`, depth + 1)
        return `{ const p${depth} = ${expr}; if (p${depth} !== undefined) { s += (first ? '' : ',') + ${prefix} + p${depth}; first = false } }`
      })
      const extra = schema.additionalProperties === false ? '' : extraBlock(schema, access, depth)
      const guard = `typeof ${access} !== 'object' || ${access} === null || Array.isArray(${access}) || ${access} instanceof Date`
      return `(${guard} ? $any(${access}) : (() => { let s = '{'; let first = true; ${props.join(' ')} ${extra} return s + '}' })())`
    }
    default:
      return `$any(${access})`
  }
}

/**
 * Emits the loop that writes the extra keys of an object: every own key not named in `properties`, encoded with the
 * `additionalProperties` schema (or `JSON.stringify` when it is `true` or absent).
 */
function extraBlock(schema: JsonSchemaNode, access: string, depth: number): string {
  const key = `k${depth}`
  const value = `x${depth}`
  const known = JSON.stringify(Object.keys(schema.properties ?? {}))
  const encoded = extraEmit(schema, access, key, depth)
  const write = `if (${value} !== undefined) { s += (first ? '' : ',') + $str(${key}) + ':' + ${value}; first = false }`
  return `for (const ${key} of Object.keys(${access})) { if (${known}.includes(${key})) continue; const ${value} = ${encoded}; ${write} }`
}

/** Emits the encoding of an extra key: `JSON.stringify` for `true` or absent, a schema when one is given. */
function extraEmit(schema: JsonSchemaNode, access: string, key: string, depth: number): string {
  const extra = schema.additionalProperties
  const child = typeof extra === 'object' ? extra : {}
  return emitNode(child, `${access}[${key}]`, depth + 1)
}
