import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, mkdirSync, writeFileSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { createEncrypter } from '../../core/src/crypto.ts'
import { createHttpServer, http } from '@factoria-js/http'
import { template } from '@factoria-js/template'
import { createTestApp, fakeTime } from '@factoria-js/testing'
import { view } from '@factoria-js/view'
import { fastify } from '../../fastify/src/index.ts'
import { createFormTrap, formTrap } from '../src/index.ts'
import type { FormTrapOptions } from '../src/index.ts'

const APP_KEY = `base64:${randomBytes(32).toString('base64')}`
const processEnv = { APP_KEY }

/** Pulls the field names and values out of `trap.html()` / `@formTrap` markup. */
function parseFields(html: string): Record<string, string> {
  return Object.fromEntries([...html.matchAll(/name="([^"]+)" value="([^"]*)"/g)].map((match) => [match[1]!, match[2]!]))
}

async function appWith(options: FormTrapOptions = {}) {
  return createTestApp({
    processEnv,
    plugins: [http(), formTrap(options)],
    routes: (router) => router.post('/contact', { use: ['formTrap'] }, () => ({ sent: true })),
  })
}

describe('createFormTrap', () => {
  const encrypter = createEncrypter({ key: APP_KEY })

  it('accepts an untouched form sent after minSeconds', () => {
    using time = fakeTime()
    const trap = createFormTrap(encrypter)
    const fields = parseFields(trap.html())
    time.advance('2s')
    assert.equal(trap.check(fields), undefined)
  })

  it('catches a filled trap, a missing trap, a fast send and a forged or missing time', () => {
    using time = fakeTime()
    const trap = createFormTrap(encrypter, { minSeconds: 3 })
    const fields = parseFields(trap.html())
    const trapName = Object.keys(fields).find((name) => name.startsWith('website_url_'))!
    assert.equal(trap.check({ ...fields, [trapName]: 'https://spam.example' }), 'trap-filled')
    assert.equal(trap.check({ form_trap_time: fields.form_trap_time }), 'trap-missing')
    assert.equal(trap.check(fields), 'too-fast')
    assert.equal(trap.check({ [trapName]: '' }), 'time-missing')
    assert.equal(trap.check({ [trapName]: '', form_trap_time: 'not-a-payload' }), 'time-invalid')
    // An APP_KEY payload made for another purpose does not pass as a render time.
    assert.equal(trap.check({ [trapName]: '', form_trap_time: encrypter.encrypt('0', 'session') }), 'time-invalid')
    time.advance('3s')
    assert.equal(trap.check(fields), undefined)
  })

  it('randomizes the trap name per render unless told not to, and minSeconds 0 skips the time check', () => {
    const trap = createFormTrap(encrypter)
    assert.notEqual(trap.fields().fieldName, trap.fields().fieldName)
    const fixed = createFormTrap(encrypter, { randomizeFieldName: false, fieldName: 'nickname', minSeconds: 0 })
    assert.equal(fixed.fields().fieldName, 'nickname')
    assert.equal(fixed.check({ nickname: '' }), undefined)
    assert.equal(fixed.check({ nickname: ['', 'x'] }), 'trap-filled')
  })

  it('renders hidden, unfocusable fields with no inline style', () => {
    const html = createFormTrap(encrypter).html()
    assert.match(html, /^<div hidden aria-hidden="true">/)
    assert.doesNotMatch(html, /style=/)
    assert.match(html, /tabindex="-1"/)
  })

  it('refuses bad options when the plugin is created', () => {
    assert.throws(() => formTrap({ fieldName: 'bad name' }), /fieldName/)
    assert.throws(() => formTrap({ fieldName: 'same', timeFieldName: 'same' }), /must differ/)
    assert.throws(() => formTrap({ minSeconds: -1 }), /minSeconds/)
  })
})

function renderedFields(test: Awaited<ReturnType<typeof appWith>>) {
  return parseFields(test.app.container.make('formTrap').html())
}

