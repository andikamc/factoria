import { strict as assert } from 'node:assert'
import { existsSync, readFileSync, readdirSync } from '@factoria-js/support/fs'
import { resolve } from 'node:path'
import { test } from 'node:test'

const root = resolve(import.meta.dirname, '..')
const workflow = readFileSync(resolve(root, '.github', 'workflows', 'ci.yml'), 'utf8')

/** Packages whose `test` folder holds at least one `*.test.ts` file. */
function packagesWithTests(): string[] {
  return readdirSync(resolve(root, 'packages')).filter((name) => {
    const dir = resolve(root, 'packages', name, 'test')
    return existsSync(dir) && readdirSync(dir, { recursive: true }).some((file) => String(file).endsWith('.test.ts'))
  })
}

// Package names the workflow runs one by one, each as its own `packages/<name>/test` step.
function packagesInWorkflow(): string[] {
  return [...workflow.matchAll(/"packages\/([a-z0-9-]+)\/test\/\*\*\/\*\.test\.ts"/g)].map((match) => match[1]!)
}

test('every package with tests has its own step in the CI workflow', () => {
  const listed = new Set(packagesInWorkflow())
  const missing = packagesWithTests().filter((name) => !listed.has(name))
  assert.deepEqual(missing, [], `add a step for these packages to .github/workflows/ci.yml: ${missing.join(', ')}`)
})

test('the CI workflow names only packages that exist', () => {
  const unknown = [...new Set(packagesInWorkflow())].filter((name) => !existsSync(resolve(root, 'packages', name, 'test')))
  assert.deepEqual(unknown, [])
})

test('the CI workflow lists packages one by one and still runs the script tests', () => {
  assert.doesNotMatch(workflow, /"packages\/[*{]/, 'a glob over several packages hides which package failed')
  assert.match(workflow, /node --no-warnings --test [^\n]*"scripts\/\*\*\/\*\.test\.ts"/)
})

test('every package step in a test job runs only when the affected output names its own package', () => {
  const testJobs = workflow.match(/^  test-[\s\S]*?(?=^  \S|(?![\s\S]))/gm)?.join('\n') ?? ''
  const steps = [...testJobs.matchAll(/^      - name: ([a-z0-9-]+)\n        if: (.*)\n        run: .*"packages\/([a-z0-9-]+)\/test\//gm)]
  assert.ok(steps.length > 0, 'no package steps found')
  assert.equal(steps.length, packagesWithTests().length, 'every package step in the test jobs is gated')
  for (const [, name, condition, pkg] of steps) {
    assert.equal(name, pkg, `step "${name}" runs the tests of ${pkg}`)
    assert.equal(
      condition,
      `always() && (needs.affected.outputs.all == 'true' || contains(needs.affected.outputs.packages, ' ${pkg} '))`,
      `step "${pkg}" needs the affected condition`,
    )
  }
})

test('the affected job runs the script on the full history and feeds the test jobs', () => {
  assert.match(workflow, /^  affected:\n[\s\S]*?fetch-depth: 0[\s\S]*?node scripts\/affected-packages\.ts/m)
  assert.equal([...workflow.matchAll(/^    needs: affected$/gm)].length, 5, 'each of the five test jobs needs affected')
})
