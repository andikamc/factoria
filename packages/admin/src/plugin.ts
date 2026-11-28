import { definePlugin } from '@factoria-js/core'
import type { HttpContext } from '@factoria-js/core'
import type { Router } from '@factoria-js/http'
import { authOf, authorize } from '@factoria-js/auth'
import { csrfToken } from '@factoria-js/security'
import { createAuditLog, DEFAULT_AUDIT_TABLE } from './audit.ts'
import type { AuditLog } from './audit.ts'
import type { AdminAction, AdminOptions, AdminResource, FieldErrors, FieldSpec, ResourceOptions } from './contracts.ts'
import { buildFields, parseForm } from './fields.ts'
import { displayValue, escapeLike } from './html.ts'
import { parseListParams } from './list-query.ts'
import type { Nav } from './views.ts'
import { renderConfirmDelete, renderFormPage, renderList, renderMessage, renderShow } from './views.ts'

/** What the panel needs from a model class; the ORM's generic signatures are loosened because attributes are chosen at runtime. */
interface Query {
  where(attribute: string, operator: string, value: unknown): Query
  orWhere(attribute: string, operator: string, value: unknown): Query
  orderBy(attribute: string, direction?: 'asc' | 'desc'): Query
  paginate(page: number, perPage: number): Promise<{ readonly data: readonly Row[]; readonly total: number }>
}
interface Row {
  $exists: boolean
  merge(input: Readonly<Record<string, unknown>>): Row
  save(): Promise<Row>
  delete(): Promise<void>
  toJSON(): Record<string, unknown>
}
interface LooseModel {
  readonly definition: { readonly primaryKey: string; readonly table: string; readonly columns: Readonly<Record<string, { readonly type: string }>> }
  query(): Query
  find(id: string | number): Promise<Row | undefined>
  create(input: Record<string, unknown>): Promise<Row>
  fill(input: unknown, allowList: readonly string[]): Record<string, unknown>
}

const NAME_PATTERN = /^[A-Za-z0-9_-]+$/
const INTEGER_TYPES = new Set(['integer', 'bigint', 'smallint', 'increments'])
const BACKSLASH_DIALECTS = new Set(['postgres', 'mysql', 'mariadb'])

function html(body: string, status = 200): Response {
  return new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } })
}

