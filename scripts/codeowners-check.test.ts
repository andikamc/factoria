import { strict as assert } from 'node:assert'
import { readFileSync } from '@factoria-js/support/fs'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { matches, ownersOf, parseCodeowners } from './codeowners-check.ts'

const rules = parseCodeowners(readFileSync(resolve(import.meta.dirname, '..', '.github', 'CODEOWNERS'), 'utf8'))

test('a pull request touching packages/core requests the code owner', () => {
  for (const path of ['packages/core/src/container.ts', 'packages/core/test/container.test.ts', 'packages/core/package.json']) {
    assert.ok(ownersOf(rules, path).length > 0, `${path} has no owner, so GitHub would request no review`)
  }
  assert.ok(ownersOf(rules, '.github/CODEOWNERS').length > 0, 'the CODEOWNERS file has an owner of its own')
  assert.ok(ownersOf(rules, 'packages/orm/src/contracts.ts').length > 0, 'every contracts.ts is owned')
  assert.ok(rules.every((rule) => rule.error === undefined), 'every line is one GitHub can parse')
})

test('matching follows GitHub: gitignore patterns, last match wins, an empty owner list clears', () => {
  const [contract] = parseCodeowners('/packages/*/src/contracts.ts  @owner\n')
  assert.equal(matches(contract!, 'packages/http/src/contracts.ts'), true)
  assert.equal(matches(contract!, 'packages/http/src/kernel.ts'), false)
  assert.equal(matches(contract!, 'x/packages/http/src/contracts.ts'), false, 'a leading / anchors at the root')
  assert.equal(matches(contract!, 'packages/a/b/src/contracts.ts'), false, '* does not cross a /')

  const custom = parseCodeowners('*  @everyone\n/packages/core/  @core-team\n/packages/core/README.md\n*.md @docs # inline comment\n')
  assert.deepEqual(ownersOf(custom, 'packages/core/src/x.ts'), ['@core-team'])
  assert.deepEqual(ownersOf(custom, 'src/index.ts'), ['@everyone'])
  assert.deepEqual(ownersOf(custom, 'packages/core/README.md'), ['@docs'], 'the last match wins')
  assert.deepEqual(ownersOf(parseCodeowners('*  @everyone\n/apps/github\n'), 'apps/github/x.ts'), [], 'a pattern with no owner clears the owners')

  const [logs] = parseCodeowners('**/logs  @octocat\n')
  for (const path of ['logs/a', 'build/logs/a', 'deeply/nested/logs/b']) assert.equal(matches(logs!, path), true, path)
  const [unanchored] = parseCodeowners('apps/  @octocat\n')
  assert.equal(matches(unanchored!, 'apps/x.ts'), true)
  assert.equal(matches(unanchored!, 'src/apps/x.ts'), true, 'an unanchored directory matches anywhere')
  const [star] = parseCodeowners('*  @everyone\n')
  assert.equal(matches(star!, 'packages/core/src/deep/file.ts'), true, '* alone owns every file')
  const [docs] = parseCodeowners('docs/*  @docs\n')
  assert.equal(matches(docs!, 'docs/getting-started.md'), true)
  assert.equal(matches(docs!, 'docs/build-app/troubleshooting.md'), false, 'docs/* does not match nested files')
})

test('lines GitHub skips are reported', () => {
  for (const line of ['!packages/core/README.md  @x', 'packages/[ab]/  @x', '\\#file  @x']) {
    assert.ok(parseCodeowners(`${line}\n`)[0]!.error !== undefined, line)
  }
})
