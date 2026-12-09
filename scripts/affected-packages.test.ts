import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from '@factoria-js/support/fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { affectedPackages, changedFilesBetween, decide, isBaseKnown, readPackageNodes, withoutReleaseBookkeeping, type GitRunner, type PackageNode } from './affected-packages.ts'

// core ← http ← fastify; storage ← console (devDependency); http-client is a name prefix of http.
const nodes: PackageNode[] = [
  { dir: 'core', dependsOn: [] },
  { dir: 'http', dependsOn: ['core'] },
  { dir: 'http-client', dependsOn: ['core'] },
  { dir: 'fastify', dependsOn: ['http'] },
  { dir: 'storage', dependsOn: ['core'] },
  { dir: 'console', dependsOn: ['storage'] },
]

test('a changed package affects itself and every transitive dependent, not its dependencies', () => {
  assert.deepEqual(affectedPackages(['packages/http/src/index.ts'], nodes), ['fastify', 'http'])
  assert.deepEqual(affectedPackages(['packages/core/src/a.ts'], nodes), ['console', 'core', 'fastify', 'http', 'http-client', 'storage'])
})

test('a devDependency counts as a dependency for the dependents', () => {
  assert.deepEqual(affectedPackages(['packages/storage/README.md'], nodes), ['console', 'storage'])
})

test('a package name that is a prefix of another does not match it', () => {
  assert.deepEqual(affectedPackages(['packages/http-client/src/x.ts'], nodes), ['http-client'])
  assert.deepEqual(affectedPackages(['packages/http/src/x.ts'], nodes), ['fastify', 'http'])
})

test('changes that touch no package affect none', () => {
  assert.deepEqual(affectedPackages(['docs/how-to/release.md', '.changeset/x.md', 'examples/api/package.json'], nodes), [])
  assert.deepEqual(affectedPackages(['packages/unknown/src/x.ts'], nodes), [])
})

test('a root file, script, workflow or lockfile means every package', () => {
  for (const file of ['package.json', 'pnpm-lock.yaml', 'tsconfig.json', 'scripts/affected-packages.ts', '.github/workflows/ci.yml']) {
    const result = decide([file], nodes, true)
    assert.equal(result.all, true, file)
    assert.deepEqual(result.packages, nodes.map((node) => node.dir).toSorted())
  }
})

test('docs, changesets, examples and root markdown do not force every package', () => {
  const result = decide(['docs/design/12-repository-structure.md', 'CHANGELOG.md', '.changeset/a.md', 'examples/web/package.json'], nodes, true)
  assert.deepEqual(result, { all: false, packages: [], reason: 'changes inside packages/' })
})

test('a missing, zero or unknown base means every package', () => {
  const result = decide(['packages/core/src/a.ts'], nodes, false)
  assert.equal(result.all, true)
  assert.equal(result.packages.length, nodes.length)
})

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function write(cwd: string, file: string, content: string): void {
  mkdirSync(join(cwd, file, '..'), { recursive: true })
  writeFileSync(join(cwd, file), content)
}

test('the git helpers read a real history: changed files, unknown base, and the package graph', () => {
  const directory = mkdtempSync(join(tmpdir(), 'factoria-affected-test-'))
  try {
    git(['init', '-b', 'main'], directory)
    git(['config', 'user.name', 'Affected Tests'], directory)
    git(['config', 'user.email', 'affected-tests@example.invalid'], directory)
    const runGit: GitRunner = (args) => git([...args], directory)
    write(directory, 'packages/core/package.json', JSON.stringify({ name: '@factoria-js/core', version: '1.0.0' }))
    write(directory, 'packages/http/package.json', JSON.stringify({ name: '@factoria-js/http', version: '1.0.0', dependencies: { '@factoria-js/core': 'workspace:^' } }))
    write(directory, 'packages/http/src/index.ts', 'export {}\n')
    write(directory, 'docs/a.md', 'a\n')
    git(['add', '.'], directory)
    git(['commit', '-m', 'base'], directory)
    const base = git(['rev-parse', 'HEAD'], directory)

    write(directory, 'packages/core/src/index.ts', 'export const a = 1\n')
    write(directory, 'docs/b.md', 'b\n')
    git(['add', '.'], directory)
    git(['commit', '-m', 'change core and docs'], directory)

    assert.equal(isBaseKnown(base, runGit), true)
    assert.equal(isBaseKnown('0000000000000000000000000000000000000000', runGit), false)
    assert.equal(isBaseKnown('deadbeefdeadbeefdeadbeefdeadbeefdeadbeef', runGit), false)
    assert.equal(isBaseKnown('', runGit), false)

    const changed = changedFilesBetween(base, 'HEAD', runGit).toSorted()
    assert.deepEqual(changed, ['docs/b.md', 'packages/core/src/index.ts'])

    const nodesHere = readPackageNodes(join(directory, 'packages'))
    assert.deepEqual(nodesHere, [
      { dir: 'core', dependsOn: [] },
      { dir: 'http', dependsOn: ['core'] },
    ])
    assert.deepEqual(decide(changed, nodesHere, true), { all: false, packages: ['core', 'http'], reason: 'changes inside packages/' })
    assert.deepEqual(decide(changed.filter((file) => file.startsWith('docs/')), nodesHere, true).packages, [])

    // A release commit: version bumps and changelogs only, so no package needs its tests again.
    const tested = git(['rev-parse', 'HEAD'], directory)
    write(directory, 'packages/core/package.json', JSON.stringify({ name: '@factoria-js/core', version: '1.1.0' }))
    write(directory, 'packages/core/CHANGELOG.md', '# 1.1.0\n')
    git(['add', '.'], directory)
    git(['commit', '-m', 'chore(release): core'], directory)
    const release = changedFilesBetween(tested, 'HEAD', runGit)
    assert.deepEqual(withoutReleaseBookkeeping(release, tested, 'HEAD', runGit), [])

    // Any other manifest change, or a new package, still counts.
    const released = git(['rev-parse', 'HEAD'], directory)
    write(directory, 'packages/core/package.json', JSON.stringify({ name: '@factoria-js/core', version: '1.1.0', peerDependencies: { x: '^2' } }))
    write(directory, 'packages/fresh/package.json', JSON.stringify({ name: '@factoria-js/fresh', version: '1.0.0' }))
    git(['add', '.'], directory)
    git(['commit', '-m', 'widen a range'], directory)
    const widened = changedFilesBetween(released, 'HEAD', runGit)
    assert.deepEqual(withoutReleaseBookkeeping(widened, released, 'HEAD', runGit).toSorted(), ['packages/core/package.json', 'packages/fresh/package.json'])
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
