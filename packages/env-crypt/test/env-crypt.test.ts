import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat, writeFile } from '@factoria-js/support/fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createKernel } from '@factoria-js/console'
import { FactoriaError } from '@factoria-js/core'
import { createTestApp } from '@factoria-js/testing'
import { ENV_KEY_NAME, VALUE_PREFIX, WHOLE_FILE_MARKER, decryptEnv, encryptEnv, envCrypt, envDecryptCommand, envEncryptCommand, generateEnvKey } from '../src/index.ts'

const KEY = generateEnvKey()

const SAMPLE = [
  '# Application',
  'APP_NAME=Factoria',
  '',
  'APP_KEY="base64:abc/def+ghi=="   # trailing comment',
  "SINGLE='it''s a value with # hash'",
  'export EXPORTED = spaced value',
  'EMPTY=',
  'URL=postgres://user:p%40ss@localhost:5432/db?sslmode=require',
  'MULTI="line one',
  'line two # not a comment',
  '  line three"',
  'AFTER_MULTI=yes',
  '   # indented comment',
  'UNICODE=Héllo wörld ✓ 日本語',
  'EQUALS=a=b=c',
  '',
  '',
  'LAST=no newline at the end',
].join('\n')

const VARIANTS: Array<[string, string]> = [
  ['mixed sample', SAMPLE],
  ['trailing newline', `${SAMPLE}\n`],
  ['CRLF line endings', SAMPLE.replaceAll('\n', '\r\n')],
  ['mixed line endings', 'A=1\r\nB=2\nC="x\r\ny"\r\n\n'],
  ['empty file', ''],
  ['only comments and blanks', '# a\n\n   \n# b\n'],
  ['unterminated quote', 'A="never closed\nB=2\n'],
  ['lines that merely look like entries', '=novalue\n1BAD=x\nsome text = here\n#COMMENTED=1\n'],
  ['the marker text inside a value', `A=${WHOLE_FILE_MARKER.trim()}\n`],
  ['a value that already starts with enc:v1:', `A=${VALUE_PREFIX}notreallyencrypted\n`],
]

for (const readable of [false, true]) {
  for (const [name, text] of VARIANTS) {
    test(`round trip is byte for byte (${readable ? 'readable' : 'whole-file'}): ${name}`, () => {
      const encrypted = encryptEnv(text, KEY, { readable })
      const decrypted = decryptEnv(encrypted, KEY)
      assert.equal(Buffer.from(decrypted).compare(Buffer.from(text)), 0)
    })
  }
}

test('readable mode keeps names, comments and blank lines and hides every value', () => {
  const encrypted = encryptEnv(SAMPLE, KEY, { readable: true })
  const lines = encrypted.split('\n')
  assert.equal(lines[0], '# Application')
  assert.match(lines[1] as string, /^APP_NAME=enc:v1:[A-Za-z0-9+/]+=*$/)
  assert.equal(lines[2], '')
  assert.match(lines[3] as string, /^APP_KEY=enc:v1:/)
  assert.match(encrypted, /^export EXPORTED = enc:v1:/m)
  assert.match(encrypted, /^EMPTY=$/m, 'an empty value has nothing to protect')
  assert.match(encrypted, /^AFTER_MULTI=enc:v1:/m)
  assert.ok(encrypted.includes('   # indented comment\n'))
  for (const secret of ['Factoria', 'p%40ss', 'line two', 'Héllo', 'no newline at the end', 'sslmode']) assert.ok(!encrypted.includes(secret), `"${secret}" leaked`)
  assert.ok(!encrypted.includes('line three'), 'a multi-line value is hidden as a whole')
})

test('whole-file mode hides everything, including the names', () => {
  const encrypted = encryptEnv(SAMPLE, KEY)
  assert.ok(encrypted.startsWith(WHOLE_FILE_MARKER))
  for (const visible of ['APP_NAME', 'Factoria', 'EXPORTED', 'Application']) assert.ok(!encrypted.includes(visible), visible)
})

test('encrypting twice gives different output (fresh nonce) that still decrypts', () => {
  assert.notEqual(encryptEnv(SAMPLE, KEY), encryptEnv(SAMPLE, KEY))
  assert.notEqual(encryptEnv(SAMPLE, KEY, { readable: true }), encryptEnv(SAMPLE, KEY, { readable: true }))
})

const flip = (text: string, at: number): string => `${text.slice(0, at)}${text[at] === 'A' ? 'B' : 'A'}${text.slice(at + 1)}`

function e118(run: () => unknown): FactoriaError {
  try {
    run()
  } catch (error) {
    assert.ok(error instanceof FactoriaError, String(error))
    assert.equal(error.code, 'FCT_E118')
    assert.equal(error.status, 500)
    return error
  }
  assert.fail('expected FCT_E118')
}

