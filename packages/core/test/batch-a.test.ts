import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { RootDirToken, createApp, createLogger, formatBytes, formatDuration, redact, redactText } from '../src/index.ts'
import type { Logger } from '../src/index.ts'

const quiet = (): Logger => createLogger({ level: 'silent' })
// redact() returns null-prototype objects; a JSON round trip gives plain ones for deepStrictEqual.
const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value)) as unknown

describe('formatBytes', () => {
  it('uses IEC units with one decimal below 10 and none from 10 up', () => {
    assert.equal(formatBytes(0), '0 B')
    assert.equal(formatBytes(1023), '1023 B')
    assert.equal(formatBytes(1536), '1.5 KiB')
    assert.equal(formatBytes(10_485_760), '10 MiB')
    assert.equal(formatBytes(1024 ** 3), '1.0 GiB')
  })

  it('moves to the next unit instead of showing 1024 of the current one', () => {
    assert.equal(formatBytes(1_048_575), '1.0 MiB')
  })

  it('caps at TiB', () => {
    assert.equal(formatBytes(1024 ** 5), '1024 TiB')
  })

  it('formats negative finite numbers with a leading sign and handles -0 cleanly', () => {
    assert.equal(formatBytes(-1), '-1 B')
    assert.equal(formatBytes(-1536), '-1.5 KiB')
    assert.equal(formatBytes(-10_485_760), '-10 MiB')
    assert.equal(formatBytes(-0), '0 B')
    assert.equal(formatBytes(-0.1), '0 B')
  })

  it('supports SI units when standard is si', () => {
    assert.equal(formatBytes(999, { standard: 'si' }), '999 B')
    assert.equal(formatBytes(1000, { standard: 'si' }), '1.0 KB')
    assert.equal(formatBytes(1500, { standard: 'si' }), '1.5 KB')
    assert.equal(formatBytes(999_500, { standard: 'si' }), '1.0 MB')
    assert.equal(formatBytes(10_000_000, { standard: 'si' }), '10 MB')
    assert.equal(formatBytes(-1500, { standard: 'si' }), '-1.5 KB')
  })

  it('throws RangeError for NaN or non-finite input', () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      assert.throws(() => formatBytes(bad), RangeError)
    }
  })
})

describe('formatDuration', () => {
  it('shows milliseconds below one second, rounded', () => {
    assert.equal(formatDuration(0), '0 ms')
    assert.equal(formatDuration(999.4), '999 ms')
  })

  it('shows seconds with one decimal below 10 s and whole seconds up to a minute', () => {
    assert.equal(formatDuration(1500), '1.5 s')
    assert.equal(formatDuration(42_000), '42 s')
  })

  it('shows minutes and seconds below an hour, then hours and minutes', () => {
    assert.equal(formatDuration(300_000), '5 min 0 s')
    assert.equal(formatDuration(3_600_000), '1 h 0 min')
    assert.equal(formatDuration(3_900_000), '1 h 5 min')
  })

  it('throws RangeError for negative, NaN or non-finite input', () => {
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(() => formatDuration(bad), RangeError)
    }
  })
})

describe('redact limits', () => {
  const input = { deep: { a: { b: { c: 'x' } } }, list: [1, 2, 3, 4], text: 'abcdefghij' }

  it('keeps the default output: depth 20, no array or string cap', () => {
    assert.deepEqual(plain(redact(input)), { deep: { a: { b: { c: 'x' } } }, list: [1, 2, 3, 4], text: 'abcdefghij' })
    assert.deepEqual(plain(redact(input, [], {})), plain(redact(input)))
  })

  it('applies maxDepth', () => {
    assert.deepEqual(plain(redact(input, [], { maxDepth: 2 })), { deep: { a: { b: '[MaxDepth]' } }, list: [1, 2, 3, 4], text: 'abcdefghij' })
  })

  it('keeps only the first maxArray items', () => {
    assert.deepEqual(plain(redact({ list: [1, 2, 3, 4] }, [], { maxArray: 2 })), { list: [1, 2] })
  })

  it('cuts strings to maxString characters followed by an ellipsis', () => {
    assert.deepEqual(plain(redact({ text: 'abcdefghij' }, [], { maxString: 4 })), { text: 'abcd…' })
    assert.deepEqual(plain(redact({ text: 'abc' }, [], { maxString: 4 })), { text: 'abc' })
  })
})

