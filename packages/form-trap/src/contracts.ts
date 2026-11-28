import type { HttpContext, Logger } from '@factoria-js/core'

/**
 * Public types of `@factoria-js/form-trap`: spam protection for HTML forms with a hidden trap field and a
 * minimum fill time. Locked once written: change them only with an ADR.
 */

/** Why a submission was treated as spam. */
export type FormTrapReason = 'trap-missing' | 'trap-filled' | 'time-missing' | 'time-invalid' | 'too-fast'

/** What happens to a submission caught by the trap. */
export type FormTrapResponse = 'blank' | 'reject' | ((ctx: HttpContext, reason: FormTrapReason) => Response | Promise<Response>)

/** Options of the `formTrap()` plugin and of {@link createFormTrap}. */
export interface FormTrapOptions {
  /** Turn the check off (e.g. in tests) while keeping the fields in the markup. Default `true`. */
  readonly enabled?: boolean
  /**
   * Name of the hidden text field that people leave empty and bots fill in. Pick something a bot wants
   * to fill. Default `website_url`.
   */
  readonly fieldName?: string
  /**
   * Append a random suffix to the trap field name on every render (`website_url_k3Jd…`), so a bot cannot
   * learn the name once and skip it. Default `true`.
   */
  readonly randomizeFieldName?: boolean
  /** Name of the hidden field holding the encrypted render time. Default `form_trap_time`. */
  readonly timeFieldName?: string
  /** A form sent sooner than this many seconds after it was rendered is spam. `0` turns the check off. Default `1`. */
  readonly minSeconds?: number
  /**
   * `'blank'` (default) answers 200 with an empty body, so a bot learns nothing. `'reject'` answers
   * FCT_E137 (422, problem+json). A function builds its own response.
   */
  readonly respond?: FormTrapResponse
  /** Called for every caught submission, after it is logged. */
  readonly onSpam?: (ctx: HttpContext, reason: FormTrapReason) => void | Promise<void>
  /** Receives a warning for every caught submission. The plugin passes its own logger. */
  readonly logger?: Logger
}

/** The two hidden fields of one rendered form. */
export interface FormTrapFields {
  /** Name of the trap field; its value must stay empty. */
  readonly fieldName: string
  /** Name of the time field. */
  readonly timeFieldName: string
  /** Encrypted render time, the value of the time field. */
  readonly time: string
}

/** The form trap service, bound as `formTrap` in the container. */
export interface FormTrap {
  /** Fresh field names and an encrypted render time, for forms not rendered by `@factoria-js/template`. */
  fields(): FormTrapFields
  /** The hidden fields as HTML, wrapped in a `hidden` element (no inline style, so a strict CSP is fine). */
  html(): string
  /** Checks submitted fields; `undefined` means they look human. */
  check(input: Readonly<Record<string, unknown>>): FormTrapReason | undefined
}
