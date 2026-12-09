import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from '@factoria-js/support/fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { FactoriaError } from '@factoria-js/core'
import { http } from '@factoria-js/http'
import { createTestApp } from '@factoria-js/testing'
import { createI18nManager, i18n, negotiateLocale, parseAcceptLanguage } from '../src/index.ts'

const PLURAL = '.input {$count :number}\n.match $count\none {{{$count} item}}\n* {{{$count} items}}'

async function withLangDir(files: Record<string, unknown>, run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'fct-i18n-'))
  try {
    await mkdir(join(dir, 'lang'))
    for (const [name, content] of Object.entries(files)) await writeFile(join(dir, 'lang', `${name}.json`), JSON.stringify(content))
    await run(join(dir, 'lang'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('id-ID formats money as Rp 1.250.001', () => {
  const manager = createI18nManager({ defaultLocale: 'en' })
  // CLDR separates the symbol from the amount with a no-break space (U+00A0), which renders as `Rp 1.250.001`.
  assert.equal(manager.for('id-ID').money(1250001, 'IDR'), 'Rp\u00a01.250.001')
  assert.equal(manager.for('en-US').money(1250001.5, 'USD'), '$1,250,001.50')
  assert.equal(manager.for('de-DE').money(1250001.5, 'EUR'), '1.250.001,50\u00a0€')
  assert.equal(manager.for('id-ID').number(1250001.5), '1.250.001,5')
})

test('date, list and relative follow the locale', () => {
  const manager = createI18nManager({ defaultLocale: 'en', timeZone: 'UTC' })
  const when = new Date('2026-11-04T07:30:00Z')
  assert.equal(manager.for('en-US').date(when, 'long'), 'November 4, 2026')
  assert.equal(manager.for('id-ID').date(when, 'long'), '4 November 2026')
  assert.match(manager.for('id-ID').date('2026-01-05T00:00:00Z', 'full'), /^Senin, 0?5 Januari 2026$/)
  assert.equal(manager.for('en-US').date(Date.UTC(2026, 10, 4), 'short'), '11/4/26')
  assert.match(manager.for('en-US').dateTime(when, 'medium'), /Nov 4, 2026.*7:30/)

  assert.equal(manager.for('en-US').list(['a', 'b', 'c']), 'a, b, and c')
  assert.equal(manager.for('id-ID').list(['a', 'b', 'c']), 'a, b, dan c')
  assert.equal(manager.for('en-US').list(['a', 'b'], 'disjunction'), 'a or b')

  const now = new Date('2026-11-04T12:00:00Z')
  assert.equal(manager.for('en-US').relative(new Date('2026-11-01T12:00:00Z'), now), '3 days ago')
  assert.equal(manager.for('en-US').relative(new Date('2026-11-04T14:00:00Z'), now), 'in 2 hours')
  assert.equal(manager.for('en-US').relative(now, now), 'now')
  assert.equal(manager.for('en-US').relative(new Date('2026-11-05T12:00:00Z'), now), 'tomorrow')
  assert.equal(manager.for('id-ID').relative(new Date('2026-11-01T12:00:00Z'), now), '3 hari yang lalu')
  assert.equal(manager.for('en-US').relative(new Date('2024-11-04T12:00:00Z'), now), '2 years ago')
})

test('plural selection follows each language: id has only "other", en has one/other', () => {
  assert.deepEqual(new Intl.PluralRules('id').resolvedOptions().pluralCategories, ['other'])
  assert.deepEqual(new Intl.PluralRules('en').resolvedOptions().pluralCategories.toSorted(), ['one', 'other'])

  const manager = createI18nManager({ defaultLocale: 'en', strict: true, messages: { en: { items: PLURAL }, id: { items: PLURAL }, ru: { items: '.input {$count :number}\n.match $count\none {{{$count} штука}}\nfew {{{$count} штуки}}\n* {{{$count} штук}}' } } })
  const en = manager.for('en')
  assert.deepEqual([0, 1, 2, 5].map((count) => en.t('items', { count })), ['0 items', '1 item', '2 items', '5 items'])
  // In Indonesian the "one" branch can never be chosen: 1 is "other".
  const id = manager.for('id')
  assert.deepEqual([0, 1, 2, 5].map((count) => id.t('items', { count })), ['0 items', '1 items', '2 items', '5 items'])
  const ru = manager.for('ru')
  assert.deepEqual([1, 2, 5, 21].map((count) => ru.t('items', { count })), ['1 штука', '2 штуки', '5 штук', '21 штука'])
})

test('lang/<locale>.json files are loaded, nested keys are dotted, values interpolate', async () => {
  await withLangDir(
    {
      en: { greeting: 'Hello {$name}!', cart: { items: PLURAL }, only_en: 'Only in English' },
      id: { greeting: 'Halo {$name}!', cart: { items: '.input {$count :number}\n.match $count\n* {{{$count} barang}}' } },
    },
    async (langDir) => {
      const manager = createI18nManager({ defaultLocale: 'en', langDir, strict: true })
      assert.deepEqual([...manager.locales].toSorted(), ['en', 'id'])
      const id = manager.for('id-ID')
      assert.equal(id.t('greeting', { name: 'Ani' }).replace(/[\u2066-\u2069]/g, ''), 'Halo Ani!')
      assert.equal(id.t('cart.items', { count: 1250001 }), '1.250.001 barang')
      assert.equal(manager.for('en').t('cart.items', { count: 1 }), '1 item')
      // A key missing from id falls back to the fallback locale's catalog.
      assert.equal(id.t('only_en'), 'Only in English')
      assert.equal(id.has('only_en'), true)
      assert.equal(id.has('nope'), false)
    },
  )
})

test('a missing key throws FCT_E111 in strict mode and returns the key otherwise', () => {
  const strict = createI18nManager({ defaultLocale: 'en', strict: true, messages: { en: { known: 'ok' } } })
  assert.throws(() => strict.for('id').t('unknown.key'), (error: unknown) => error instanceof FactoriaError && error.code === 'FCT_E111' && error.status === 500)
  assert.equal(strict.for('id').t('known'), 'ok')
  const lenient = createI18nManager({ defaultLocale: 'en', messages: { en: { known: 'ok' } } })
  assert.equal(lenient.for('id').t('unknown.key'), 'unknown.key')
  assert.throws(() => createI18nManager({ defaultLocale: 'en', strict: true, messages: { en: { bad: '.match {{oops' } } }).for('en').t('bad'), (error: unknown) => error instanceof FactoriaError && error.code === 'FCT_E111')
})

test('catalog lookups do not reach prototype properties', () => {
  const manager = createI18nManager({ defaultLocale: 'en', strict: true, messages: { en: { ok: 'fine' } } })
  for (const key of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
    assert.throws(() => manager.for('en').t(key), (error: unknown) => error instanceof FactoriaError && error.code === 'FCT_E111', key)
  }
})

test('Accept-Language negotiation: quality order, language fallback, siblings, default', () => {
  assert.deepEqual(parseAcceptLanguage('fr;q=0.5, id-ID, en;q=0.8, *;q=0.1, xx;q=0'), ['id-ID', 'en', 'fr'])
  assert.deepEqual(parseAcceptLanguage(null), [])
  assert.deepEqual(parseAcceptLanguage('<script>, en;q=abc'), ['en'])
  const supported = ['en', 'id', 'pt-BR']
  assert.equal(negotiateLocale('id-ID,id;q=0.9,en;q=0.8', supported, 'en'), 'id')
  assert.equal(negotiateLocale('fr, en;q=0.5', supported, 'id'), 'en')
  assert.equal(negotiateLocale('pt-PT', supported, 'en'), 'pt-BR')
  assert.equal(negotiateLocale('PT-br', supported, 'en'), 'pt-BR')
  assert.equal(negotiateLocale('ja', supported, 'en'), 'en')
  assert.equal(negotiateLocale(undefined, supported, 'id'), 'id')
  assert.equal(negotiateLocale('x'.repeat(2000), supported, 'en'), 'en')
})

test('the plugin sets ctx.locale and ctx.i18n from Accept-Language', async () => {
  await using app = await createTestApp({
    plugins: [http(), i18n({ defaultLocale: 'en', locales: ['en', 'id'], langDir: join(tmpdir(), 'fct-i18n-none'), messages: { en: { total: 'Total: {$amount}' }, id: { total: 'Jumlah: {$amount}' } } })],
    routes: (router) => {
      router.get('/price', (ctx) => ({ locale: ctx.locale, price: ctx.i18n.money(1250001, 'IDR'), total: ctx.i18n.t('total', { amount: ctx.i18n.number(5) }).replace(/[\u2066-\u2069]/g, '') }))
    },
  })
  ;(await app.http.get('/price', { headers: { 'accept-language': 'id-ID,id;q=0.9,en;q=0.5' } })).assertJson({ locale: 'id', price: 'Rp\u00a01.250.001', total: 'Jumlah: 5' })
  ;(await app.http.get('/price', { headers: { 'accept-language': 'fr-FR' } })).assertJson({ locale: 'en', total: 'Total: 5' })
  ;(await app.http.get('/price')).assertJson({ locale: 'en' })
  assert.deepEqual(app.app.container.make('i18n').locales, ['en', 'id'])
})
