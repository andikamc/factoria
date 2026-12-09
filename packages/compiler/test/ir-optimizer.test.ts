import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { parseTemplate } from '@factoria-js/template'
import { optimizeTemplate, verifyViewGraph } from '../src/ir-optimizer.ts'
import type { ParsedViewFile, TemplateAst } from '../src/ir-optimizer.ts'

function parse(source: string): TemplateAst {
  return parseTemplate(source)
}

function view(name: string, source: string): ParsedViewFile {
  return { name, kind: 'view', file: `views/${name}.tpl.html`, source, ast: parse(source) }
}

function component(name: string, source: string): ParsedViewFile {
  return { name, kind: 'component', file: `components/${name}.tpl.html`, source, ast: parse(source) }
}

describe('optimizeTemplate constant folding', () => {
  it('folds an arithmetic output to its text', () => {
    const { template, stats } = optimizeTemplate(parse('{{ 1 + 2 }}'))
    assert.deepEqual(template.body, [{ type: 'text', value: '3' }])
    assert.equal(stats.foldedExpressions, 1)
  })

  it('folds string concatenation', () => {
    const { template } = optimizeTemplate(parse("{{ 'a' + 'b' }}"))
    assert.deepEqual(template.body, [{ type: 'text', value: 'ab' }])
  })

  it('folds a nullish coalescing fallback', () => {
    const { template } = optimizeTemplate(parse("{{ null ?? 'fallback' }}"))
    assert.deepEqual(template.body, [{ type: 'text', value: 'fallback' }])
  })

  it('folds a ternary with a literal test', () => {
    const { template } = optimizeTemplate(parse("{{ true ? 'yes' : 'no' }}"))
    assert.deepEqual(template.body, [{ type: 'text', value: 'yes' }])
  })

  it('escapes constant output that is not raw', () => {
    const { template } = optimizeTemplate(parse("{{ '<b>hi</b>' }}"))
    assert.deepEqual(template.body, [{ type: 'text', value: '&lt;b&gt;hi&lt;/b&gt;' }])
  })

  it('keeps constant raw output unescaped', () => {
    const { template } = optimizeTemplate(parse("{!! '<b>hi</b>' !!}"))
    assert.deepEqual(template.body, [{ type: 'text', value: '<b>hi</b>' }])
  })

  it('outputs null as an empty string', () => {
    const { template } = optimizeTemplate(parse('{{ null }}'))
    assert.deepEqual(template.body, [])
  })

  it('does not fold a numeric result that is not finite', () => {
    const { template, stats } = optimizeTemplate(parse('{{ 1 / 0 }}'))
    assert.equal(template.body[0]?.type, 'output')
    assert.equal(stats.foldedExpressions, 0)
  })

  it('keeps an expression that depends on data', () => {
    const { template, stats } = optimizeTemplate(parse('{{ name }}'))
    assert.equal(template.body[0]?.type, 'output')
    assert.equal(stats.foldedExpressions, 0)
  })
})

describe('optimizeTemplate dead-branch elimination', () => {
  it('unwraps the body of a truthy @if', () => {
    const { template, stats } = optimizeTemplate(parse('@if(true)yes@endif'))
    assert.deepEqual(template.body, [{ type: 'text', value: 'yes' }])
    assert.equal(stats.eliminatedBranches, 1)
  })

  it('keeps the @else of a falsy @if', () => {
    const { template, stats } = optimizeTemplate(parse('@if(false)no@else yes@endif'))
    assert.deepEqual(template.body, [{ type: 'text', value: ' yes' }])
    assert.equal(stats.eliminatedBranches, 1)
  })

  it('drops an empty @each and keeps its @empty body', () => {
    const { template, stats } = optimizeTemplate(parse('@each(x in [])item@empty none@endeach'))
    assert.deepEqual(template.body, [{ type: 'text', value: ' none' }])
    assert.equal(stats.eliminatedBranches, 1)
  })

  it('drops an empty @each with no @empty body', () => {
    const { template } = optimizeTemplate(parse('@each(x in [])item@endeach'))
    assert.deepEqual(template.body, [])
  })

  it('keeps a dynamic @if', () => {
    const { template, stats } = optimizeTemplate(parse('@if(flag)yes@endif'))
    assert.equal(template.body[0]?.type, 'if')
    assert.equal(stats.eliminatedBranches, 0)
  })
})

