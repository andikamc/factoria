import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from '@factoria-js/support/fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { findUnpublished, runRelease, tagAndPush, verifyPublished } from './release-publish.ts'

interface PackageDocument {
  versions: Record<string, unknown>
  'dist-tags': Record<string, string>
}

const token = 'secret-token-that-must-not-leak'
const basePackages = [
  { name: '@factoria-js/http', version: '1.2.0', dir: 'packages/http' },
  { name: '@factoria-js/search', version: '2.0.0-beta.1', dir: 'packages/search' },
  { name: '@factoria-js/new', version: '1.0.0', dir: 'packages/new' },
]

async function fakeRegistry(initial: Record<string, PackageDocument> = {}): Promise<{ registry: string; packages: Map<string, PackageDocument>; close: () => Promise<void> }> {
  const packages = new Map(Object.entries(initial))
  const server: Server = createServer((request, response) => {
    const name = decodeURIComponent(new URL(request.url ?? '/', 'http://localhost').pathname.slice(1))
    const document = packages.get(name)
    if (document === undefined) {
      response.writeHead(404).end()
      return
    }
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(document))
  })
  await new Promise<void>((resolveListen, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolveListen)
  })
  const address = server.address() as AddressInfo
  return {
    registry: `http://127.0.0.1:${address.port}/`,
    packages,
    close: () => new Promise<void>((resolveClose, reject) => server.close((error) => error === undefined ? resolveClose() : reject(error))),
  }
}

function packageDocument(name: string, version: string, channel: string): PackageDocument {
  return { versions: { [version]: { name, version } }, 'dist-tags': { [channel]: version } }
}

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function createRepos(): { directory: string; cwd: string; remote: string; cleanup: () => void } {
  const directory = mkdtempSync(join(tmpdir(), 'factoria-release-test-'))
  const cwd = join(directory, 'work')
  const remote = join(directory, 'remote.git')
  mkdirSync(cwd)
  git(['init', '--bare', remote], directory)
  git(['init', '-b', 'main'], cwd)
  git(['config', 'user.name', 'Release Tests'], cwd)
  git(['config', 'user.email', 'release-tests@example.invalid'], cwd)
  writeFileSync(join(cwd, 'README.md'), 'release test\n')
  git(['add', 'README.md'], cwd)
  git(['commit', '-m', 'chore(release): test'], cwd)
  git(['remote', 'add', 'origin', remote], cwd)
  return { directory, cwd, remote, cleanup: () => rmSync(directory, { recursive: true, force: true }) }
}

test('findUnpublished includes 404s and missing versions, and skips existing versions in name order', async () => {
  const registry = await fakeRegistry({
    '@factoria-js/http': packageDocument('@factoria-js/http', '1.2.0', 'latest'),
    '@factoria-js/search': { versions: { '2.0.0-beta.0': {} }, 'dist-tags': { beta: '2.0.0-beta.0' } },
  })
  try {
    const fetchImpl: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers)
      assert.equal(headers.get('authorization'), `Bearer ${token}`)
      assert.equal(headers.get('accept'), 'application/json')
      assert.match(String(input), /%2f/)
      return fetch(input, init)
    }
    const result = await findUnpublished(basePackages, { registry: registry.registry, token, fetchImpl })
    assert.deepEqual(result.map(({ name, version, channel }) => ({ name, version, channel })), [
      { name: '@factoria-js/new', version: '1.0.0', channel: 'latest' },
      { name: '@factoria-js/search', version: '2.0.0-beta.1', channel: 'beta' },
    ])
  } finally {
    await registry.close()
  }
})

test('findUnpublished redacts the token from network errors', async () => {
  const fetchImpl: typeof fetch = async () => { throw new Error(`network failed with ${token}`) }
  await assert.rejects(findUnpublished([basePackages[0]!], { registry: 'https://registry.invalid/', token, fetchImpl }), (error: Error) => {
    assert.match(error.message, /network failed/)
    assert.ok(!error.message.includes(token))
    return true
  })
})

test('verifyPublished succeeds when the version and channel match', async () => {
  const registry = await fakeRegistry({ '@factoria-js/http': packageDocument('@factoria-js/http', '1.2.0', 'latest') })
  try {
    await verifyPublished([{ name: '@factoria-js/http', version: '1.2.0', channel: 'latest' }], { registry: registry.registry, token, attempts: 1, delayMs: 0 })
  } finally {
    await registry.close()
  }
})

test('verifyPublished retries transient 404 and lagging metadata before succeeding', async () => {
  let calls = 0
  const fetchImpl: typeof fetch = async () => {
    calls++
    if (calls < 3) return new Response('', { status: calls === 1 ? 404 : 200 })
    return Response.json(packageDocument('@factoria-js/http', '1.2.0', 'latest'))
  }
  await verifyPublished([{ name: '@factoria-js/http', version: '1.2.0', channel: 'latest' }], { registry: 'http://registry.invalid/', token, fetchImpl, attempts: 3, delayMs: 0 })
  assert.equal(calls, 3)
})

