import { FactoriaError } from '@factoria-js/core'

/** `BlogPost` → `blog-post`; `post` → `post`. */
export function kebab(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase()
}

/** `blog-post` → `blogPost`; `report:daily` → `reportDaily`. */
export function camel(name: string): string {
  return name.replace(/[-:]+([a-z0-9])/g, (_, char: string) => char.toUpperCase())
}

/** `blog-post` → `BlogPost`. */
export function pascal(name: string): string {
  const value = camel(name)
  return value.charAt(0).toUpperCase() + value.slice(1)
}

/**
 * A class-style name (`Post`, `BlogPost`, `PostController`). Letters and digits only, starting
 * with a letter, so the name is also a safe identifier, file name and string literal in templates.
 */
export function classStyleName(raw: unknown, suffix: string, what: string): { readonly slug: string; readonly base: string } {
  const name = String(raw ?? '').trim()
  if (!/^[A-Za-z][A-Za-z0-9]*$/.test(name)) {
    throw new FactoriaError('FCT_E061', `Invalid ${what} name "${name}". Use letters and digits, starting with a letter (e.g. Post or BlogPost).`)
  }
  const base = name.endsWith(suffix) && name.length > suffix.length ? name.slice(0, -suffix.length) : name
  return { slug: kebab(base), base: pascal(kebab(base)) }
}

/** A kebab-case name (`audit`, `request-id`). */
export function kebabName(raw: unknown, what: string): string {
  const name = String(raw ?? '').trim()
  if (!/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(name)) {
    throw new FactoriaError('FCT_E061', `Invalid ${what} name "${name}". Use lowercase letters, digits and "-", starting with a letter (e.g. request-id).`)
  }
  return name
}
