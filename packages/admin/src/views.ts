import type { FieldSpec } from './contracts.ts'
import { escapeHtml } from '@factoria-js/support'
import { displayValue, layout, renderDeleteConfirm, renderDeleteForm, renderForm } from './html.ts'
import type { PageShell } from './html.ts'
import { listHref } from './list-query.ts'
import type { ListParams } from './list-query.ts'
import type { FieldErrors } from './contracts.ts'

export type Nav = PageShell['nav']

export interface ListView {
  readonly title: string
  readonly base: string
  readonly nav: Nav
  readonly columns: readonly string[]
  readonly sortable: readonly string[]
  readonly rows: readonly { readonly id: string; readonly cells: Readonly<Record<string, unknown>>; readonly can: { readonly view: boolean; readonly update: boolean } }[]
  readonly params: ListParams
  readonly total: number
  readonly searchBox: boolean
  readonly canCreate: boolean
  readonly flash?: string
}

/** The list screen: search box, sortable headers (only allowed columns are links), table, pager. */
export function renderList(view: ListView): string {
  const { params } = view
  const lastPage = Math.max(1, Math.ceil(view.total / params.perPage))
  const search = view.searchBox
    ? `<form method="get" action="${escapeHtml(view.base)}" role="search"><label for="q">Search</label> <input id="q" name="q" type="search" value="${escapeHtml(params.search ?? '')}"> <button type="submit">Search</button></form>`
    : ''
  const head = view.columns
    .map((column) => {
      if (!view.sortable.includes(column)) return `<th scope="col">${escapeHtml(column)}</th>`
      const next = params.sort === column && params.direction === 'asc' ? 'desc' : 'asc'
      const sorted = params.sort === column ? ` aria-sort="${params.direction === 'asc' ? 'ascending' : 'descending'}"` : ''
      const href = listHref(view.base, { search: params.search, sort: column, direction: next }, 1)
      return `<th scope="col"${sorted}><a href="${escapeHtml(href)}">${escapeHtml(column)}</a></th>`
    })
    .join('')
  const body = view.rows
    .map((row) => {
      const cells = view.columns.map((column) => `<td>${escapeHtml(displayValue(row.cells[column]))}</td>`).join('')
      const links = [
        row.can.view ? `<a href="${escapeHtml(`${view.base}/${encodeURIComponent(row.id)}`)}">View</a>` : '',
        row.can.update ? `<a href="${escapeHtml(`${view.base}/${encodeURIComponent(row.id)}/edit`)}">Edit</a>` : '',
      ].filter((link) => link !== '')
      return `<tr>${cells}<td>${links.join(' ')}</td></tr>`
    })
    .join('\n')
  const prev = params.page > 1 ? `<a href="${escapeHtml(listHref(view.base, params, params.page - 1))}" rel="prev">Previous</a>` : ''
  const next = params.page < lastPage ? `<a href="${escapeHtml(listHref(view.base, params, params.page + 1))}" rel="next">Next</a>` : ''
  const create = view.canCreate ? `<p><a href="${escapeHtml(`${view.base}/create`)}">New record</a></p>` : ''
  const table =
    view.rows.length === 0
      ? '<p>No records found.</p>'
      : `<table><caption class="skip">${escapeHtml(view.title)}</caption><thead><tr>${head}<th scope="col"><span class="skip">Actions</span></th></tr></thead><tbody>\n${body}\n</tbody></table>`
  const body2 = `${create}${search}${table}<nav aria-label="Pages"><p>Page ${params.page} of ${lastPage} (${view.total} records) ${prev} ${next}</p></nav>`
  return layout({ title: view.title, nav: view.nav, body: body2, ...(view.flash === undefined ? {} : { flash: view.flash }) })
}

export interface ShowView {
  readonly title: string
  readonly base: string
  readonly nav: Nav
  readonly id: string
  readonly columns: readonly string[]
  readonly record: Readonly<Record<string, unknown>>
  readonly csrf: string
  readonly can: { readonly update: boolean; readonly delete: boolean }
}

export function renderShow(view: ShowView): string {
  const rows = view.columns.map((column) => `<dt>${escapeHtml(column)}</dt><dd>${escapeHtml(displayValue(view.record[column]))}</dd>`).join('')
  const edit = view.can.update ? `<a href="${escapeHtml(`${view.base}/${encodeURIComponent(view.id)}/edit`)}">Edit</a> ` : ''
  const del = view.can.delete ? renderDeleteForm(`${view.base}/${encodeURIComponent(view.id)}/delete`, view.csrf, 'Delete') : ''
  return layout({ title: view.title, nav: view.nav, body: `<dl>${rows}</dl><p>${edit}<a href="${escapeHtml(view.base)}">Back to list</a></p>${del}` })
}

/** The delete confirmation page: a GET that shows, never deletes. */
export function renderConfirmDelete(view: { readonly title: string; readonly nav: Nav; readonly base: string; readonly id: string; readonly csrf: string }): string {
  const action = `${view.base}/${encodeURIComponent(view.id)}/delete`
  return layout({ title: view.title, nav: view.nav, body: renderDeleteConfirm(action, view.csrf, `record ${view.id}`, `${view.base}/${encodeURIComponent(view.id)}`) })
}

export interface FormView {
  readonly title: string
  readonly nav: Nav
  readonly action: string
  readonly cancelHref: string
  readonly csrf: string
  readonly fields: readonly FieldSpec[]
  readonly values: Readonly<Record<string, unknown>>
  readonly errors: FieldErrors
  readonly submit: string
}

export function renderFormPage(view: FormView): string {
  const summary =
    Object.keys(view.errors).length === 0
      ? ''
      : `<div role="alert"><p>Fix the errors below.</p><ul>${Object.entries(view.errors)
          .map(([name, message]) => `<li><a href="#${escapeHtml(`f-${name}`)}">${escapeHtml(message)}</a></li>`)
          .join('')}</ul></div>`
  const form = renderForm({ action: view.action, csrf: view.csrf, fields: view.fields, values: view.values, errors: view.errors, submit: view.submit, cancelHref: view.cancelHref })
  return layout({ title: view.title, nav: view.nav, body: `${summary}${form}` })
}

/** A plain page for 403/404/etc. that shows no record data. */
export function renderMessage(title: string, message: string, nav: Nav): string {
  return layout({ title, nav, body: `<p>${escapeHtml(message)}</p>` })
}