test('verifyPublished fails after retries when the channel points elsewhere without leaking the token', async () => {
  const registry = await fakeRegistry({ '@factoria-js/http': {
    versions: { '1.2.0': { name: '@factoria-js/http', version: '1.2.0' } },
    'dist-tags': { latest: '1.1.9' },
  } })
  try {
    await assert.rejects(
      verifyPublished([{ name: '@factoria-js/http', version: '1.2.0', channel: 'latest' }], { registry: registry.registry, token, attempts: 2, delayMs: 0 }),
      (error: Error) => {
        assert.match(error.message, /did not verify/)
        assert.ok(!error.message.includes(token))
        return true
      },
    )
  } finally {
    await registry.close()
  }
})

test('runRelease dry-run publishes in rehearsal mode and skips verification, catch-up, and tags', async () => {
  const registry = await fakeRegistry()
  const repos = createRepos()
  const npmrcPaths: string[] = []
  const commands: { command: string; args: readonly string[]; cwd: string; env: NodeJS.ProcessEnv }[] = []
  try {
    for (const pkg of basePackages) mkdirSync(resolve(repos.cwd, pkg.dir), { recursive: true })
    const result = await runRelease({
      cwd: repos.cwd,
      packages: basePackages,
      registry: registry.registry,
      token,
      dryRun: true,
      runCommand: (command, args, options) => {
        commands.push({ command, args, ...options })
        npmrcPaths.push(options.env.NPM_CONFIG_USERCONFIG!)
        assert.match(readFileSync(options.env.NPM_CONFIG_USERCONFIG!, 'utf8'), new RegExp(token))
      },
      summaryFile: join(repos.directory, 'summary.md'),
    })
    assert.equal(commands.length, 3)
    assert.ok(commands.every(({ args }) => args.includes('--dry-run')))
    assert.ok(commands.every(({ command }) => command === 'pnpm'))
    assert.deepEqual(result.verified, [])
    assert.deepEqual(result.tagged, [])
    assert.equal(git(['tag', '--list'], repos.cwd), '')
    assert.equal(registry.packages.size, 0, 'dry run never changes registry state')
    const summary = readFileSync(join(repos.directory, 'summary.md'), 'utf8')
    assert.match(summary, /Dry run/)
    assert.ok(!summary.includes(token))
    assert.ok(npmrcPaths.every((path) => !requireExists(path)))
  } finally {
    await registry.close()
    repos.cleanup()
  }
})

function requireExists(path: string): boolean {
  try {
    readFileSync(path)
    return true
  } catch {
    return false
  }
}

test('runRelease publishes only new versions, catches up stable tags, verifies, tags, pushes, and summarizes', async () => {
  const registry = await fakeRegistry({
    '@factoria-js/http': packageDocument('@factoria-js/http', '1.2.0', 'latest'),
  })
  const repos = createRepos()
  const packages = basePackages
  const invoked: { command: string; args: readonly string[] }[] = []
  try {
    for (const pkg of packages) mkdirSync(resolve(repos.cwd, pkg.dir), { recursive: true })
    const summaryFile = join(repos.directory, 'summary.md')
    const result = await runRelease({
      cwd: repos.cwd,
      packages,
      registry: registry.registry,
      token,
      summaryFile,
      runCommand: (command, args, options) => {
        invoked.push({ command, args })
        if (command === 'pnpm') {
          const pkg = packages.find(({ dir }) => resolve(repos.cwd, dir) === options.cwd)!
          const channel = args[args.indexOf('--tag') + 1]!
          registry.packages.set(pkg.name, packageDocument(pkg.name, pkg.version, channel))
        }
      },
    })
    assert.deepEqual(invoked.filter(({ command }) => command === 'pnpm').map(({ args }) => args.at(-1)), ['latest', 'beta'])
    assert.deepEqual(invoked.filter(({ command }) => command === 'node').map(({ args }) => args), [['scripts/release-channel.ts', '--catch-up', '@factoria-js/new']])
    assert.deepEqual(result.published.map(({ name }) => name), ['@factoria-js/new', '@factoria-js/search'])
    assert.deepEqual(result.verified, result.published.map(({ name, version, channel }) => ({ name, version, channel })))
    assert.deepEqual(result.tagged, result.verified)
    assert.deepEqual(git(['tag', '--list'], repos.cwd).split('\n'), ['@factoria-js/new@1.0.0', '@factoria-js/search@2.0.0-beta.1'])
    const tagObjects = git(['cat-file', '-t', 'refs/tags/@factoria-js/new@1.0.0'], repos.cwd)
    assert.equal(tagObjects, 'commit', 'release tags are lightweight')
    assert.equal(git(['rev-parse', 'refs/tags/@factoria-js/new@1.0.0'], repos.cwd), git(['rev-parse', 'HEAD'], repos.cwd))
    const pushed = git(['ls-remote', '--tags', 'origin'], repos.cwd).split('\n')
    assert.equal(pushed.length, 2)
    assert.ok(pushed.some((line) => line.endsWith('refs/tags/@factoria-js/new@1.0.0')))
    assert.ok(pushed.some((line) => line.endsWith('refs/tags/@factoria-js/search@2.0.0-beta.1')))
    assert.match(readFileSync(summaryFile, 'utf8'), /Published/)
    assert.ok(!readFileSync(summaryFile, 'utf8').includes(token))
  } finally {
    await registry.close()
    repos.cleanup()
  }
})