describe('redactText', () => {
  it('masks sensitive key=value pairs using the logger key list', () => {
    assert.equal(redactText('login user=ana password=hunter2 api_key=k1'), 'login user=ana password=[REDACTED] api_key=[REDACTED]')
  })

  it('masks the password of scheme://user:password@host', () => {
    assert.equal(redactText('connect postgres://u:DBPW@db/x'), 'connect postgres://u:[REDACTED]@db/x')
  })

  it('masks a secret that follows other pairs and keeps the pairs around it', () => {
    assert.equal(redactText('user=bob&password=hunter2'), 'user=bob&password=[REDACTED]')
    assert.equal(redactText('GET /x?user=bob&token=abc123 failed'), 'GET /x?user=bob&token=[REDACTED] failed')
    assert.equal(redactText('password=hunter2&user=bob'), 'password=[REDACTED]&user=bob')
    assert.equal(redactText('retry: api_key=K1,mode=fast'), 'retry: api_key=[REDACTED],mode=fast')
    assert.equal(redactText('a=1,password=x,b=2'), 'a=1,password=[REDACTED],b=2')
    assert.equal(redactText('password=a,b next'), 'password=[REDACTED] next')
    assert.equal(redactText('token=abc==;path=/'), 'token=[REDACTED];path=/')
    assert.equal(redactText('dsn=postgres://u:secretpw@db/x'), 'dsn=postgres://u:[REDACTED]@db/x')
    assert.equal(redactText('plain text no pairs'), 'plain text no pairs')
  })

  it('cuts the result to maxLength', () => {
    assert.equal(redactText('abcdefghij', { maxLength: 5 }), 'abcde…')
    assert.equal(redactText('abc'), 'abc')
  })

  it('stays fast on long text without pairs', () => {
    const inputs = [
      'a'.repeat(200_000),
      'a,'.repeat(100_000),
      'a.'.repeat(100_000),
      'a=b&'.repeat(50_000),
      'a:b,'.repeat(50_000),
      `x:${'a,'.repeat(100_000)}`,
    ]
    for (const input of inputs) {
      const start = performance.now()
      const result = redactText(input)
      const elapsed = performance.now() - start
      assert.equal(result, input)
      assert.ok(elapsed < 1000, `redactText took ${elapsed.toFixed(0)} ms`)
    }
  })

  it('masks passphrase, dbpass and word-boundary pass/pwd without touching harmless words', () => {
    assert.equal(
      redactText('pass=s1 user_pass=s2 userPass=s3 pwd=s4 db_pwd=s5 dbPwd=s6 passphrase=s7 dbpass=s8'),
      'pass=[REDACTED] user_pass=[REDACTED] userPass=[REDACTED] pwd=[REDACTED] db_pwd=[REDACTED] dbPwd=[REDACTED] passphrase=[REDACTED] dbpass=[REDACTED]',
    )
    assert.equal(
      redactText('passengers=12 compass=north bypass=true passport=ok bypassAuth=no'),
      'passengers=12 compass=north bypass=true passport=ok bypassAuth=no',
    )
  })

  it('masks key: value pairs including headers and JSON-like pairs without breaking URLs', () => {
    assert.equal(redactText('password: hunter2 next'), 'password: [REDACTED] next')
    assert.equal(redactText('api_key: K1, mode: fast'), 'api_key: [REDACTED], mode: fast')
    assert.equal(redactText('Authorization: Bearer eyJ123.abc'), 'Authorization: [REDACTED]')
    assert.equal(redactText('{"passphrase": "open sesame", "compass": "west"}'), '{"passphrase": [REDACTED], "compass": "west"}')
    assert.equal(redactText('url: https://example.com/a?token=abc'), 'url: https://example.com/a?token=[REDACTED]')
  })

  it('strips URL query strings with stripQuery: true and masks explicit secrets', () => {
    assert.equal(
      redactText('fetch https://example.com/blob?sv=2024&sig=SECRET#top failed', { stripQuery: true }),
      'fetch https://example.com/blob#top failed',
    )
    assert.equal(
      redactText('postgres://u:pw@db:5432/x?sslmode=require', { stripQuery: true }),
      'postgres://u:[REDACTED]@db:5432/x',
    )
    assert.equal(
      redactText('sent tok123 and tok1 in body', { secrets: ['tok1', 'tok123', ''] }),
      'sent [REDACTED] and [REDACTED] in body',
    )
  })
})

describe('RootDirToken', () => {
  it('resolves to the rootDir option from a created app container', async () => {
    const app = createApp({ rootDir: '/srv/app', processEnv: {}, loggerInstance: quiet(), loadConfigDir: false })
    await app.register()
    assert.equal(app.container.make(RootDirToken), '/srv/app')
    await app.shutdown()
  })

  it('defaults to the working directory when no rootDir is given', async () => {
    const app = createApp({ processEnv: {}, loggerInstance: quiet() })
    await app.register()
    assert.equal(app.container.make(RootDirToken), process.cwd())
    await app.shutdown()
  })
})
