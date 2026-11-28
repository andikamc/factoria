import type { FieldErrors, FieldSpec, ResourceOptions } from './contracts.ts'
import { fieldKindFor } from './html.ts'
import type { ModelCtor } from '@factoria-js/orm'

/** Builds the form fields from the model's columns, limited to `options.fields`. Unknown names are skipped. */
export function buildFields(model: ModelCtor, options: ResourceOptions): FieldSpec[] {
  const { columns } = model.definition
  const secret = new Set(options.secret ?? [])
  const specs: FieldSpec[] = []
  for (const name of options.fields) {
    const meta = Object.hasOwn(columns, name) ? columns[name] : undefined
    if (meta === undefined) continue
    const choices = options.enums !== undefined && Object.hasOwn(options.enums, name) ? options.enums[name] : undefined
    const kind = fieldKindFor(meta.type, choices !== undefined)
    specs.push({
      name,
      kind,
      required: !meta.nullable && meta.default === undefined && meta.generated === undefined && kind !== 'checkbox',
      ...(choices === undefined ? {} : { options: choices }),
      nullable: meta.nullable,
      secret: secret.has(name),
    })
  }
  return specs
}

export interface ParsedForm {
  /** Only allow-listed attributes, already coerced to their column type. */
  readonly values: Record<string, unknown>
  readonly errors: FieldErrors
}

function formValue(form: unknown, name: string): unknown {
  if (typeof form !== 'object' || form === null) return undefined
  return Object.hasOwn(form, name) ? (form as Record<string, unknown>)[name] : undefined
}

/**
 * Reads posted form data into attribute values. Only `fields` are read, so a posted attribute outside
 * the allow list never reaches the model. `partial` (edit) leaves a blank secret untouched.
 */
export function parseForm(fields: readonly FieldSpec[], form: unknown, partial: boolean): ParsedForm {
  const values: Record<string, unknown> = {}
  const errors: Record<string, string> = {}
  for (const field of fields) {
    const raw = formValue(form, field.name)
    const text = typeof raw === 'string' ? raw.trim() : raw === undefined || raw === null ? '' : String(raw)
    if (field.kind === 'checkbox') {
      values[field.name] = text === '1' || text === 'on' || text === 'true'
      continue
    }
    if (text === '') {
      if (field.secret && partial) continue
      if (field.required) errors[field.name] = `${field.name} is required.`
      else if (field.nullable) values[field.name] = null
      continue
    }
    if (field.kind === 'number') {
      const parsed = Number(text)
      if (!Number.isFinite(parsed)) errors[field.name] = `${field.name} must be a number.`
      else values[field.name] = parsed
    } else if (field.kind === 'select') {
      if ((field.options ?? []).includes(text)) values[field.name] = text
      else errors[field.name] = `${field.name} must be one of the listed values.`
    } else if (field.kind === 'datetime-local') {
      const date = new Date(`${text}${/(Z|[+-]\d\d:\d\d)$/.test(text) ? '' : 'Z'}`)
      if (Number.isNaN(date.getTime())) errors[field.name] = `${field.name} must be a valid date and time.`
      else values[field.name] = date.toISOString()
    } else {
      values[field.name] = typeof raw === 'string' ? raw : text
    }
  }
  return { values, errors }
}