test('runRelease with skipTags publishes and verifies on the mirror, and creates or pushes no tag', async () => {
  const registry = await fakeRegistry()
  const repos = createRepos()
  try {
    const pkg = basePackages[0]!
    mkdirSync(resolve(repos.cwd, pkg.dir), { recursive: true })
    const result = await runRelease({
      cwd: repos.cwd,
      packages: [pkg],
      registry: registry.registry,
      token,
      skipTags: true,
      runCommand: (command, args) => {
        if (command === 'pnpm') registry.packages.set(pkg.name, packageDocument(pkg.name, pkg.version, args[args.indexOf('--tag') + 1]!))
      },
    })
    assert.deepEqual(result.verified.map(({ name }) => name), [pkg.name])
    assert.deepEqual(result.tagged, [])
    assert.equal(git(['tag', '--list'], repos.cwd), '')
    assert.equal(git(['ls-remote', '--tags', 'origin'], repos.cwd), '')
  } finally {
    await registry.close()
    repos.cleanup()
  }
})

test('runRelease refuses to move a pre-existing tag that points at another commit', async () => {
  const registry = await fakeRegistry()
  const repos = createRepos()
  try {
    const pkg = basePackages[0]!
    mkdirSync(resolve(repos.cwd, pkg.dir), { recursive: true })
    const older = git(['rev-parse', 'HEAD'], repos.cwd)
    writeFileSync(join(repos.cwd, 'README.md'), 'second commit\n')
    git(['commit', '-am', 'second commit'], repos.cwd)
    const tag = `${pkg.name}@${pkg.version}`
    git(['tag', tag, older], repos.cwd)
    await assert.rejects(runRelease({
      cwd: repos.cwd,
      packages: [pkg],
      registry: registry.registry,
      token,
      runCommand: (command) => {
        if (command === 'pnpm') registry.packages.set(pkg.name, packageDocument(pkg.name, pkg.version, 'latest'))
      },
    }), (error: Error) => {
      assert.match(error.message, /Refusing to move existing tag/)
      assert.ok(!error.message.includes(token))
      return true
    })
  } finally {
    await registry.close()
    repos.cleanup()
  }
})

test('a rejected tag push is retried, and the release does not abort on the first rate limit', () => {
  const repos = createRepos()
  try {
    let pushes = 0
    const execGit = (args: readonly string[]): string => {
      if (args[0] === 'rev-parse' && args.includes('HEAD')) return 'abc123\n'
      if (args[0] === 'rev-parse') throw new Error('no such tag')
      if (args[0] === 'tag') return ''
      if (args[0] === 'ls-remote') return ''
      if (args[0] === 'push') {
        pushes += 1
        // GitHub rejects a burst of ref pushes; the third attempt succeeds.
        if (pushes < 3) throw new Error('git push origin refs/tags/x failed: could not push some refs')
        return ''
      }
      return ''
    }
    tagAndPush([{ name: '@factoria-js/core', version: '1.0.2', channel: 'latest', dir: '', document: {} } as never], { cwd: repos.cwd, execGit })
    assert.equal(pushes, 3)
  } finally {
    repos.cleanup()
  }
})

test('a tag that already exists on the remote counts as pushed', () => {
  const repos = createRepos()
  try {
    let pushes = 0
    const execGit = (args: readonly string[]): string => {
      if (args[0] === 'rev-parse' && args.includes('HEAD')) return 'abc123\n'
      if (args[0] === 'rev-parse') return 'abc123\n'
      if (args[0] === 'ls-remote') return 'abc123\trefs/tags/@factoria-js/core@1.0.2\n'
      if (args[0] === 'push') {
        pushes += 1
        throw new Error('could not push some refs')
      }
      return ''
    }
    tagAndPush([{ name: '@factoria-js/core', version: '1.0.2', channel: 'latest', dir: '', document: {} } as never], { cwd: repos.cwd, execGit })
    assert.equal(pushes, 1)
  } finally {
    repos.cleanup()
  }
})
