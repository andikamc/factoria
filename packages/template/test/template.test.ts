import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import fc from 'fast-check'
import { http } from '@factoria-js/http'
import { security } from '@factoria-js/security'
import { createTestApp } from '@factoria-js/testing'
import { view } from '@factoria-js/view'
import { compileTemplate, createTemplateEngine, template } from '../src/index.ts'
import type { TemplateEngine } from '../src/index.ts'

const root = mkdtempSync(join(tmpdir(), 'fct-template-'))
const views = join(root, 'resources', 'views')
const cache = join(root, 'storage', 'views')

function put(name: string, source: string): void {
  const path = join(views, name)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, source)
}

const engine = (watch = false): TemplateEngine => createTemplateEngine({ viewsDir: views, cacheDir: cache, watch })

/** Reverses the six escapes of `{{ }}`. */
function unescapeHtml(text: string): string {
  return text.replace(/&(amp|lt|gt|quot|#39|#96);/g, (_, e: string) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", '#96': '`' })[e]!)
}

before(() => {
  mkdirSync(views, { recursive: true })
})
after(() => rmSync(root, { recursive: true, force: true }))

describe('escaping', () => {
  it('{{ }} escapes every string and the output decodes back to the input', async () => {
    put('escape.tpl.html', '<p>{{ value }}</p>')
    const tpl = engine()
    await fc.assert(
      fc.asyncProperty(fc.string({ unit: 'binary' }), async (value) => {
        const html = await tpl.render('escape', { value })
        const inner = html.slice('<p>'.length, -'</p>'.length)
        assert.doesNotMatch(inner, /[<>"'`]/)
        assert.equal(unescapeHtml(inner), value)
      }),
      { numRuns: 300 },
    )
  })

  it('escapes the markup characters in a hostile payload', async () => {
    put('hostile.tpl.html', '{{ v }}')
    const html = await engine().render('hostile', { v: `<script>alert("x")</script>'\`&` })
    assert.equal(html, '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&#39;&#96;&amp;')
  })

  it('escapes values coming from strings, numbers and nested data alike', async () => {
    put('kinds.tpl.html', '{{ a }}|{{ n }}|{{ o.k }}|{{ missing }}|{{ nothing }}')
    assert.equal(await engine().render('kinds', { a: '<b>', n: 5, o: { k: '"q"' }, nothing: null }), '&lt;b&gt;|5|&quot;q&quot;||')
  })

  it('{!! !!} prints raw HTML', async () => {
    put('raw.tpl.html', '{!! html !!}|{{ html }}')
    assert.equal(await engine().render('raw', { html: '<i>x</i>' }), '<i>x</i>|&lt;i&gt;x&lt;/i&gt;')
  })

  it('an unquoted {{ }} attribute value cannot break out of the attribute', async () => {
    put('unquoted.tpl.html', '<a title={{ v }}>x</a>')
    const html = await engine().render('unquoted', { v: 'x onmouseover=alert(1)' })
    assert.equal(html, '<a title="x onmouseover=alert(1)">x</a>')
  })

  it('quotes every unquoted {{ }} attribute of a tag, and leaves quoted values and text content alone', async () => {
    const v = 'x onmouseover=alert(1)'
    put('two.tpl.html', '<a class={{ a }} title={{ v }}>x</a>')
    assert.equal(await engine().render('two', { a: 'c', v }), `<a class="c" title="${v}">x</a>`)
    put('gt.tpl.html', '<a data-x="1>2" n={{ a > 1 }} title={{ v }}>x</a>')
    assert.equal(await engine().render('gt', { a: 2, v }), `<a data-x="1>2" n="true" title="${v}">x</a>`)
    put('quoted.tpl.html', '<a title="{{ v }}">x</a>')
    assert.equal(await engine().render('quoted', { v }), `<a title="${v}">x</a>`)
    put('text.tpl.html', '<p>a= {{ v }}</p>')
    assert.equal(await engine().render('text', { v }), `<p>a= ${v}</p>`)
    put('lt-start.tpl.html', '< b={{ v }}')
    assert.equal(await engine().render('lt-start', { v }), `< b=${v}`)
  })

  it('does not treat data as template source', async () => {
    put('inject.tpl.html', '{{ v }}')
    assert.equal(await engine().render('inject', { v: '{{ 1 + 1 }} @csrf' }), '{{ 1 + 1 }} @csrf')
  })
})

describe('expressions', () => {
  it('evaluates the safe subset', async () => {
    put('expr.tpl.html', "{{ a + b * 2 }}|{{ a > 1 ? 'big' : 'small' }}|{{ name.toUpperCase() }}|{{ items.length }}|{{ items[1] }}|{{ !flag && 1 }}|{{ missing ?? 'dflt' }}|{{ user?.name }}|{{ [1, 2].length }}|{{ fmt(price) }}")
    const html = await engine().render('expr', { a: 3, b: 4, name: 'ann', items: ['x', 'y'], flag: false, user: null, price: 5, fmt: (n: number) => `$${n}` })
    assert.equal(html, '11|big|ANN|2|y|1|dflt||2|$5')
  })

  it('reading a member of undefined is a located error, ?. is not', async () => {
    put('undef.tpl.html', '\n{{ a.b }}')
    await assert.rejects(engine().render('undef', {}), (error: Error) => {
      assert.equal((error as Error & { code: string }).code, 'FCT_E109')
      assert.match(error.message, /undef\.tpl\.html:2/)
      return true
    })
  })

  it('the data scope is frozen and prototype-less', async () => {
    put('scope.tpl.html', '{{ toString }}|{{ hasOwnProperty }}')
    assert.equal(await engine().render('scope', {}), '|')
  })

  for (const source of [
    '{{ constructor.constructor("x")() }}',
    '{{ a.constructor }}',
    '{{ a.__proto__ }}',
    '{{ a.prototype }}',
    '{{ a["constructor"] }}',
    '{{ { constructor: 1 } }}',
    '{{ __proto__ }}',
  ]) {
    it(`rejects ${source} at compile time or run time`, async () => {
      put('bad.tpl.html', source)
      await assert.rejects(engine().render('bad', { a: {} }), (error: Error) => (error as Error & { code: string }).code === 'FCT_E109')
    })
  }

  it('constructor.constructor fails to COMPILE with the file and line', () => {
    assert.throws(
      () => compileTemplate('line one\n{{ constructor.constructor("x")() }}', 'views/evil.tpl.html'),
      (error: Error) => (error as Error & { code: string }).code === 'FCT_E109' && /views\/evil\.tpl\.html:2: .*constructor/.test(error.message),
    )
  })

  it('rejects syntax outside the subset', () => {
    for (const source of ['{{ a = 1 }}', '{{ function () {} }}', '{{ new Foo() }}', '{{ a => a }}', '{{ `x` }}', '{{ a; b }}', '{{ 1 + }}']) {
      assert.throws(() => compileTemplate(source, 'x.tpl.html'), { code: 'FCT_E109' }, source)
    }
  })

  it('import("x") is only a lookup of a data variable named "import", never a dynamic import', () => {
    const code = compileTemplate('{{ import("x") }}', 'x.tpl.html')
    assert.match(code, /d\["import"\]/)
    assert.doesNotMatch(code, /(?<![\w"])import\(/)
  })

  it('blocks computed access at run time', async () => {
    put('computed.tpl.html', '{{ o[key] }}')
    await assert.rejects(engine().render('computed', { o: {}, key: 'constructor' }), { code: 'FCT_E109' })
    await assert.rejects(engine().render('computed', { o: {}, key: '__proto__' }), { code: 'FCT_E109' })
  })

  it('a compiled module contains no eval-style construct', () => {
    const code = compileTemplate('@if(a)\n{{ b.c(d) }}\n@endif @each(x in xs){{ x }}@endeach', 'x.tpl.html')
    assert.doesNotMatch(code, /\beval\b|new Function|Function\(|import\(/)
  })
})

describe('directives', () => {
  it('@if / @elseif / @else', async () => {
    put('cond.tpl.html', '@if(n === 1)one@elseif(n === 2)two@else many@endif')
    const tpl = engine()
    assert.equal(await tpl.render('cond', { n: 1 }), 'one')
    assert.equal(await tpl.render('cond', { n: 2 }), 'two')
    assert.equal(await tpl.render('cond', { n: 9 }), ' many')
  })

  it('@each with $loop, @empty and nesting', async () => {
    put('loop.tpl.html', '@each(u in users)[{{ $loop.iteration }}/{{ $loop.count }}{{ $loop.first ? "F" : "" }}{{ $loop.last ? "L" : "" }} {{ u }}@each(t in tags){{ $loop.parent.index }}{{ t }}@endeach]@empty none@endeach')
    const tpl = engine()
    assert.equal(await tpl.render('loop', { users: ['a', 'b'], tags: ['x', 'y'] }), '[1/2F a0x0y][2/2L b1x1y]')
    assert.equal(await tpl.render('loop', { users: [], tags: [] }), ' none')
  })

  it('@layout, @section and @yield with a default', async () => {
    put('layouts/base.tpl.html', '<title>@yield("title", "Default <T>")</title><main>@yield("content")</main>@section("footer")F@endsection')
    put('page.tpl.html', "@layout('layouts.base')\n@section('content')<h1>{{ title }}</h1>@endsection")
    put('page2.tpl.html', "@layout('layouts.base')@section('title')My {{ t }}@endsection@section('content')x@endsection@section('footer')CHILD@endsection")
    const tpl = engine()
    assert.equal(await tpl.render('page', { title: '<Hi>' }), '<title>Default &lt;T&gt;</title><main><h1>&lt;Hi&gt;</h1></main>F')
    assert.equal(await tpl.render('page2', { t: 'T&C' }), '<title>My T&amp;C</title><main>x</main>CHILD')
  })

  it('@include passes the current scope plus data', async () => {
    put('partials/row.tpl.html', '<li>{{ label }}:{{ n }}</li>')
    put('inc.tpl.html', "@include('partials.row', { label: 'a' })@include('partials.row', { label: 'b', n: 2 })")
    assert.equal(await engine().render('inc', { n: 1 }), '<li>a:1</li><li>b:2</li>')
  })

  it('components with props, a default slot and named slots', async () => {
    put('components/card.tpl.html', '<div class="card"><h2>{{ title }}</h2><i>{{ count }}</i>{{ $slot }}<footer>{{ $slots.footer }}</footer></div>')
    put('cmp.tpl.html', '<x-card title="A & B" :count="n + 1">Hello <b>{{ who }}</b><x-slot:footer>Foot {{ who }}</x-slot:footer></x-card>')
    assert.equal(await engine().render('cmp', { n: 1, who: '<w>' }), '<div class="card"><h2>A &amp; B</h2><i>2</i>Hello <b>&lt;w&gt;</b><footer>Foot &lt;w&gt;</footer></div>')
  })

  it('a component does not see the caller scope', async () => {
    put('components/leak.tpl.html', '[{{ secret }}]')
    put('noleak.tpl.html', '<x-leak />')
    assert.equal(await engine().render('noleak', { secret: 'x' }), '[]')
  })

  it('@csrf fails clearly without @factoria-js/security', async () => {
    put('csrf-missing.tpl.html', '@csrf')
    await assert.rejects(engine().render('csrf-missing', {}), /@csrf needs @factoria-js\/security/)
  })

  it('@vite fails clearly without @factoria-js/vite', async () => {
    put('vite-missing.tpl.html', "@vite('resources/app.ts')")
    await assert.rejects(engine().render('vite-missing', {}), /@vite needs @factoria-js\/vite/)
  })

  it('comments and @@ escapes print nothing / a literal @', async () => {
    put('misc.tpl.html', '{{-- hidden {{ x }} --}}a@@if(x) user@example.com @unknown')
    assert.equal(await engine().render('misc', {}), 'a@if(x) user@example.com @unknown')
  })

  it('syntax errors name the file and line', async () => {
    put('broken.tpl.html', 'ok\n\n@if(a)\nunclosed')
    await assert.rejects(engine().render('broken', {}), (error: Error) => {
      assert.equal((error as Error & { code: string }).code, 'FCT_E109')
      assert.match(error.message, /broken\.tpl\.html:3: .*@endif/)
      return true
    })
    put('broken2.tpl.html', 'a\nb\n{{ 1 + }}')
    await assert.rejects(engine().render('broken2', {}), /broken2\.tpl\.html:3:/)
  })

  it('an unknown template and a bad name are FCT_E109', async () => {
    await assert.rejects(engine().render('nope', {}), { code: 'FCT_E109' })
    await assert.rejects(engine().render('../etc/passwd', {}), { code: 'FCT_E109' })
  })
})

describe('compile cache', () => {
  it('writes ES modules to the cache dir and reuses them', async () => {
    put('cached.tpl.html', 'cached {{ v }}')
    const tpl = engine()
    assert.equal(await tpl.render('cached', { v: 1 }), 'cached 1')
    const files = readdirSync(cache).filter((f) => f.endsWith('.mjs'))
    assert.ok(files.length > 0)
    assert.match(readFileSync(join(cache, files[0]!), 'utf8'), /export default async function render/)
    const count = readdirSync(cache).length
    await engine().render('cached', { v: 2 })
    assert.equal(readdirSync(cache).length, count)
  })

  it('watch mode recompiles when the source changes (edit → next render reflects it)', async () => {
    put('live.tpl.html', 'v1 {{ x }}')
    const tpl = engine(true)
    assert.equal(await tpl.render('live', { x: 1 }), 'v1 1')
    put('live.tpl.html', 'v2 {{ x }}')
    const future = new Date(Date.now() + 5000)
    utimesSync(join(views, 'live.tpl.html'), future, future)
    assert.equal(await tpl.render('live', { x: 1 }), 'v2 1')
    put('live.tpl.html', 'v3 {{ x }}')
    assert.equal(await tpl.render('live', { x: 1 }), 'v3 1')
  })

  it('watch mode deletes the compiled module each edit replaces, so the cache does not accumulate', async () => {
    put('pruned.tpl.html', 'p1 {{ x }}')
    const tpl = engine(true)
    const before = readdirSync(cache).filter((f) => f.endsWith('.mjs')).length
    assert.equal(await tpl.render('pruned', { x: 1 }), 'p1 1')
    for (const [index, version] of ['p2', 'p3', 'p4'].entries()) {
      put('pruned.tpl.html', `${version} {{ x }}`)
      const future = new Date(Date.now() + 5000 * (index + 1))
      utimesSync(join(views, 'pruned.tpl.html'), future, future)
      assert.equal(await tpl.render('pruned', { x: 1 }), `${version} 1`)
    }
    // Removal is best-effort and async: wait until only the current module is left.
    const deadline = Date.now() + 2000
    while (readdirSync(cache).filter((f) => f.endsWith('.mjs')).length > before + 1 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.equal(readdirSync(cache).filter((f) => f.endsWith('.mjs')).length, before + 1)
  })

  it('without watch, a rendered template is not re-read', async () => {
    put('frozen.tpl.html', 'old')
    const tpl = engine(false)
    assert.equal(await tpl.render('frozen', {}), 'old')
    put('frozen.tpl.html', 'new')
    assert.equal(await tpl.render('frozen', {}), 'old')
  })
})

describe('fragments and the CSP nonce', () => {
  it('an inline fragment prints where it is defined and renders on its own', async () => {
    put('frag.tpl.html', "<ul>@fragment('rows')@each(u in users)<li>{{ u }}</li>@endeach@endfragment</ul>")
    const tpl = engine()
    assert.equal(await tpl.render('frag', { users: ['a', '<b>'] }), '<ul><li>a</li><li>&lt;b&gt;</li></ul>')
    assert.equal(await tpl.renderFragment('frag', 'rows', { users: ['x'] }), '<li>x</li>')
  })

  it('a fragment with false is defined but not printed in place', async () => {
    put('frag-false.tpl.html', "<p>{{ v }}</p>@fragment('rows', false)<b>{{ v }}</b>@endfragment")
    const tpl = engine()
    assert.equal(await tpl.render('frag-false', { v: 'x' }), '<p>x</p>')
    assert.equal(await tpl.renderFragment('frag-false', 'rows', { v: 'y' }), '<b>y</b>')
  })

  it('@renderFragment reuses a fragment of the same template', async () => {
    put('frag-reuse.tpl.html', "@fragment('cell', false){{ v }}@endfragment<i>@renderFragment('cell', { v: 'z' })</i>")
    assert.equal(await engine().render('frag-reuse', { v: 'q' }), '<i>z</i>')
  })

  it('an unknown fragment name is FCT_E109', async () => {
    put('frag-missing.tpl.html', "@fragment('a')x@endfragment")
    await assert.rejects(engine().renderFragment('frag-missing', 'nope', {}), (error: Error & { code?: string }) => error.code === 'FCT_E109' && /Fragment "nope"/.test(error.message))
  })

  it('fragment syntax errors name the line', () => {
    assert.throws(() => compileTemplate("a\n@fragment('x')b", 'bad.tpl.html'), /bad\.tpl\.html:2: .*@endfragment/)
    assert.throws(() => compileTemplate("@fragment('x')@endfragment\n@fragment('x')@endfragment", 'dup.tpl.html'), /dup\.tpl\.html:2: .*only once/)
    assert.throws(() => compileTemplate("@endfragment", 'stray.tpl.html'), /stray\.tpl\.html:1: .*Unexpected @endfragment/)
    assert.throws(() => compileTemplate("@fragment('1bad')@endfragment", 'name.tpl.html'), /name\.tpl\.html:1: .*Invalid fragment name/)
  })

  it('@cspNonce prints the nonce from the request state, or nothing without one', async () => {
    put('nonce.tpl.html', '<script nonce="@cspNonce">x</script>')
    const tpl = engine()
    assert.equal(await tpl.render('nonce', {}), '<script nonce="">x</script>')
    const request = { state: { cspNonce: 'abc"123' } } as never
    assert.equal(await tpl.render('nonce', {}, { http: request }), '<script nonce="abc&quot;123">x</script>')
  })

  it('a template without fragments exports an empty fragment map', () => {
    assert.match(compileTemplate('<p>{{ a }}</p>', 'same.tpl.html'), /export const fragments = \{\};/)
  })
})

describe('with the view plugin', () => {
  it('renders through ctx.view with shared data and @csrf', async () => {
    put('http.tpl.html', '<h1>{{ title }}</h1><p>{{ user }}</p><form>@csrf</form>')
    await using test = await createTestApp({
      rootDir: root,
      environment: 'local',
      plugins: [http(), security(), view(), template()],
      routes: (router) => {
        router.get('/page', { use: ['csrf'] }, async (ctx) => {
          ctx.view.share('user', 'sam<>')
          return ctx.view.render('http', { title: 'T' })
        })
        router.get('/plain', async (ctx) => ctx.view.render('http', { title: 'T' }))
      },
    })
    const response = await test.http.get('/page')
    response.assertStatus(200)
    assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8')
    assert.match(response.text, /<h1>T<\/h1><p>sam&lt;&gt;<\/p><form><input type="hidden" name="_csrf" value="[^"]+"><\/form>/)
    // Without the csrf middleware on the route, @csrf has no token to print: a clear error.
    assert.equal((await test.http.get('/plain')).status, 500)
  })

  it('FCT_E109 when no engine is registered', async () => {
    await using test = await createTestApp({
      plugins: [http(), view()],
      routes: (router) => router.get('/none', (ctx) => ctx.view.render('x')),
    })
    ;(await test.http.get('/none')).assertProblem(500, 'FCT_E109')
  })
})
