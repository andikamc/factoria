import { strict as assert } from 'node:assert'
import { readFileSync, writeFileSync } from '@factoria-js/support/fs'
import { resolve } from 'node:path'
import { after, describe, it } from 'node:test'
import { createKernel } from '../src/kernel.ts'
import { dockerfile, dockerfileCopies, dockerfileProblems } from '../src/docker.ts'
import { capture, makeProject, removeProjects } from './helpers.ts'

const dirs: string[] = []
after(() => removeProjects(dirs))

const appFiles = (): Record<string, string> => ({
  'factoria.config.ts': 'export default {}\n',
  'package.json': JSON.stringify({ name: 'check-app', version: '0.0.0', type: 'module', scripts: { build: 'mkdir -p dist/bin && cp bin/server.ts dist/bin/server.js' } }),
  'bin/server.ts': 'console.log("ok")\n',
})

const allExist = (): boolean => true

describe('dockerfileCopies', () => {
  it('parses context and --from COPY lines and skips --chown flags', () => {
    const copies = dockerfileCopies('COPY package.json pnpm-lock.yaml* ./\nCOPY --chown=node:node --from=build /app/dist ./dist\nCOPY . .\n')
    assert.deepEqual(copies, [
      { sources: ['package.json', 'pnpm-lock.yaml*'], dest: './' },
      { from: 'build', sources: ['/app/dist'], dest: './dist' },
      { sources: ['.'], dest: '.' },
    ])
  })

  it('reads the COPY lines of a generated Dockerfile, with and without optional folders', () => {
    const bare = dockerfileCopies(dockerfile('dist', { copy: [] }))
    assert.ok(bare.some((copy) => copy.from === 'build' && copy.sources[0] === '/app/dist' && copy.dest === './dist'))
    assert.ok(!bare.some((copy) => copy.sources.includes('/app/resources')))
    const full = dockerfileCopies(dockerfile('dist', { copy: ['resources', 'public', 'lang'], patches: true }))
    for (const folder of ['resources', 'public', 'lang']) {
      assert.ok(full.some((copy) => copy.from === 'build' && copy.sources[0] === `/app/${folder}` && copy.dest === `./${folder}`), folder)
    }
    assert.ok(full.some((copy) => copy.sources[0] === 'patches' && copy.from === undefined))
  })
})

describe('dockerfileProblems', () => {
  it('reports nothing for a generated Dockerfile whose folders exist', () => {
    const text = dockerfile('dist', { copy: ['resources', 'public', 'lang'], writable: ['storage'], patches: true })
    assert.deepEqual(dockerfileProblems(text, allExist), [])
  })

  it('names a runtime folder that the project has but the Dockerfile does not copy', () => {
    const text = dockerfile('dist', { copy: ['public'] }).replace('COPY --from=build /app/public ./public\n', '')
    const problems = dockerfileProblems(text, (path) => path === 'resources' || path === 'public' || path === 'package.json')
    assert.equal(problems.length, 2)
    assert.match(problems.join('\n'), /"resources" exists in the project/)
    assert.match(problems.join('\n'), /"public" exists in the project/)
  })
})

describe('fct build --docker --check', () => {
  it('passes for a generated Dockerfile', async () => {
    const dir = makeProject('docker-check-pass', appFiles())
    dirs.push(dir)
    const stdout = capture()
    assert.equal(await createKernel({ cwd: dir, stdout, stderr: capture() }).run(['build', '--docker', '--check']), 0)
    assert.match(stdout.output, /Docker build check passed/)
  })

  it('fails naming resources when a hand-edited Dockerfile drops it while the folder exists', async () => {
    const dir = makeProject('docker-check-resources', { ...appFiles(), 'resources/lang.json': '{}\n' })
    dirs.push(dir)
    assert.equal(await createKernel({ cwd: dir, stdout: capture(), stderr: capture() }).run(['build', '--docker']), 0)
    const path = resolve(dir, 'Dockerfile')
    writeFileSync(path, readFileSync(path, 'utf8').replace(/^COPY --from=build \/app\/resources.*\n/m, ''))
    const stderr = capture()
    assert.equal(await createKernel({ cwd: dir, stdout: capture(), stderr }).run(['build', '--docker', '--check']), 1)
    assert.match(stderr.output, /FCT_E098/)
    assert.match(stderr.output, /"resources" exists in the project/)
  })

  it('fails naming a context COPY source that is missing on disk', async () => {
    const dir = makeProject('docker-check-missing', appFiles())
    dirs.push(dir)
    assert.equal(await createKernel({ cwd: dir, stdout: capture(), stderr: capture() }).run(['build', '--docker']), 0)
    const path = resolve(dir, 'Dockerfile')
    writeFileSync(path, readFileSync(path, 'utf8').replace('COPY package.json pnpm-lock.yaml* pnpm-workspace.yaml* .npmrc* ./\n', 'COPY package.json missing-config.json ./\n'))
    const stderr = capture()
    assert.equal(await createKernel({ cwd: dir, stdout: capture(), stderr }).run(['build', '--docker', '--check']), 1)
    assert.match(stderr.output, /COPY source "missing-config\.json" is missing from the project/)
  })

  it('refuses --check without --docker', async () => {
    const dir = makeProject('docker-check-alone', appFiles())
    dirs.push(dir)
    const stderr = capture()
    assert.equal(await createKernel({ cwd: dir, stdout: capture(), stderr }).run(['build', '--check']), 1)
    assert.match(stderr.output, /FCT_E098/)
  })
})
