import { strict as assert } from 'node:assert'
import { execFile } from 'node:child_process'
import { readFileSync } from '@factoria-js/support/fs'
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
  assert.deepEqual(parseReleaseTag('@factoria-js/http@1.7.0'), { name: '@factoria-js/http', version: '1.7.0' })
  assert.deepEqual(parseReleaseTag('@factoria-js/activity-log@2.0.0-rc.1'), { name: '@factoria-js/activity-log', version: '2.0.0-rc.1' })
  for (const bad of ['v1.7.0', '@factoria-js/http', '@factoria-js/@1.0.0', 'http@1.7.0', '@other/http@1.0.0', '@factoria-js/http@1.7.0-bta.0']) {
    assert.throws(() => parseReleaseTag(bad), Error, bad)
  }
})

test('a tag must match the version of the package it names', () => {
  const packages = [
    { name: '@factoria-js/http', version: '1.7.0', dir: 'packages/http' },
    { name: '@factoria-js/ignition', version: '1.0.0-beta.0', dir: 'packages/ignition' },
  ]
  assert.deepEqual(releaseOf('@factoria-js/http@1.7.0', packages), { ...packages[0], channel: 'latest' })
  assert.equal(releaseOf('@factoria-js/ignition@1.0.0-beta.0', packages).channel, 'beta', 'each package has its own channel')
  assert.throws(() => releaseOf('@factoria-js/http@1.6.0', packages), /does not match @factoria-js\/http's version 1\.7\.0/)
  assert.throws(() => releaseOf('@factoria-js/nope@1.0.0', packages), /not a public workspace package/)
})

test('the tags of a release are the packages whose version moved, new packages included', () => {
  const before = { '@factoria-js/core': '1.6.0', '@factoria-js/http': '1.6.0', '@factoria-js/orm': '1.6.0' }
  const after = { '@factoria-js/core': '1.6.0', '@factoria-js/http': '1.7.0', '@factoria-js/orm': '1.6.1', '@factoria-js/ignition': '1.0.0' }
  assert.deepEqual(changedReleaseTags(before, after), ['@factoria-js/http@1.7.0', '@factoria-js/ignition@1.0.0', '@factoria-js/orm@1.6.1'])
  assert.deepEqual(changedReleaseTags(after, after), [], 'nothing bumped, nothing to tag')
})

test('the CLI checks a tag against the workspace and prints the package, its dist-tag and folder', async () => {
  const core = workspacePackages().find((pkg) => pkg.name === '@factoria-js/core')!
  assert.equal(JSON.parse(readFileSync(resolve(root, 'packages/core/package.json'), 'utf8')).version, core.version)
  const script = resolve(import.meta.dirname, 'release-channel.ts')
  const ok = await run(process.execPath, ['--no-warnings', script, `@factoria-js/core@${core.version}`])
  assert.equal(ok.stdout, `@factoria-js/core ${channelOf(core.version)} packages/core\n`)
  await assert.rejects(run(process.execPath, ['--no-warnings', script, '@factoria-js/core@0.0.1']), (error: { stderr: string }) => /does not match/.test(error.stderr))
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
  const npmrc = '@factoria-js:registry=https://registry.npmjs.org/\n//registry.npmjs.org/:_authToken=abc\n//127.0.0.1:4873/:_authToken=local\n'
  assert.equal(tokenFor('https://registry.npmjs.org/', npmrc), 'abc')
  assert.equal(tokenFor('https://registry.npmjs.org', npmrc), 'abc', 'trailing slash optional')
  assert.equal(tokenFor('http://127.0.0.1:4873/', npmrc), 'local', 'a host with a port')
  assert.equal(tokenFor('http://other.svc/', npmrc), undefined)
})

test('publish.yml republishes the one package a release tag names, with its dist-tag, to GitHub Packages', () => {
  const workflow = readFileSync(resolve(root, '.github/workflows/publish.yml'), 'utf8')
  // Manual only: release.yml pushes one tag per package, so a tag trigger would start a run for every package.
  assert.ok(!/^\s+push:/m.test(workflow), 'no tag trigger')
  assert.match(workflow, /workflow_dispatch:/)
  assert.match(workflow, /node scripts\/release-channel\.ts "\$RELEASE_TAG"/)
  assert.match(workflow, /flags="--no-git-checks --access public --tag \$tag"/, 'publishes on the dist-tag the version implies')
  assert.match(workflow, /\(cd "\$dir" && NPM_CONFIG_USERCONFIG="\$rc" pnpm publish \$flags\)/)
  assert.ok(!/pnpm publish -r/.test(workflow), 'never publishes every package')
  assert.match(workflow, /if \[ "\$tag" = "latest" \] && \[ "\$DRY_RUN" != "true" \]; then\n\s+NPM_CONFIG_USERCONFIG="\$rc" REGISTRY="[^"]+" node scripts\/release-channel\.ts --catch-up "\$name"/, 'a stable publish moves that package\'s stale prerelease tags')
  assert.match(workflow, /^\s+publish npm\.pkg\.github\.com "\$GH_PACKAGES_TOKEN"$/m)
  assert.ok(!/registry\.npmjs\.org/.test(workflow), 'npmjs is not a target any more (ADR 0026)')
})

test('release.yml publishes to GitHub Packages on a change under packages/ and tags', () => {
  const workflow = readFileSync(resolve(root, '.github/workflows/release.yml'), 'utf8')
  assert.match(workflow, /^\s+paths:\n\s+- 'packages\/\*\*'$/m, 'a change under packages/ starts a release')
  assert.match(workflow, /^\s+REGISTRY: https:\/\/npm\.pkg\.github\.com\/$/m)
  assert.ok(!/MIRROR_REGISTRY/.test(workflow), 'one registry, not a primary and a mirror')
  assert.ok(!/registry\.npmjs\.org/.test(workflow), 'npmjs is not a target any more (ADR 0026)')
  assert.ok(!/NPM_TOKEN/.test(workflow), 'no npmjs token in the release workflow')
  assert.match(workflow, /^\s+REGISTRY_TOKEN: \$\{\{ secrets\.GH_PACKAGES_TOKEN \|\| secrets\.GITHUB_TOKEN \}\}$/m)
  assert.equal(workflow.match(/REGISTRY_TOKEN: \$\{\{ secrets\.GH_PACKAGES_TOKEN/g)?.length, 2, 'the plan step reads the registry too, and it needs the token')
  assert.ok(!/--require-release-commit/.test(workflow), 'a version bump publishes by itself, with no commit-subject gate')
  assert.equal(workflow.match(/^\s+run: node scripts\/release-publish\.ts$/gm)?.length, 1, 'one publish run, not a publish and a mirror')
})