test('tampering, the wrong key and a missing key are FCT_E118', () => {
  const wholeFile = encryptEnv(SAMPLE, KEY)
  const readable = encryptEnv(SAMPLE, KEY, { readable: true })

  e118(() => decryptEnv(flip(wholeFile, WHOLE_FILE_MARKER.length + 30), KEY))
  e118(() => decryptEnv(wholeFile.trimEnd().slice(0, -8), KEY)) // truncated
  e118(() => decryptEnv(`${WHOLE_FILE_MARKER}not base64!!`, KEY))
  e118(() => decryptEnv(wholeFile, generateEnvKey())) // wrong key
  e118(() => decryptEnv(wholeFile, undefined))
  e118(() => decryptEnv(wholeFile, 'not-a-key'))

  const at = readable.indexOf(VALUE_PREFIX) + VALUE_PREFIX.length + 20
  e118(() => decryptEnv(flip(readable, at), KEY))
  e118(() => decryptEnv(readable, generateEnvKey()))
  // Moving a value under another name breaks it: the name is authenticated.
  const swapped = readable.replace('APP_NAME=', 'OTHER_NAME=')
  e118(() => decryptEnv(swapped, KEY))
  // Garbage after the prefix.
  e118(() => decryptEnv(`A=${VALUE_PREFIX}@@@\n`, KEY))
})

test('the plugin registers both commands through extend.command', async () => {
  await using app = await createTestApp({ plugins: [envCrypt()] })
  const names = app.app.extensions.get('command').map((entry) => (entry.args[0] as { name: string }).name)
  assert.deepEqual(names.toSorted(), ['env:decrypt', 'env:encrypt'])
})

async function withDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'fct-env-'))
  try {
    await run(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function runCli(dir: string, argv: string[], env: Record<string, string | undefined>) {
  let out = ''
  let err = ''
  const kernel = createKernel({ cwd: dir, env, stdout: { write: (chunk) => (out += chunk) }, stderr: { write: (chunk) => (err += chunk) } })
  kernel.register(envEncryptCommand)
  kernel.register(envDecryptCommand)
  return kernel.run(argv).then((code) => ({ code, out, err }))
}

test('fct env:encrypt / env:decrypt round trip files, both modes, with the key from FACTORIA_ENV_KEY', async () => {
  await withDir(async (dir) => {
    await writeFile(join(dir, '.env'), SAMPLE)
    for (const readable of [false, true]) {
      const encrypt = await runCli(dir, ['env:encrypt', '--force', ...(readable ? ['--readable'] : [])], { [ENV_KEY_NAME]: KEY })
      assert.equal(encrypt.code, 0, encrypt.err)
      assert.ok(!encrypt.out.includes(KEY), 'a key supplied by the user is never echoed')
      const encrypted = await readFile(join(dir, '.env.encrypted'), 'utf8')
      assert.equal(encrypted.startsWith(WHOLE_FILE_MARKER), !readable)
      assert.equal((await stat(join(dir, '.env.encrypted'))).mode & 0o077, 0, 'the encrypted file is private to the owner')

      const decrypt = await runCli(dir, ['env:decrypt', '--out', 'restored.env', '--force'], { [ENV_KEY_NAME]: KEY })
      assert.equal(decrypt.code, 0, decrypt.err)
      assert.equal(await readFile(join(dir, 'restored.env'), 'utf8'), SAMPLE)
    }
  })
})

test('fct env:encrypt generates and prints a key once when FACTORIA_ENV_KEY is missing', async () => {
  await withDir(async (dir) => {
    await writeFile(join(dir, 'app.env'), 'TOKEN=abc\n')
    const result = await runCli(dir, ['env:encrypt', '--file', 'app.env', '--out', 'app.env.enc'], {})
    assert.equal(result.code, 0, result.err)
    const printed = /FACTORIA_ENV_KEY=(base64:[A-Za-z0-9+/]+=*)/.exec(result.out)?.[1]
    assert.ok(printed !== undefined, `no key in output: ${result.out}`)
    assert.equal(decryptEnv(await readFile(join(dir, 'app.env.enc'), 'utf8'), printed), 'TOKEN=abc\n')
    // Without the key, decrypting fails cleanly with the documented code.
    const missing = await runCli(dir, ['env:decrypt', '--file', 'app.env.enc', '--out', 'x.env'], {})
    assert.equal(missing.code, 1)
    assert.match(missing.err, /FACTORIA_ENV_KEY/)
  })
})

test('the commands refuse to overwrite without --force, report bad input and tampered files', async () => {
  await withDir(async (dir) => {
    await writeFile(join(dir, '.env'), 'A=1\n')
    assert.equal((await runCli(dir, ['env:encrypt'], { [ENV_KEY_NAME]: KEY })).code, 0)
    const again = await runCli(dir, ['env:encrypt'], { [ENV_KEY_NAME]: KEY })
    assert.equal(again.code, 1)
    assert.match(again.err, /--force/)
    assert.equal((await runCli(dir, ['env:encrypt', '--file', 'missing.env', '--force'], { [ENV_KEY_NAME]: KEY })).code, 1)

    const encrypted = await readFile(join(dir, '.env.encrypted'), 'utf8')
    await writeFile(join(dir, '.env.encrypted'), `${encrypted.slice(0, -10)}AAAA\n`)
    const tampered = await runCli(dir, ['env:decrypt', '--out', 'out.env'], { [ENV_KEY_NAME]: KEY })
    assert.equal(tampered.code, 1)
    await assert.rejects(stat(join(dir, 'out.env')), 'no plain file is written when decryption fails')
  })
})
