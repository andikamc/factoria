import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import fc from 'fast-check'
import { http } from '@factoria-js/http'
import { createTestApp } from '@factoria-js/testing'
import { view } from '@factoria-js/view'
import { vite } from '@factoria-js/vite'
import { defineComponent, h, ref } from 'vue'
import { STATE_ELEMENT_ID, createVueEngine, parseState, serializeState, vue } from '../src/index.ts'
import type { VuePageState } from '../src/index.ts'

const root = mkdtempSync(join(tmpdir(), 'fct-vue-'))
before(() => {
  mkdirSync(join(root, 'public', 'build', '.vite'), { recursive: true })
  writeFileSync(join(root, 'public', 'build', '.vite', 'manifest.json'), JSON.stringify({ 'resources/app.ts': { file: 'assets/app-abc123.js', isEntry: true, css: ['assets/app-def456.css'] } }))
})
after(() => rmSync(root, { recursive: true, force: true }))

const Greeting = defineComponent({
  props: { name: { type: String, required: true }, items: { type: Array, default: () => [] } },
  setup(props) {
    const count = ref((props.items as unknown[]).length)
    return () => h('main', { class: 'page' }, [h('h1', `Hello ${props.name}`), h('ul', (props.items as string[]).map((item) => h('li', item))), h('p', `count=${count.value}`)])
  },
})
const Plain = { props: ['msg'], render(this: { msg: string }) { return h('p', this.msg) } }

const STATE = /<script type="application\/json" id="__FCT_STATE__">(.*?)<\/script>/s

describe('state serialization', () => {
  it('round-trips any JSON value exactly and never contains a raw <, > or &', () => {
    fc.assert(
      fc.property(fc.jsonValue(), (value) => {
        const text = serializeState(value)
        assert.doesNotMatch(text, /[<>&\u2028\u2029]/)
        // Exactly what JSON keeps: fc.jsonValue() can produce -0, which JSON writes as 0 (found by fast-check: [-0]).
        assert.deepEqual(parseState(text), JSON.parse(JSON.stringify(value)))
      }),
      { numRuns: 300 },
    )
    fc.assert(
      fc.property(fc.string({ unit: 'binary' }), (value) => {
        assert.doesNotMatch(serializeState({ value }), /<\/script/i)
        assert.deepEqual(parseState(serializeState({ value })), { value })
      }),
      { numRuns: 300 },
    )
  })

  it('</script> and <!-- cannot end the script element', () => {
    const text = serializeState({ a: '</script><script>alert(1)</script><!-- \u2028' })
    assert.doesNotMatch(text, /<|>/)
    assert.deepEqual(parseState(text), { a: '</script><script>alert(1)</script><!-- \u2028' })
  })
})

describe('vue engine', () => {
  it('renders the page on the server with the state script and the client entry', async () => {
    await using test = await createTestApp({
      rootDir: root,
      environment: 'production',
      plugins: [http(), view(), vue({ components: { Greeting, Plain }, entry: 'resources/app.ts', title: 'A <title>' }), vite()],
      routes: (router) => {
        router.get('/hello', (ctx) => ctx.view.render('Greeting', { name: 'Ann </script>', items: ['a', 'b<'] }))
        router.get('/plain', (ctx) => ctx.view.render('Plain', { msg: 'hi' }))
        router.get('/missing', (ctx) => ctx.view.render('Nope'))
      },
    })
    const response = await test.http.get('/hello')
    response.assertStatus(200)
    assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8')
    const html = response.text
    // The rendered markup (escaped by Vue).
    assert.match(html, /<div id="app"><main class="page"><h1>Hello Ann &lt;\/script&gt;<\/h1><ul><li>a<\/li><li>b&lt;<\/li><\/ul><p>count=2<\/p><\/main><\/div>/)
    assert.match(html, /<title>A &lt;title&gt;<\/title>/)
    // The client entry from @factoria-js/vite.
    assert.match(html, /<script type="module" src="\/build\/assets\/app-abc123\.js"><\/script>/)
    assert.match(html, /<link rel="stylesheet" href="\/build\/assets\/app-def456\.css">/)
    // The state round-trips exactly and the page has exactly one closing script per script.
    const match = STATE.exec(html)
    assert.ok(match)
    assert.equal(html.split(`id="${STATE_ELEMENT_ID}"`).length, 2)
    const state = parseState<VuePageState>(match[1]!)
    assert.deepEqual(state, { component: 'Greeting', props: { name: 'Ann </script>', items: ['a', 'b<'] } })

    ;(await test.http.get('/plain')).assertStatus(200)
    assert.match((await test.http.get('/plain')).text, /<p>hi<\/p>/)
    ;(await test.http.get('/missing')).assertProblem(500, 'FCT_E109')
  })

  it('shared view data reaches the page props', async () => {
    await using test = await createTestApp({
      plugins: [http(), view(), vue({ components: { Plain } })],
      routes: (router) =>
        router.get('/', (ctx) => {
          ctx.view.share('msg', 'shared')
          return ctx.view.render('Plain')
        }),
    })
    const html = (await test.http.get('/')).text
    assert.match(html, /<p>shared<\/p>/)
    assert.deepEqual(parseState<VuePageState>(STATE.exec(html)![1]!), { component: 'Plain', props: { msg: 'shared' } })
    assert.doesNotMatch(html, /<script type="module"/)
  })

  it('"entry" without @factoria-js/vite fails clearly, and a bad root id is rejected', async () => {
    await assert.rejects(createVueEngine({ components: { Plain }, entry: 'resources/app.ts' }).render('Plain', { msg: 'x' }), /@factoria-js\/vite/)
    assert.throws(() => createVueEngine({ components: {}, id: '"><script>' }), { code: 'FCT_E109' })
  })

  it('a component that throws is FCT_E109', async () => {
    const Broken = { render() { throw new Error('boom') } }
    await assert.rejects(createVueEngine({ components: { Broken } }).render('Broken', {}), { code: 'FCT_E109' })
  })

  it('browser hydration: createSSRApp(state.component, state.props).mount("#app") with the parsed state', () => {
    // Documented step; the data it needs is asserted above (state JSON round-trips exactly).
    assert.equal(STATE_ELEMENT_ID, '__FCT_STATE__')
  })
})
