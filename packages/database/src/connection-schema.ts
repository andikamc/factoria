import type { StandardSchemaV1 } from '@factoria-js/core'
import type { ConnectionSpec } from './registry.ts'

/** Whitespace or a control character, which a host name never contains. */
const SPACE_OR_CONTROL = /[\s\p{Cc}]/u

/**
 * A Standard Schema for a `ConnectionSpec` that arrives in a request. `host` is 1 to 255 characters with no spaces
 * or control characters; `port` is a whole number from 1 to 65535; `database` and `user` are strings up to 255
 * characters; `password` is a string up to 1024; `ssl` is a boolean (the object form of `ssl` is not accepted from
 * a request); `engine` is `mysql` or `postgres`. Unknown keys are dropped. An issue names the field, never its value,
 * so a password cannot appear in an error.
 */
export const connectionSpecSchema: StandardSchemaV1<unknown, ConnectionSpec> = {
  '~standard': {
    version: 1,
    vendor: 'factoria',
    validate(value) {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return { issues: [{ message: 'the connection spec must be an object' }] }
      }
      const { host, port, database, user, password, ssl, engine } = value as Record<string, unknown>
      const issues: StandardSchemaV1.Issue[] = []
      const fail = (field: string, message: string): void => {
        issues.push({ message: `${field} ${message}`, path: [field] })
      }

      if (typeof host !== 'string' || host.length === 0 || host.length > 255 || SPACE_OR_CONTROL.test(host)) {
        fail('host', 'must be 1 to 255 characters with no spaces or control characters')
      }
      if (port !== undefined && (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535)) {
        fail('port', 'must be a whole number from 1 to 65535')
      }
      if (database !== undefined && (typeof database !== 'string' || database.length > 255)) {
        fail('database', 'must be a string of at most 255 characters')
      }
      if (user !== undefined && (typeof user !== 'string' || user.length > 255)) {
        fail('user', 'must be a string of at most 255 characters')
      }
      if (password !== undefined && (typeof password !== 'string' || password.length > 1024)) {
        fail('password', 'must be a string of at most 1024 characters')
      }
      if (ssl !== undefined && typeof ssl !== 'boolean') fail('ssl', 'must be true or false')
      if (engine !== undefined && engine !== 'mysql' && engine !== 'postgres') fail('engine', "must be 'mysql' or 'postgres'")

      if (issues.length > 0) return { issues }
      const spec: ConnectionSpec = {
        host: host as string,
        ...(port === undefined ? {} : { port: port as number }),
        ...(database === undefined ? {} : { database: database as string }),
        ...(user === undefined ? {} : { user: user as string }),
        ...(password === undefined ? {} : { password: password as string }),
        ...(ssl === undefined ? {} : { ssl: ssl as boolean }),
        ...(engine === undefined ? {} : { engine: engine as 'mysql' | 'postgres' }),
      }
      return { value: spec }
    },
  },
}
