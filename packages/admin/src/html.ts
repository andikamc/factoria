import type { FieldErrors, FieldKind, FieldSpec } from './contracts.ts'

const ESCAPES: Readonly<Record<string, string>> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '`': '&#96;' }

/** Escapes every character that can leave a text or attribute context. */
export function escapeHtml(value: unknown): string {
  return String(value ?? '').replace(/[&<>"'`]/g, (ch) => ESCAPES[ch] ?? ch)
}

/**
 * Makes a user term safe for `LIKE`. Where backslash is the default escape character (PostgreSQL, MySQL)
 * the wildcards are escaped and match literally; elsewhere the builder emits no `ESCAPE` clause, so the
 * wildcards are dropped and can never widen the match.
 */
export function escapeLike(term: string, backslashEscapes: boolean): string {
  return backslashEscapes ? term.replace(/[\\%_]/g, (ch) => `\\${ch}`) : term.replace(/[%_]/g, '')
}

/** Maps a model column type to the form control it gets. An enum list turns it into a select. */
export function fieldKindFor(type: string, hasOptions: boolean): FieldKind {
  if (hasOptions) return 'select'
  switch (type) {
    case 'text':
      return 'textarea'
    case 'boolean':
      return 'checkbox'
    case 'integer':
    case 'bigint':
    case 'smallint':
    case 'decimal':
    case 'float':
    case 'double':
      return 'number'
    case 'timestamp':
    case 'datetime':
      return 'datetime-local'
    default:
      return 'text'
  }
}

/** Renders any stored value as display text; objects become JSON, null becomes empty. */
export function displayValue(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'object') {
    const json = (value as { toJSON?: () => unknown }).toJSON
    if (typeof json === 'function') return String(json.call(value))
    return JSON.stringify(value)
  }
  return String(value)
}

/** Value of a datetime-local input: `2026-11-04T10:00` from an ISO instant. */
function toLocalInput(value: unknown): string {
  return displayValue(value).replace(/(\.\d+)?(Z|[+-]\d\d:\d\d)$/, '').slice(0, 16)
}

export interface PageShell {
  readonly title: string
  readonly body: string
  readonly nav: readonly { readonly href: string; readonly label: string }[]
  readonly flash?: string
}

/** The shared page frame: a skip link, a labelled landmark nav and one `main`. */
export function layout(page: PageShell): string {
  const nav = page.nav.map((item) => `<li><a href="${escapeHtml(item.href)}">${escapeHtml(item.label)}</a></li>`).join('')
  const flash = page.flash === undefined ? '' : `<p role="status">${escapeHtml(page.flash)}</p>`
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(page.title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;margin:0;color:#111}main,nav{padding:1rem 1.5rem}a{color:#0b4fb3}:focus-visible{outline:3px solid #0b4fb3;outline-offset:2px}table{border-collapse:collapse;width:100%}th,td{border:1px solid #767676;padding:.5rem;text-align:left}.error{color:#a00}.skip{position:absolute;left:-999px}.skip:focus{left:1rem;top:1rem;background:#fff;padding:.5rem}button{min-height:2.5rem;min-width:2.5rem}</style>
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
<nav aria-label="Admin"><ul>${nav}</ul></nav>
<main id="main">
<h1>${escapeHtml(page.title)}</h1>
${flash}
${page.body}
</main>
</body>
</html>`
}

export interface FormInput {
  readonly action: string
  readonly csrf: string
  readonly fields: readonly FieldSpec[]
  readonly values: Readonly<Record<string, unknown>>
  readonly errors: FieldErrors
  readonly submit: string
  readonly cancelHref: string
}

/** A generated create/edit form; every control has a label, and an error is tied to it with `aria-describedby`. */
export function renderForm(input: FormInput): string {
  const rows = input.fields.map((field) => renderField(field, input.values[field.name], input.errors[field.name])).join('\n')
  return `<form method="post" action="${escapeHtml(input.action)}" novalidate>
<input type="hidden" name="_csrf" value="${escapeHtml(input.csrf)}">
${rows}
<p><button type="submit">${escapeHtml(input.submit)}</button> <a href="${escapeHtml(input.cancelHref)}">Cancel</a></p>
</form>`
}

function renderField(field: FieldSpec, value: unknown, error: string | undefined): string {
  const id = `f-${field.name}`
  const errId = `${id}-error`
  const attrs = ` id="${escapeHtml(id)}" name="${escapeHtml(field.name)}"${error === undefined ? '' : ` aria-invalid="true" aria-describedby="${escapeHtml(errId)}"`}${field.required ? ' required' : ''}`
  const message = error === undefined ? '' : `<span class="error" id="${escapeHtml(errId)}">${escapeHtml(error)}</span>`
  const label = `<label for="${escapeHtml(id)}">${escapeHtml(field.name)}</label>`
  let control: string
  switch (field.kind) {
    case 'textarea':
      control = `<textarea${attrs} rows="5">${field.secret ? '' : escapeHtml(displayValue(value))}</textarea>`
      break
    case 'checkbox':
      control = `<input type="checkbox"${attrs} value="1"${value === true || value === 1 || value === '1' ? ' checked' : ''}>`
      break
    case 'select': {
      const current = displayValue(value)
      const options = (field.options ?? []).map((option) => `<option value="${escapeHtml(option)}"${option === current ? ' selected' : ''}>${escapeHtml(option)}</option>`).join('')
      control = `<select${attrs}><option value="">—</option>${options}</select>`
      break
    }
    case 'number':
      control = `<input type="number" step="any"${attrs} value="${escapeHtml(displayValue(value))}">`
      break
    case 'datetime-local':
      control = `<input type="datetime-local"${attrs} value="${escapeHtml(toLocalInput(value))}">`
      break
    default:
      control = `<input type="${field.secret ? 'password' : 'text'}" autocomplete="off"${attrs} value="${field.secret ? '' : escapeHtml(displayValue(value))}">`
  }
  return `<p>${label}<br>${control}${message === '' ? '' : `<br>${message}`}</p>`
}

/**
 * Link to the delete confirmation page. Deleting takes two steps without JavaScript: this
 * GET shows the confirmation, and only its POST with `confirm=yes` deletes. A GET never deletes.
 */
export function renderDeleteForm(action: string, _csrf: string, label: string): string {
  return `<p><a href="${escapeHtml(action)}">${escapeHtml(label)}</a></p>`
}

/** The confirmation step: names the record, POSTs `confirm=yes` with the CSRF token, or goes back. */
export function renderDeleteConfirm(action: string, csrf: string, what: string, cancelHref: string): string {
  return `<form method="post" action="${escapeHtml(action)}"><p id="confirm-text">Delete ${escapeHtml(what)}? This cannot be undone.</p><input type="hidden" name="_csrf" value="${escapeHtml(csrf)}"><input type="hidden" name="confirm" value="yes"><button type="submit" aria-describedby="confirm-text">Delete</button> <a href="${escapeHtml(cancelHref)}">Cancel</a></form>`
}
