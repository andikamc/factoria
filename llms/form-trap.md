# @factoria-js/form-trap

- **Version**: `1.2.0`
- **Directory**: `packages/form-trap`
- **Description**: Factoria form trap: honeypot field and minimum fill time against form spam bots (inspired by spatie/laravel-honeypot)

## README

# @factoria-js/form-trap

Keeps spam bots out of HTML forms with two cheap checks and no CAPTCHA:

- **Trap field.** A hidden text field people never see. Bots fill in every field they find, so a value
  there means a bot.
- **Fill time.** The render time is sent in a second hidden field, encrypted with `APP_KEY`. A form sent
  back sooner than `minSeconds` was not filled in by a person.

No runtime dependencies. Works on every HTTP driver (node, Fastify, Hono).

```ts
import { formTrap } from '@factoria-js/form-trap'
import { http } from '@factoria-js/http'

export const plugins = [
  http(),
  formTrap({ minSeconds: 2 }),
]
```

The plugin registers the named middleware `formTrap`. Put it on the routes that receive the form:

```ts
import { post } from '@factoria-js/http'

export const contact = post('/contact', { use: ['formTrap'] }, () => ({ sent: true }))
```

Add the fields inside the form with the `@formTrap` directive of `@factoria-js/template`:

```html
<form method="post" action="/contact">
  @csrf
  @formTrap
  <input name="email" type="email">
  <button>Send</button>
</form>
```

Not using `@factoria-js/template`? Get the markup from the service with `container.make('formTrap').html()`,
or the bare names and value from `.fields()` for a Vue or Inertia form.

## What a caught submission gets

Only `POST`, `PUT`, `PATCH` and `DELETE` are checked. A caught submission never reaches the handler; it is
logged with `logger.warn('form-trap: …', { reason })` and then answered as `respond` says:

| `respond`          | Answer                                                                                      |
| ------------------ | ------------------------------------------------------------------------------------------- |
| `'blank'` (default) | `200` with an empty body, so the bot learns nothing.                                       |
| `'reject'`         | `422` `FCT_E137` as `application/problem+json`, with `meta.reason`.                         |
| a function         | `(ctx, reason) => Response`, e.g. a redirect back to the form.                              |

`reason` is one of `trap-filled`, `trap-missing`, `too-fast`, `time-missing` or `time-invalid`. Use
`onSpam(ctx, reason)` to count or report them.

## Options

| Option               | Default          | Meaning                                                                                       |
| -------------------- | ---------------- | --------------------------------------------------------------------------------------------- |
| `enabled`            | `true`           | `false` keeps the fields in the markup but lets everything through (handy in tests).          |
| `fieldName`          | `website_url`    | Base name of the trap field. Pick a name a bot wants to fill.                                 |
| `randomizeFieldName` | `true`           | Adds a random suffix on every render, so a bot cannot learn the name once and skip it.        |
| `timeFieldName`      | `form_trap_time` | Name of the encrypted render-time field.                                                       |
| `minSeconds`         | `1`              | A form sent sooner than this is spam. `0` turns the time check off.                            |
| `respond`            | `'blank'`        | See above.                                                                                    |
| `onSpam`             | none             | Called for every caught submission.                                                           |

## Notes

- The time field is encrypted with `APP_KEY` and bound to its own purpose, so it can neither be read, forged,
  nor replaced by another encrypted value of the app. `APP_KEY` must be set (`fct check` reports it).
- The fields sit in a `<div hidden aria-hidden="true">` with `tabindex="-1"`: invisible, skipped by
  screen readers and by Tab, with no inline style, so a strict Content-Security-Policy is fine.
- The middleware reads urlencoded, multipart and JSON bodies from a clone, so your route's `body` schema still
  sees the whole body. The trap and time fields stay in it: leave them out of the schema or ignore them.
- This stops untargeted bots, not a person or a bot written for your site. Combine it with `rateLimit`
  from `@factoria-js/security` for that.

## Credit

The idea and the shape of this package are inspired by
[spatie/laravel-honeypot](https://github.com/spatie/laravel-honeypot) by [Spatie](https://spatie.be), the
honeypot package for Laravel (MIT licence). `@factoria-js/form-trap` is a separate implementation written for
Factoria: no code was copied.

## Public entry point

`packages/form-trap/src/index.ts`

```ts
/**
 * Public API of `@factoria-js/form-trap`: a hidden trap field plus a minimum fill time that keep spam bots
 * out of HTML forms. Inspired by spatie/laravel-honeypot (https://github.com/spatie/laravel-honeypot).
 */
// Type-only and erased on emit: the module augmentations of these packages (middleware, view helpers) must be
// reachable when this package is built on its own (see @factoria-js/security's index for the full reason).
// oxlint-disable unicorn/require-module-specifiers
import type {} from '@factoria-js/http'
// oxlint-enable unicorn/require-module-specifiers
export type * from './contracts.ts'
export { formTrapMiddleware } from './middleware.ts'
export { formTrap } from './plugin.ts'
export { createFormTrap } from './trap.ts'
```