describe('optimizeTemplate text coalescing and staticOnly', () => {
  it('merges adjacent text produced by folding', () => {
    const { template, stats } = optimizeTemplate(parse('a{{ 1 + 1 }}b{{ null }}c'))
    assert.deepEqual(template.body, [{ type: 'text', value: 'a2bc' }])
    assert.equal(stats.coalescedTexts, 3)
  })

  it('reports a plain template with only text as staticOnly', () => {
    const { stats } = optimizeTemplate(parse('<p>hello</p>'))
    assert.equal(stats.staticOnly, true)
  })

  it('reports a template that becomes text after folding as staticOnly', () => {
    const { stats } = optimizeTemplate(parse('{{ 1 + 2 }}'))
    assert.equal(stats.staticOnly, true)
  })

  it('reports a template with a dynamic output as not staticOnly', () => {
    const { stats } = optimizeTemplate(parse('<p>{{ name }}</p>'))
    assert.equal(stats.staticOnly, false)
  })

  it('reports a template with a layout as not staticOnly', () => {
    const { stats } = optimizeTemplate(parse("@layout('app')hello"))
    assert.equal(stats.staticOnly, false)
  })

  it('reports a template with a top-level fragment as not staticOnly', () => {
    const { stats } = optimizeTemplate(parse("@fragment('row')x@endfragment"))
    assert.equal(stats.staticOnly, false)
  })
})

describe('verifyViewGraph', () => {
  it('returns no diagnostics for a clean graph', () => {
    const entries = [
      view('base', "<nav>@yield('title')</nav>"),
      view('home', "@layout('base')<x-card>hi</x-card>@include('base')"),
      component('card', '<div>card</div>'),
    ]
    assert.deepEqual(verifyViewGraph(entries), [])
  })

  it('reports a layout that names a missing view', () => {
    const entries = [view('home', "@layout('missing')hi")]
    const [diagnostic] = verifyViewGraph(entries)
    assert.ok(diagnostic)
    assert.equal(diagnostic.code, 'FCT_E109')
    assert.equal(diagnostic.file, 'views/home.tpl.html')
    assert.match(diagnostic.message, /missing/)
  })

  it('reports a circular layout chain naming the loop', () => {
    const entries = [view('a', "@layout('b')a"), view('b', "@layout('a')b")]
    const diagnostics = verifyViewGraph(entries)
    assert.equal(diagnostics.length, 1)
    assert.equal(diagnostics[0]?.code, 'FCT_E109')
    assert.match(diagnostics[0]?.message ?? '', /a -> b -> a|b -> a -> b/)
  })

  it('reports a component that does not exist with its line', () => {
    const entries = [view('home', 'first\n<x-missing />')]
    const [diagnostic] = verifyViewGraph(entries)
    assert.equal(diagnostic?.code, 'FCT_E109')
    assert.equal(diagnostic?.line, 2)
    assert.match(diagnostic?.message ?? '', /<x-missing>/)
  })

  it('reports a literal @include of a missing view', () => {
    const entries = [view('home', "@include('missing')")]
    const [diagnostic] = verifyViewGraph(entries)
    assert.equal(diagnostic?.code, 'FCT_E109')
    assert.match(diagnostic?.message ?? '', /missing/)
  })

  it('reports a @renderFragment that no fragment in the view defines', () => {
    const entries = [view('home', "@fragment('row')r@endfragment@renderFragment('nope')")]
    const [diagnostic] = verifyViewGraph(entries)
    assert.equal(diagnostic?.code, 'FCT_E109')
    assert.match(diagnostic?.message ?? '', /nope/)
  })

  it('accepts a @renderFragment that a fragment in the same view defines', () => {
    const entries = [view('home', "@fragment('row')r@endfragment@renderFragment('row')")]
    assert.deepEqual(verifyViewGraph(entries), [])
  })
})
