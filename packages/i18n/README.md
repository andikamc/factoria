# @factoria-js/i18n

Formatting with `Intl` for the request's locale, and translations written in MessageFormat 2. No runtime dependencies: the message compiler sits on `Intl.PluralRules`.

It accepts the part of MessageFormat 2 the catalogs use: placeholders (`Hello {$name}!`), the `:number`, `:integer` and `:string` annotations, and plural/select through `.input {$count :number}` / `.match $count` with `zero one two few many other` and the `*` fallback. A message using anything else raises `FCT_E111` at first use, so a broken catalog fails loudly instead of printing raw braces. `compileMessage()` is exported to precompile a catalog once. Compare it with `messageformat` when a catalog needs the rest of the syntax.

## Set up

```ts
import { i18n } from '@factoria-js/i18n'

export const plugin = i18n({
  defaultLocale: 'en',
  fallbackLocale: 'en', // used when the requested locale lacks a key
  langDir: 'lang', // lang/en.json, lang/id.json, …
  strict: true, // a missing key throws FCT_E111 instead of returning the key
})
```

The plugin binds `'i18n'` and adds two fields to every request: `ctx.locale` (negotiated from `Accept-Language`) and `ctx.i18n` (a translator for it).

```ts
import type { HttpContext } from '@factoria-js/core'
import '@factoria-js/i18n'

export function invoice(ctx: HttpContext) {
  return {
    locale: ctx.locale,
    total: ctx.i18n.money(1250001, 'IDR'), // "Rp 1.250.001" for id-ID, "IDR 1,250,001.00" for en-US
    when: ctx.i18n.date(new Date(), 'long'),
    tags: ctx.i18n.list(['a', 'b', 'c']), // "a, b, dan c" for id, "a, b, and c" for en
    ago: ctx.i18n.relative(Date.now() - 3 * 86_400_000), // "3 hari yang lalu"
  }
}
```

Formatting comes from `Intl`, so it needs no data files: `money(amount, currency)`, `number(value, options?)`, `date(value, style)` and `dateTime(value, style)` (`short`, `medium`, `long`, `full`), `list(items, type?)`, `relative(value)`.

## Translations

`lang/<locale>.json` holds one catalog per locale. Nested keys are dotted (`cart.items`). Messages are MessageFormat 2.

```json
{
  "greeting": "Halo {$name}!",
  "cart": {
    "items": ".input {$count :number}\n.match $count\none {{{$count} item}}\n* {{{$count} items}}"
  }
}
```

Plural categories come from the language's CLDR rules, so the same message works everywhere: English picks `one` or `other`, Indonesian has only `other`, Russian also has `few` and `many`.

```ts
import { createI18nManager } from '@factoria-js/i18n'

const plural = '.input {$count :number}\n.match $count\none {{{$count} item}}\n* {{{$count} items}}'
const manager = createI18nManager({ defaultLocale: 'en', messages: { en: { items: plural }, id: { items: plural } } })

export const english = manager.for('en').t('items', { count: 1 }) // "1 item"
export const indonesian = manager.for('id').t('items', { count: 1 }) // "1 items": id has no "one"
```

- **Fallback:** a key missing from the locale is looked up in `fallbackLocale`.
- **Missing everywhere:** the key itself is returned, or `FCT_E111` in `strict` mode.
- **Messages in code:** `messages` takes catalogs directly and wins over files.

## Locale negotiation

`manager.negotiate(acceptLanguage)` returns the best supported locale: tags are tried in quality order; for each an exact match, then the bare language (`id-ID` → `id`), then any locale of the same language (`pt-PT` → `pt-BR`); otherwise the default.