/** The posted urlencoded form as a prototype-less record (the kernel parses bodies only for routes with a body schema). */
async function readForm(ctx: HttpContext): Promise<Record<string, string>> {
  const form: Record<string, string> = Object.create(null) as Record<string, string>
  if ((ctx.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() !== 'application/x-www-form-urlencoded') return form
  for (const [key, value] of new URLSearchParams(await ctx.request.text())) if (!(key in form)) form[key] = value
  return form
}

function redirect(location: string): Response {
  return new Response(null, { status: 303, headers: { location } })
}

/** Declares one model in the panel. Pass the result in `admin({ resources: [...] })`. */
export function resource(model: AdminResource['model'], options: ResourceOptions): AdminResource {
  return { model, options }
}

interface Mounted {
  readonly name: string
  readonly label: string
  readonly model: LooseModel
  readonly options: ResourceOptions
  readonly policy: NonNullable<ResourceOptions['policy']>
  readonly fields: FieldSpec[]
  readonly pk: string
  readonly secret: ReadonlySet<string>
}

function mount(entry: AdminResource): Mounted {
  const model = entry.model as unknown as LooseModel
  const name = entry.options.name ?? model.definition.table
  if (!NAME_PATTERN.test(name)) throw new Error(`Admin resource name "${name}" may only contain letters, digits, "_" and "-".`)
  return {
    name,
    label: entry.options.label ?? name,
    model,
    options: entry.options,
    policy: entry.options.policy ?? {},
    fields: buildFields(entry.model, entry.options),
    pk: model.definition.primaryKey,
    secret: new Set(entry.options.secret ?? []),
  }
}

/** True when the rule exists and returns exactly `true`; used for links and buttons, never for access (that is `authorize`). */
async function allowed(ctx: HttpContext, res: Mounted, action: AdminAction, record?: unknown): Promise<boolean> {
  try {
    await authorize(ctx, res.policy, action, record)
    return true
  } catch {
    return false
  }
}

function plain(res: Mounted, row: Row): Record<string, unknown> {
  const json = row.toJSON()
  for (const name of res.secret) delete json[name]
  return json
}

function idValue(res: Mounted, raw: string | undefined): string | number | undefined {
  if (raw === undefined || raw === '') return undefined
  const type = res.model.definition.columns[res.pk]?.type ?? ''
  if (INTEGER_TYPES.has(type)) return /^\d{1,15}$/.test(raw) ? Number(raw) : undefined
  return raw
}

function notFound(nav: Nav): Response {
  return html(renderMessage('Not found', 'That record does not exist.', nav), 404)
}

/** Everything that identifies a request's mutation for the audit log. */
function actor(ctx: HttpContext): string {
  return String(authOf(ctx).user.id)
}

/** A value reduced to a comparable form for its control, so `0` and `false`, or `10:00Z` and `10:00:00.000Z`, are the same. */
function comparable(field: FieldSpec | undefined, value: unknown): string {
  if (value === null || value === undefined) return ''
  if (field?.kind === 'checkbox') return value === true || value === 1 || value === '1' || value === 'true' ? '1' : '0'
  if (field?.kind === 'number') return String(Number(value))
  if (field?.kind === 'datetime-local') {
    const time = new Date(displayValue(value)).getTime()
    return Number.isNaN(time) ? displayValue(value) : String(time)
  }
  return displayValue(value)
}

function changedFields(fields: readonly FieldSpec[], before: Record<string, unknown>, after: Record<string, unknown>, names: readonly string[]): string[] {
  return names.filter((name) => {
    const field = fields.find((candidate) => candidate.name === name)
    return comparable(field, before[name]) !== comparable(field, after[name])
  })
}

function constraintErrors(error: unknown, res: Mounted): FieldErrors | undefined {
  const code = typeof error === 'object' && error !== null && 'code' in error ? (error as { code: unknown }).code : undefined
  if (code !== 'FCT_E083' && code !== 'FCT_E084') return undefined
  const first = res.fields[0]?.name
  return first === undefined ? undefined : { [first]: error instanceof Error ? error.message : 'The record could not be saved.' }
}

function registerResource(router: Router, base: string, res: Mounted, nav: (ctx: HttpContext) => Promise<Nav>, audit: AuditLog, dialect: () => string): void {
  const root = `${base}/${res.name}`
  const nameOf = (): string => res.name

  /** Authenticates, then denies at once if the policy has no rule for the action: nothing is read first. */
  async function preflight(ctx: HttpContext, action: AdminAction): Promise<void> {
    authOf(ctx)
    if (!Object.hasOwn(res.policy, action)) await authorize(ctx, res.policy, action)
  }

  async function load(ctx: HttpContext, action: AdminAction): Promise<{ row: Row; id: string } | Response> {
    await preflight(ctx, action)
    const id = idValue(res, ctx.params.id)
    const row = id === undefined ? undefined : await res.model.find(id)
    if (row === undefined) {
      // A caller the policy would refuse anyway must not learn whether the record exists.
      await authorize(ctx, res.policy, action)
      return notFound(await nav(ctx))
    }
    await authorize(ctx, res.policy, action, row)
    return { row, id: String(ctx.params.id) }
  }

  router.get(root, { use: ['session', 'csrf', 'auth'] }, async (ctx) => {
    await authorize(ctx, res.policy, 'viewAny')
    const params = parseListParams(ctx.query, res.options)
    const text = params.search
    let total: number
    let records: readonly Record<string, unknown>[]
    let rows: readonly Row[] | undefined
    if (text !== undefined && res.options.search !== undefined) {
      const found = await res.options.search.search(text).paginate(params.page, params.perPage)
      total = found.total
      records = found.data as readonly Record<string, unknown>[]
    } else {
      let query = res.model.query()
      const columns = res.options.searchable ?? []
      const needle = text === undefined ? '' : escapeLike(text, BACKSLASH_DIALECTS.has(dialect()))
      if (text !== undefined && columns.length > 0) {
        if (needle === '') {
          // The term was only wildcards, which this dialect cannot match literally: match nothing rather than everything.
          const first = columns[0] as string
          query = query.where(first, 'like', '%').where(first, 'not like', '%')
        } else {
          const term = `%${needle}%`
          columns.forEach((column, index) => {
            query = index === 0 ? query.where(column, 'like', term) : query.orWhere(column, 'like', term)
          })
        }
      }
      query = query.orderBy(params.sort ?? res.pk, params.sort === undefined ? 'asc' : params.direction)
      const page = await query.paginate(params.page, params.perPage)
      total = page.total
      rows = page.data
      records = rows.map((row) => row.toJSON())
    }
    const cells = records.map((record) => {
      const out: Record<string, unknown> = {}
      for (const column of res.options.columns) if (!res.secret.has(column)) out[column] = record[column]
      return { id: displayValue(record[res.pk]), cells: out, record: rows?.[records.indexOf(record)] }
    })
    const view = await Promise.all(
      cells.map(async (cell) => ({
        id: cell.id,
        cells: cell.cells,
        can: { view: await allowed(ctx, res, 'view', cell.record), update: await allowed(ctx, res, 'update', cell.record) },
      })),
    )
    return html(
      renderList({
        title: res.label,
        base: root,
        nav: await nav(ctx),
        columns: res.options.columns,
        sortable: res.options.sortable ?? [],
        rows: view,
        params,
        total,
        searchBox: res.options.search !== undefined || (res.options.searchable ?? []).length > 0,
        canCreate: await allowed(ctx, res, 'create'),
      }),
    )
  })

  router.get(`${root}/create`, { use: ['session', 'csrf', 'auth'] }, async (ctx) => {
    await authorize(ctx, res.policy, 'create')
    return html(renderFormPage({ title: `New ${res.label}`, nav: await nav(ctx), action: root, cancelHref: root, csrf: csrfToken(ctx), fields: res.fields, values: {}, errors: {}, submit: 'Create' }))
  })

  router.post(root, { use: ['session', 'csrf', 'auth'] }, async (ctx) => {
    await authorize(ctx, res.policy, 'create')
    const parsed = parseForm(res.fields, await readForm(ctx), false)
    const show = async (errors: FieldErrors): Promise<Response> =>
      html(renderFormPage({ title: `New ${res.label}`, nav: await nav(ctx), action: root, cancelHref: root, csrf: csrfToken(ctx), fields: res.fields, values: parsed.values, errors, submit: 'Create' }), 422)
    if (Object.keys(parsed.errors).length > 0) return show(parsed.errors)
    const names = Object.keys(parsed.values)
    const input = res.model.fill(parsed.values, names)
    let row: Row
    try {
      row = await res.model.create(input)
    } catch (error) {
      const errors = constraintErrors(error, res)
      if (errors === undefined) throw error
      return show(errors)
    }
    await audit.record({ userId: actor(ctx), resource: nameOf(), recordId: displayValue(row.toJSON()[res.pk]), action: 'create', fields: names })
    return redirect(root)
  })

  router.get(`${root}/:id`, { use: ['session', 'csrf', 'auth'] }, async (ctx) => {
    const loaded = await load(ctx, 'view')
    if (loaded instanceof Response) return loaded
    return html(
      renderShow({
        title: res.label,
        base: root,
        nav: await nav(ctx),
        id: loaded.id,
        columns: res.options.columns.filter((column) => !res.secret.has(column)),
        record: plain(res, loaded.row),
        csrf: csrfToken(ctx),
        can: { update: await allowed(ctx, res, 'update', loaded.row), delete: await allowed(ctx, res, 'delete', loaded.row) },
      }),
    )
  })

  router.get(`${root}/:id/edit`, { use: ['session', 'csrf', 'auth'] }, async (ctx) => {
    const loaded = await load(ctx, 'update')
    if (loaded instanceof Response) return loaded
    return html(
      renderFormPage({ title: `Edit ${res.label}`, nav: await nav(ctx), action: `${root}/${encodeURIComponent(loaded.id)}`, cancelHref: root, csrf: csrfToken(ctx), fields: res.fields, values: plain(res, loaded.row), errors: {}, submit: 'Save' }),
    )
  })

  router.post(`${root}/:id`, { use: ['session', 'csrf', 'auth'] }, async (ctx) => {
    const loaded = await load(ctx, 'update')
    if (loaded instanceof Response) return loaded
    const parsed = parseForm(res.fields, await readForm(ctx), true)
    const action = `${root}/${encodeURIComponent(loaded.id)}`
    const show = async (errors: FieldErrors): Promise<Response> =>
      html(renderFormPage({ title: `Edit ${res.label}`, nav: await nav(ctx), action, cancelHref: root, csrf: csrfToken(ctx), fields: res.fields, values: { ...plain(res, loaded.row), ...parsed.values }, errors, submit: 'Save' }), 422)
    if (Object.keys(parsed.errors).length > 0) return show(parsed.errors)
    const names = Object.keys(parsed.values)
    const before = loaded.row.toJSON()
    loaded.row.merge(res.model.fill(parsed.values, names))
    const changed = changedFields(res.fields, before, loaded.row.toJSON(), names)
    if (changed.length > 0) {
      try {
        await loaded.row.save()
      } catch (error) {
        const errors = constraintErrors(error, res)
        if (errors === undefined) throw error
        return show(errors)
      }
      await audit.record({ userId: actor(ctx), resource: nameOf(), recordId: loaded.id, action: 'update', fields: changed })
    }
    return redirect(`${root}/${encodeURIComponent(loaded.id)}`)
  })

  // Step one: confirm. A GET only shows the page; it never deletes.
  router.get(`${root}/:id/delete`, { use: ['session', 'csrf', 'auth'] }, async (ctx) => {
    const loaded = await load(ctx, 'delete')
    if (loaded instanceof Response) return loaded
    return html(renderConfirmDelete({ title: `Delete ${res.label}`, nav: await nav(ctx), base: root, id: loaded.id, csrf: csrfToken(ctx) }))
  })

  // Step two: the POST from the confirmation page, which carries confirm=yes.
  router.post(`${root}/:id/delete`, { use: ['session', 'csrf', 'auth'] }, async (ctx) => {
    const loaded = await load(ctx, 'delete')
    if (loaded instanceof Response) return loaded
    if ((await readForm(ctx)).confirm !== 'yes') return redirect(`${root}/${encodeURIComponent(loaded.id)}/delete`)
    await loaded.row.delete()
    await audit.record({ userId: actor(ctx), resource: nameOf(), recordId: loaded.id, action: 'delete', fields: [] })
    return redirect(root)
  })
}

function normalizePath(path: string): string {
  const trimmed = path.replace(/\/+$/, '')
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`
}

const adminPlugin = definePlugin<AdminOptions>({
  name: '@factoria-js/admin',
  boot({ container, extend, config }) {
    const base = normalizePath(config.path ?? '/admin')
    const mounted = config.resources.map(mount)
    const seen = new Set<string>()
    for (const res of mounted) {
      if (seen.has(res.name)) throw new Error(`Admin resource "${res.name}" is registered twice.`)
      seen.add(res.name)
    }
    const audit = createAuditLog(container, config.auditTable ?? DEFAULT_AUDIT_TABLE)
    const dialect = (): string => container.make('db').dialect.name
    // Nav shows only what the signed-in user may list; the request that renders it already passed `auth`.
    const nav = async (ctx: HttpContext): Promise<Nav> => {
      const items: { href: string; label: string }[] = []
      for (const res of mounted) if (await allowed(ctx, res, 'viewAny')) items.push({ href: `${base}/${res.name}`, label: res.label })
      return items
    }
    extend.router((router: Router) => {
      for (const res of mounted) registerResource(router, base, res, nav, audit, dialect)
    })
  },
})

/** The `@factoria-js/admin` plugin: `admin({ path: '/admin', resources: [resource(Post, { … })] })`. */
export function admin(options: AdminOptions) {
  return adminPlugin(options)
}
