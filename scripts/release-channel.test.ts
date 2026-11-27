import { strict as assert } from 'node:assert'
import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { changedReleaseTags, channelOf, compareVersions, parseReleaseTag, releaseOf, staleChannelTags, tokenFor, workspacePackages } from './release-channel.ts'

const run = promisify(execFile)
const root = resolve(import.meta.dirname, '..')

test('a prerelease publishes under its channel, never latest', () => {
  assert.equal(channelOf('1.5.0'), 'latest')
  assert.equal(channelOf('1.5.0-beta.0'), 'beta')
  assert.equal(channelOf('1.5.0-beta.12'), 'beta')
  assert.equal(channelOf('1.6.0-alpha.3'), 'alpha')
  assert.equal(channelOf('2.0.0-rc.1'), 'rc')
  assert.equal(channelOf('1.5.0+build.7'), 'latest', 'build metadata is not a prerelease')
})

test('a malformed version or channel fails instead of publishing under a tag nobody installs', () => {
  for (const bad of ['1.5', 'v1.5.0', '1.5.0-bta.0', '1.5.0-beta', '1.5.0-beta.01', '1.5.0-next.0', '01.5.0']) {
    assert.throws(() => channelOf(bad), Error, bad)
  }
})

test('a release tag names one package and its exact version', () => {
  assert.deepEqual(parseReleaseTag('@factoria/http@1.7.0'), { name: '@factoria/http', version: '1.7.0' })
  assert.deepEqual(parseReleaseTag('@factoria/activity-log@2.0.0-rc.1'), { name: '@factoria/activity-log', version: '2.0.0-rc.1' })
  for (const bad of ['v1.7.0', '@factoria/http', '@factoria/@1.0.0', 'http@1.7.0', '@other/http@1.0.0', '@factoria/http@1.7.0-bta.0']) {
    assert.throws(() => parseReleaseTag(bad), Error, bad)
  }
})

test('a tag must match the version of the package it names', () => {
  const packages = [
    { name: '@factoria/http', version: '1.7.0', dir: 'packages/http' },
    { name: '@factoria/ignition', version: '1.0.0-beta.0', dir: 'packages/ignition' },
  ]
  assert.deepEqual(releaseOf('@factoria/http@1.7.0', packages), { ...packages[0], channel: 'latest' })
  assert.equal(releaseOf('@factoria/ignition@1.0.0-beta.0', packages).channel, 'beta', 'each package has its own channel')
  assert.throws(() => releaseOf('@factoria/http@1.6.0', packages), /does not match @factoria\/http's version 1\.7\.0/)
  assert.throws(() => releaseOf('@factoria/nope@1.0.0', packages), /not a public workspace package/)
})

test('the tags of a release are the packages whose version moved, new packages included', () => {
  const before = { '@factoria/core': '1.6.0', '@factoria/http': '1.6.0', '@factoria/orm': '1.6.0' }
  const after = { '@factoria/core': '1.6.0', '@factoria/http': '1.7.0', '@factoria/orm': '1.6.1', '@factoria/ignition': '1.0.0' }
  assert.deepEqual(changedReleaseTags(before, after), ['@factoria/http@1.7.0', '@factoria/ignition@1.0.0', '@factoria/orm@1.6.1'])
  assert.deepEqual(changedReleaseTags(after, after), [], 'nothing bumped, nothing to tag')
})

test('the CLI checks a tag against the workspace and prints the package, its dist-tag and folder', async () => {
  const core = workspacePackages().find((pkg) => pkg.name === '@factoria/core')!
  assert.equal(JSON.parse(readFileSync(resolve(root, 'packages/core/package.json'), 'utf8')).version, core.version)
  const script = resolve(import.meta.dirname, 'release-channel.ts')
  const ok = await run(process.execPath, ['--no-warnings', script, `@factoria/core@${core.version}`])
  assert.equal(ok.stdout, `@factoria/core ${channelOf(core.version)} packages/core\n`)
  await assert.rejects(run(process.execPath, ['--no-warnings', script, '@factoria/core@0.0.1']), (error: { stderr: string }) => /does not match/.test(error.stderr))
  await assert.rejects(run(process.execPath, ['--no-warnings', script, 'v1.6.0']), (error: { stderr: string }) => /not a release tag/.test(error.stderr))
})

test('versions compare by SemVer precedence', () => {
  const ordered = ['1.4.0', '1.5.0-alpha.0', '1.5.0-alpha.2', '1.5.0-alpha.10', '1.5.0-beta.0', '1.5.0-beta.1', '1.5.0-rc.0', '1.5.0', '1.5.1', '1.6.0-alpha.0', '2.0.0']
  for (let index = 1; index < ordered.length; index++) {
    assert.ok(compareVersions(ordered[index - 1]!, ordered[index]!) < 0, `${ordered[index - 1]} < ${ordered[index]}`)
    assert.ok(compareVersions(ordered[index]!, ordered[index - 1]!) > 0)
  }
  assert.equal(compareVersions('1.5.0', '1.5.0'), 0)
})

test('a stable release moves only the prerelease tags left behind it', () => {
  assert.deepEqual(staleChannelTags({ latest: '1.4.0', beta: '1.5.0-beta.0' }, '1.5.0'), ['beta'])
  assert.deepEqual(staleChannelTags({ latest: '1.4.0', alpha: '1.5.0-alpha.3', beta: '1.5.0-beta.1', rc: '1.5.0-rc.0' }, '1.5.0'), ['alpha', 'beta', 'rc'])
  assert.deepEqual(staleChannelTags({ latest: '1.4.0', alpha: '1.6.0-alpha.0', beta: '1.5.0-beta.0' }, '1.5.0'), ['beta'], 'an alpha of the next minor stays')
  assert.deepEqual(staleChannelTags({ latest: '1.5.0', beta: '1.5.0' }, '1.5.0'), [], 'already caught up')
  assert.deepEqual(staleChannelTags({ latest: '1.4.0' }, '1.5.0'), [], 'never touches latest')
})

test('the publish token is read from the npmrc entry of that registry, with or without a port', () => {
  const npmrc = '@factoria:registry=https://registry.factoria.id/\n//registry.factoria.id/:_authToken=abc\n//127.0.0.1:4873/:_authToken=local\n'
  assert.equal(tokenFor('https://registry.factoria.id/', npmrc), 'abc')
  assert.equal(tokenFor('https://registry.factoria.id', npmrc), 'abc', 'trailing slash optional')
  assert.equal(tokenFor('http://127.0.0.1:4873/', npmrc), 'local', 'a host with a port')
  assert.equal(tokenFor('http://other.svc/', npmrc), undefined)
})

test('publish.yml publishes the one package a release tag names, with its dist-tag', () => {
  const workflow = readFileSync(resolve(root, '.github/workflows/publish.yml'), 'utf8')
  assert.match(workflow, /tags: \['@factoria\/\*@\*'\]/)
  assert.match(workflow, /node scripts\/release-channel\.ts "\$RELEASE_TAG"/)
  assert.match(workflow, /\(cd "\$dir" && NPM_CONFIG_USERCONFIG="\$rc" pnpm publish \$flags --tag "\$tag"\)/)
  assert.ok(!/pnpm publish -r/.test(workflow), 'never publishes every package')
  assert.match(workflow, /if \[ "\$tag" = "latest" \] && \[ "\$DRY_RUN" != "true" \]; then\n\s+NPM_CONFIG_USERCONFIG="\$rc" REGISTRY="[^"]+" node scripts\/release-channel\.ts --catch-up "\$name"/, 'a stable publish moves that package\'s stale prerelease tags')
})
