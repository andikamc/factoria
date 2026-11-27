import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createLogger, createRequestContext, redact, runWithContext } from '../src/index.ts'
import type { LoggerOptions } from '../src/index.ts'

function setup(options: LoggerOptions = {}) {
  const lines: string[] = []
  const logger = createLogger({ ...options, destination: { write: (line) => void lines.push(line) } })
  const records = (): Record<string, unknown>[] => lines.map((line) => JSON.parse(line) as Record<string, unknown>)
  return { logger, lines, records }
}

describe('logger', () => {
  it('writes one JSON line with level, time and msg', () => {
    const { logger, lines, records } = setup({ bindings: { app: 'demo' } })
    logger.info('hello', { answer: 42 })
    assert.equal(lines.length, 1)
    assert.ok(lines[0]?.endsWith('\n'))
    const [record] = records()
    assert.equal(record?.level, 'info')
    assert.equal(record?.msg, 'hello')
    assert.equal(record?.app, 'demo')
    assert.equal(record?.answer, 42)
    assert.ok(!Number.isNaN(Date.parse(String(record?.time))))
  })

  it('accepts (fields, message) as well as (message, fields)', () => {
    const { logger, records } = setup()
    logger.info({ a: 1 }, 'with fields first')
    assert.equal(records()[0]?.msg, 'with fields first')
    assert.equal(records()[0]?.a, 1)
  })

  it('adds the request id of the current context', () => {
    const { logger, records } = setup()
    runWithContext(createRequestContext({ requestId: 'req-123' }), () => logger.info('inside'))
    logger.info('outside')
    assert.equal(records()[0]?.requestId, 'req-123')
    assert.equal('requestId' in (records()[1] ?? {}), false)
  })

  it('redacts default keys at any depth, case-insensitively', () => {
    const { logger, lines, records } = setup()
    logger.info('login', {
      password: 'hunter2',
      Authorization: 'Bearer abc',
      nested: { deep: [{ API_KEY: 'k', api_key: 'k2', refreshToken: 't', ok: 'visible' }] },
      headers: { 'Set-Cookie': 'sid=1', cookie: 'sid=2' },
    })
    const output = lines.join('')
    for (const secret of ['hunter2', 'Bearer abc', 'sid=1', 'sid=2', '"k2"', '"t"']) {
      assert.ok(!output.includes(secret), `${secret} leaked`)
    }
    const record = records()[0] as { password: string; Authorization: string; nested: { deep: Record<string, string>[] } }
    assert.equal(record.password, '[REDACTED]')
    assert.equal(record.Authorization, '[REDACTED]')
    assert.equal(record.nested.deep[0]?.api_key, '[REDACTED]')
    assert.equal(record.nested.deep[0]?.ok, 'visible')
  })

  it('redacts dotted paths only at that path', () => {
    const { logger, records } = setup({ redact: ['user.ssn', 'pin'] })
    logger.info('x', { user: { ssn: '111', name: 'a' }, other: { ssn: '222' }, nested: { PIN: '9' } })
    const record = records()[0] as { user: { ssn: string; name: string }; other: { ssn: string }; nested: { PIN: string } }
    assert.equal(record.user.ssn, '[REDACTED]')
    assert.equal(record.user.name, 'a')
    assert.equal(record.other.ssn, '222')
    assert.equal(record.nested.PIN, '[REDACTED]')
  })

  it('serializes errors as type, message, stack and code', () => {
    const { logger, records } = setup()
    const error = Object.assign(new TypeError('bad input'), { code: 'E_BAD' })
    logger.error('failed', { err: error })
    const err = (records()[0] as { err: Record<string, string> }).err
    assert.equal(err.type, 'TypeError')
    assert.equal(err.message, 'bad input')
    assert.equal(err.code, 'E_BAD')
    assert.match(err.stack ?? '', /bad input/)
  })

  it('survives circular references', () => {
    const { logger, records } = setup()
    const loop: Record<string, unknown> = { name: 'loop' }
    loop.self = loop
    logger.info('cycle', { loop })
    assert.equal((records()[0] as { loop: { self: string } }).loop.self, '[Circular]')
  })

  it('child() merges bindings and keeps redaction', () => {
    const { logger, records } = setup({ bindings: { app: 'demo' } })
    logger.child({ plugin: '@acme/audit' }).info('boot', { token: 'abc' })
    const record = records()[0]
    assert.equal(record?.plugin, '@acme/audit')
    assert.equal(record?.app, 'demo')
    assert.equal(record?.token, '[REDACTED]')
  })

  it('F7: redacts common spellings and URL passwords', () => {
    const { logger, lines, records } = setup()
    logger.info('x', {
      access_token: 'S1',
      refresh_token: 'S2',
      id_token: 'S3',
      client_secret: 'S4',
      password_confirmation: 'S5',
      newPassword: 'S6',
      'x-api-key': 'S7',
      'proxy-authorization': 'S8',
      databaseUrl: 'postgres://u:DBPW@db/x',
      list: ['https://a:LISTPW@host/path'],
      harmless: 'https://example.com/path',
      note: 'plain',
    })
    const output = lines.join('')
    for (const secret of ['S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7', 'S8', 'DBPW', 'LISTPW']) {
      assert.ok(!output.includes(`"${secret}"`) && !output.includes(secret + '@'), `${secret} leaked`)
    }
    const record = records()[0] as Record<string, unknown>
    assert.equal(record.access_token, '[REDACTED]')
    assert.equal(record.databaseUrl, 'postgres://u:[REDACTED]@db/x')
    assert.equal(record.harmless, 'https://example.com/path')
    assert.equal(record.note, 'plain')
  })

  it('F7: redact() is exported, pure and honours extra dotted paths', () => {
    const input = { user: { ssn: '111', token: 't' }, other: { ssn: '222' }, url: 'redis://:pw@cache:6379' }
    const out = redact(input, ['user.ssn']) as { user: Record<string, string>; other: Record<string, string>; url: string }
    assert.equal(out.user.ssn, '[REDACTED]')
    assert.equal(out.user.token, '[REDACTED]')
    assert.equal(out.other.ssn, '222')
    assert.equal(out.url, 'redis://:[REDACTED]@cache:6379')
    assert.equal(input.user.token, 't')
    assert.equal(redact('plain'), 'plain')
  })

  it('F9: fields and bindings cannot overwrite level, time, msg or requestId', () => {
    const { logger, records } = setup({ bindings: { level: 'fatal', msg: 'bound' } })
    runWithContext(createRequestContext({ requestId: 'real-id' }), () =>
      logger.info({ level: 'fatal', msg: 'forged', requestId: 'victim', time: '1970-01-01T00:00:00.000Z' }, 'real'),
    )
    logger.info({ requestId: 'victim' }, 'no context')
    const [inside, outside] = records()
    assert.equal(inside?.level, 'info')
    assert.equal(inside?.msg, 'real')
    assert.equal(inside?.requestId, 'real-id')
    assert.notEqual(inside?.time, '1970-01-01T00:00:00.000Z')
    assert.equal('requestId' in (outside ?? {}), false)
  })

  it('filters by level', () => {
    const { logger, lines } = setup({ level: 'warn' })
    logger.info('hidden')
    logger.warn('shown')
    assert.equal(lines.length, 1)
    assert.equal(logger.isLevelEnabled('error'), true)
    assert.equal(logger.isLevelEnabled('debug'), false)
    const silent = setup({ level: 'silent' })
    silent.logger.fatal('nothing')
    assert.equal(silent.lines.length, 0)
  })

  it('redacts passphrase, dbpass and word-boundary pass/pwd without matching passengers/compass/bypass', () => {
    const out = redact({
      pass: 's1',
      user_pass: 's2',
      userPass: 's3',
      pwd: 's4',
      db_pwd: 's5',
      dbPwd: 's6',
      ssh_passphrase: 's7',
      dbpass: 's8',
      DB_PASS: 's9',
      passengers: 12,
      compass: 'N',
      bypass: false,
      passport: 'P1',
      bypassAuth: true,
    }) as Record<string, unknown>
    for (const key of ['pass', 'user_pass', 'userPass', 'pwd', 'db_pwd', 'dbPwd', 'ssh_passphrase', 'dbpass', 'DB_PASS']) {
      assert.equal(out[key], '[REDACTED]', key)
    }
    assert.equal(out.passengers, 12)
    assert.equal(out.compass, 'N')
    assert.equal(out.bypass, false)
    assert.equal(out.passport, 'P1')
    assert.equal(out.bypassAuth, true)
  })
})