describe('formTrap middleware', () => {
  it('lets a human form through and answers a bot with an empty 200 by default', async () => {
    using time = fakeTime()
    await using test = await appWith()
    const form = renderedFields(test)
    time.advance('2s')
    ;(await test.http.post('/contact', { form: { ...form, message: 'hi' } })).assertStatus(200).assertJson({ sent: true })

    const trapName = Object.keys(form).find((name) => name.startsWith('website_url_'))!
    const bot = await test.http.post('/contact', { form: { ...form, [trapName]: 'buy now' } })
    bot.assertStatus(200)
    assert.equal(bot.text, '')
    assert.equal(test.logs.find('warn', 'form-trap')[0]?.reason, 'trap-filled')
  })

  it("respond: 'reject' answers FCT_E137 and onSpam is told the reason", async () => {
    const seen: string[] = []
    await using test = await appWith({ respond: 'reject', onSpam: (_ctx, reason) => void seen.push(reason) })
    const form = renderedFields(test)
    ;(await test.http.post('/contact', { form })).assertProblem(422, 'FCT_E137')
    ;(await test.http.post('/contact', { json: { message: 'no trap' } })).assertProblem(422, 'FCT_E137')
    assert.deepEqual(seen, ['too-fast', 'trap-missing'])
  })

  it('checks JSON bodies too, and enabled: false lets everything through', async () => {
    using time = fakeTime()
    await using test = await appWith({ respond: 'reject' })
    const form = renderedFields(test)
    time.advance('2s')
    ;(await test.http.post('/contact', { json: form })).assertStatus(200)
    await using off = await appWith({ enabled: false })
    ;(await off.http.post('/contact', { json: {} })).assertStatus(200).assertJson({ sent: true })
  })
})

describe('@formTrap directive', () => {
  it('renders the fields, and a form posted from them passes once minSeconds is over', async () => {
    using time = fakeTime()
    const root = mkdtempSync(join(tmpdir(), 'form-trap-'))
    mkdirSync(join(root, 'views'))
    writeFileSync(join(root, 'views', 'contact.tpl.html'), '<form method="post">@formTrap<button>Send</button></form>')
    await using test = await createTestApp({
      processEnv,
      plugins: [http(), view(), template({ viewsDir: join(root, 'views'), cacheDir: join(root, 'cache'), watch: false }), formTrap({ respond: 'reject' })],
      routes: (router) => {
        router.get('/contact', (ctx) => ctx.view.render('contact'))
        router.post('/contact', { use: ['formTrap'] }, () => ({ sent: true }))
      },
    })
    const page = await test.http.get('/contact')
    page.assertStatus(200)
    assert.match(page.text, /<form method="post"><div hidden aria-hidden="true"><input type="text" name="website_url_/)
    const form = parseFields(page.text)
    ;(await test.http.post('/contact', { form })).assertProblem(422, 'FCT_E137')
    time.advance('1s')
    ;(await test.http.post('/contact', { form })).assertStatus(200)
  })
})

describe('on the fastify driver', () => {
  it('blocks a bot and passes a human through a real Fastify server', async () => {
    const testApp = await createTestApp({
      processEnv,
      // Long enough that a slow CI runner cannot take more than minSeconds between html() and the first post
      // (50 ms did: the bot post arrived late and passed as a human). The fake clock cannot drive a real server.
      plugins: [http(), formTrap({ respond: 'reject', minSeconds: 1 })],
      routes: (router) => router.post('/contact', { use: ['formTrap'] }, () => ({ sent: true })),
    })
    const server = await createHttpServer(testApp.app, { driver: fastify(), host: '127.0.0.1', port: 0 })
    try {
      const { port } = await server.listen()
      const form = parseFields(testApp.app.container.make('formTrap').html())
      const post = (body: Record<string, string>) =>
        fetch(`http://127.0.0.1:${port}/contact`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body) })
      const tooFast = await post(form)
      assert.equal(tooFast.status, 422)
      assert.equal(((await tooFast.json()) as { code: string }).code, 'FCT_E137')
      await new Promise((resolve) => setTimeout(resolve, 1050))
      const human = await post(form)
      assert.equal(human.status, 200)
      assert.deepEqual(await human.json(), { sent: true })
    } finally {
      await server.close(2000)
      await testApp.close()
    }
  })
})
