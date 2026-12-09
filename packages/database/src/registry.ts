/**
 * Runtime connection registry (1.2.0): pools for client databases whose credentials arrive at run time
 * (one per distinct spec), with an allow-list, DNS private-address refusal, LRU eviction and idle close.
 *
 * Safety model:
 * - `allowedHosts` holds exact hostnames, IP addresses and CIDRs. The default (empty) refuses everything (FCT_E123).
 * - A listed hostname is resolved with DNS before connecting; every address it resolves to must be public, or
 *   inside a CIDR/IP on the list. Loopback, link-local (169.254.0.0/16, incl. cloud metadata), private,
 *   CGNAT, unique-local, multicast and unspecified addresses are refused unless their network is listed.
 * - A hostname that is not listed is allowed only when every address it resolves to is inside a listed CIDR.
 * - The built-in MySQL/PostgreSQL connections are pinned to the vetted address, so a second DNS answer
 *   (rebinding) cannot redirect the pool. TLS still verifies the certificate against the hostname.
 * - The password is part of the pool key (an HMAC with a per-registry random key) and is never logged or put
 *   in an error message.
 */
import { createHmac, randomBytes } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { BlockList, connect as connectSocket, isIP } from 'node:net'
import { FactoriaError } from '@factoria-js/core'
import type { Logger } from '@factoria-js/core'
import type { ConnectionConfig, Database, DatabaseDriver, DatabaseManager, DriverConnection, DriverTransaction, Row } from './contracts.ts'
import { mysql, postgres } from './drivers/index.ts'
import type { MysqlOptions, PostgresOptions } from './drivers/index.ts'
import { createDatabaseManager } from './manager.ts'

/** Keys of driver options that choose where a pool connects; only the vetted spec may set them. */
const TARGET_KEYS: ReadonlySet<string> = new Set(['url', 'host', 'port', 'database', 'user', 'password', 'ssl', 'pool'])

/** Driver settings without any key that names a target (also for untyped callers: `url` would win over `host`). */
function settings<T extends object>(value: T | undefined): Partial<T> {
  if (value === undefined) return {}
  const out: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) if (!TARGET_KEYS.has(key)) out[key] = item
  return out as Partial<T>
}

/** Credentials of one client database, as they arrive at run time. */
export interface ConnectionSpec {
  /** Default `'mysql'` (MySQL and MariaDB). */
  readonly engine?: 'mysql' | 'postgres'
  readonly host: string
  /** Default 3306 (mysql) or 5432 (postgres). */
  readonly port?: number
  readonly database?: string
  readonly user?: string
  readonly password?: string
  readonly ssl?: boolean | Readonly<Record<string, unknown>>
}

export interface ResolvedAddress {
  readonly address: string
  readonly family: number
}

export interface ConnectionRegistryOptions {
  /** Exact hostnames, IP addresses and CIDRs (`10.20.0.0/16`, `fd00:abcd::/48`). Default `[]`: everything is refused. */
  readonly allowedHosts?: readonly string[]
  /** Open pools kept at most; the least recently used one is closed above it. Default 50. */
  readonly maxConnections?: number
  /** A pool unused for this many ms is closed. Default 300 000 (5 min). */
  readonly idleMs?: number
  /** Connections per pool. Default 5. */
  readonly poolSize?: number
  /**
   * Options for every MySQL/MariaDB pool the built-in builder opens, e.g. `{ timezone: 'server', connectRetry: false }`.
   * The target (`host`, `port`, `database`, `user`, `password`, `ssl`, `url`) always comes from the spec and the pool size
   * from `poolSize`, so these cannot redirect a pool; pinning to the vetted address still applies.
   */
  readonly mysql?: Omit<MysqlOptions, 'url' | 'host' | 'port' | 'database' | 'user' | 'password' | 'ssl' | 'pool'>
  /** The same for PostgreSQL pools (`spec.engine: 'postgres'`). */
  readonly postgres?: Omit<PostgresOptions, 'url' | 'host' | 'port' | 'database' | 'user' | 'password' | 'ssl' | 'pool'>
  /**
   * Builds the connection for a vetted spec. Default: `mysql({…})` or `postgres({…})` by `spec.engine` (with the
   * `mysql` / `postgres` options above), pinned to the vetted address. Tests pass `() => sqlite({ file: ':memory:' })`;
   * a custom builder is not pinned, so prefer the `mysql` / `postgres` options for driver settings.
   */
  readonly connect?: (spec: ConnectionSpec) => ConnectionConfig
  /** DNS lookup of a hostname (all addresses). Default `dns.promises.lookup(host, { all: true })`, as the drivers resolve. */
  readonly resolve?: (hostname: string) => Promise<readonly ResolvedAddress[]>
  /** Pool lifecycle events (open, evict, idle close) at debug level; never the password. */
  readonly logger?: Logger
}

export interface ConnectionRegistry {
  /**
   * The database for `spec`, reusing its pool. Throws FCT_E123 at once when the host cannot be allowed without DNS;
   * otherwise the address is vetted before the first connection and a refusal rejects the first query with FCT_E123.
   * Call `get()` for each use: a pool closed by eviction or idleness refuses further queries (FCT_E070).
   */
  get(spec: ConnectionSpec): Database
  /** Closes the pool of `spec`, when open. */
  close(spec: ConnectionSpec): Promise<void>
  /** Closes every pool and stops the idle timer. Register it on app shutdown. */
  closeAll(): Promise<void>
  /** Open pools. */
  readonly size: number
}

/** Networks refused unless listed: unspecified, loopback, private, CGNAT, link-local (cloud metadata), multicast, reserved. */
const SPECIAL = new BlockList()
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) SPECIAL.addSubnet(network, prefix, 'ipv4')
for (const [network, prefix] of [
  ['::', 128], ['::1', 128], ['fe80::', 10], ['fec0::', 10], ['fc00::', 7], ['ff00::', 8],
] as const) SPECIAL.addSubnet(network, prefix, 'ipv6')
// NAT64 (64:ff9b::/96, 64:ff9b:1::/48), 6to4 (2002::/16) and Teredo (2001::/32) are judged by the IPv4 they embed.

function family(address: string): 'ipv4' | 'ipv6' {
  return isIP(address) === 6 ? 'ipv6' : 'ipv4'
}

/** The eight 16-bit groups of an IPv6 address (`::` expanded, a dotted IPv4 tail converted, a `%zone` dropped). */
function ipv6Groups(address: string): number[] | undefined {
  let text = address.toLowerCase().split('%')[0]!
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(text)
  if (dotted !== null) {
    const octets = dotted[1]!.split('.').map(Number)
    text = `${text.slice(0, -dotted[1]!.length)}${((octets[0]! << 8) | octets[1]!).toString(16)}:${((octets[2]! << 8) | octets[3]!).toString(16)}`
  }
  const [head, tail] = text.split('::')
  const left = head === '' || head === undefined ? [] : head.split(':')
  const right = tail === undefined || tail === '' ? [] : tail.split(':')
  const missing = 8 - left.length - right.length
  if (tail === undefined ? left.length !== 8 : missing < 0) return undefined
  const groups = [...left, ...Array.from({ length: tail === undefined ? 0 : missing }, () => '0'), ...right].map((group) => Number.parseInt(group, 16))
  return groups.length === 8 && groups.every((group) => Number.isInteger(group) && group >= 0 && group <= 0xffff) ? groups : undefined
}

const ipv4Of = (high: number, low: number): string => `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`

/** Loopback, private, link-local … itself, or through the IPv4 address it embeds (NAT64, 6to4, Teredo). */
function isSpecial(address: string): boolean {
  const inner = embeddedIpv4(address)
  return SPECIAL.check(address, family(address)) || (inner !== undefined && SPECIAL.check(inner, 'ipv4'))
}

/**
 * The IPv4 address a translation prefix carries inside an IPv6 address, or undefined: NAT64 (`64:ff9b::/96` and
 * the local-use `64:ff9b:1::/48`, last 32 bits), 6to4 (`2002::/16`, bits 16–47) and Teredo (`2001::/32`, the client
 * address XOR-obfuscated in the last 32 bits). Traffic to such an address reaches that IPv4 host.
 */
function embeddedIpv4(address: string): string | undefined {
  if (family(address) !== 'ipv6') return undefined
  const groups = ipv6Groups(address)
  if (groups === undefined) return undefined
  const g = groups as [number, number, number, number, number, number, number, number]
  const wellKnownNat64 = g[0] === 0x64 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0
  const localNat64 = g[0] === 0x64 && g[1] === 0xff9b && g[2] === 1
  if (wellKnownNat64 || localNat64) return ipv4Of(g[6], g[7])
  if (g[0] === 0x2002) return ipv4Of(g[1], g[2])
  if (g[0] === 0x2001 && g[1] === 0) return ipv4Of(g[6] ^ 0xffff, g[7] ^ 0xffff)
  return undefined
}

function normalizeHost(host: string): string {
  const lower = host.trim().toLowerCase().replace(/\.$/, '')
  return lower.startsWith('[') && lower.endsWith(']') ? lower.slice(1, -1) : lower
}

interface AllowList {
  readonly hosts: ReadonlySet<string>
  readonly networks: BlockList
  readonly hasNetworks: boolean
}

function parseAllowList(entries: readonly string[]): AllowList {
  const hosts = new Set<string>()
  const networks = new BlockList()
  let hasNetworks = false
  for (const raw of entries) {
    const entry = normalizeHost(raw)
    const slash = entry.indexOf('/')
    const address = slash === -1 ? entry : entry.slice(0, slash)
    const version = isIP(address)
    if (version === 0) {
      if (slash !== -1 || entry === '' || !/^[a-z0-9.-]+$/.test(entry)) {
        throw new FactoriaError('FCT_E070', `createConnectionRegistry: allowedHosts entry "${raw}" is not a hostname, an IP address or a CIDR.`)
      }
      hosts.add(entry)
      continue
    }
    const max = version === 4 ? 32 : 128
    const prefix = slash === -1 ? max : Number(entry.slice(slash + 1))
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > max) {
      throw new FactoriaError('FCT_E070', `createConnectionRegistry: allowedHosts entry "${raw}" has an invalid prefix length.`)
    }
    networks.addSubnet(address, prefix, version === 4 ? 'ipv4' : 'ipv6')
    hasNetworks = true
  }
  return { hosts, networks, hasNetworks }
}

function refused(host: string, reason: string): FactoriaError {
  return new FactoriaError('FCT_E123', `The database host "${host}" is refused by the connection registry: ${reason}.`, { meta: { host } })
}

function describe(spec: ConnectionSpec, port: number): string {
  return `${spec.user === undefined ? '' : `${spec.user}@`}${spec.host}:${port}/${spec.database ?? ''}`
}

/** `trx` with `onEnd` called once, when it commits or rolls back (also when that fails). */
function finishOnce(trx: DriverTransaction, onEnd: () => void): DriverTransaction {
  let ended = false
  const end = (): void => {
    if (!ended) {
      ended = true
      onEnd()
    }
  }
  return {
    dialect: trx.dialect,
    query: (sql, bindings, queryOptions) => trx.query(sql, bindings, queryOptions),
    stream: (sql, bindings, queryOptions) => trx.stream(sql, bindings, queryOptions),
    savepoint: () => trx.savepoint(),
    commit: async () => {
      try {
        await trx.commit()
      } finally {
        end()
      }
    },
    rollback: async () => {
      try {
        await trx.rollback()
      } finally {
        end()
      }
    },
  }
}

interface Entry {
  readonly key: string
  readonly label: string
  readonly manager: DatabaseManager
  lastUsed: number
  /** Queries, streams and transactions running now; a pool is closed only when this is 0. */
  active: number
  closed: boolean
  closing: Promise<void> | undefined
}

/** A registry of runtime connections, each opened from a host the allow-list approves. */
export function createConnectionRegistry(options: ConnectionRegistryOptions = {}): ConnectionRegistry {
  const allow = parseAllowList(options.allowedHosts ?? [])
  const maxConnections = options.maxConnections ?? 50
  const idleMs = options.idleMs ?? 300_000
  const poolSize = options.poolSize ?? 5
  if (!Number.isInteger(maxConnections) || maxConnections < 1) throw new FactoriaError('FCT_E070', 'createConnectionRegistry: maxConnections must be a positive integer.')
  if (!Number.isFinite(idleMs) || idleMs <= 0) throw new FactoriaError('FCT_E070', 'createConnectionRegistry: idleMs must be a positive number of ms.')
  const resolve = options.resolve ?? (async (hostname: string) => lookup(hostname, { all: true, verbatim: true }))
  const secret = randomBytes(32)
  const entries = new Map<string, Entry>()
  let timer: NodeJS.Timeout | undefined

  const keyOf = (spec: ConnectionSpec): string =>
    createHmac('sha256', secret)
      .update(JSON.stringify([spec.engine ?? 'mysql', normalizeHost(spec.host), spec.port ?? null, spec.database ?? null, spec.user ?? null, spec.password ?? null, spec.ssl ?? null]))
      .digest('hex')

  /**
   * Listed in allowedHosts. A translated address (NAT64, 6to4, Teredo) is judged by the IPv4 host it reaches: it is
   * allowed when that IPv4 is listed, and refused when it is special and not listed, whatever its IPv6 form.
   */
  const addressAllowed = (address: string): boolean => {
    const inner = embeddedIpv4(address)
    if (inner !== undefined) return allow.networks.check(inner, 'ipv4') || (!isSpecial(inner) && allow.networks.check(address, 'ipv6'))
    return allow.networks.check(address, family(address))
  }

  /** The FCT_E123 reason when `spec.host` cannot be allowed whatever DNS answers, else undefined. */
  const refuseWithoutDns = (host: string): string | undefined => {
    // An IP literal is allowed only through allowedHosts networks (a listed IP is a /32 or /128 network).
    if (isIP(host) !== 0) {
      if (addressAllowed(host)) return undefined
      return isSpecial(host) ? 'the address is loopback, link-local, private or reserved, and its network is not in allowedHosts' : 'the address is not in allowedHosts'
    }
    if (allow.hosts.has(host) || allow.hasNetworks) return undefined
    return 'the host is not in allowedHosts'
  }

  /** Resolves `host` and returns the address to connect to, or throws FCT_E123. */
  const vet = async (host: string): Promise<string> => {
    const early = refuseWithoutDns(host)
    if (early !== undefined) throw refused(host, early)
    if (isIP(host) !== 0) return host
    let addresses: readonly ResolvedAddress[]
    try {
      addresses = await resolve(host)
    } catch (error) {
      throw new FactoriaError('FCT_E070', `The database host "${host}" could not be resolved: ${error instanceof Error ? error.message : String(error)}`, { cause: error, meta: { host } })
    }
    if (addresses.length === 0) throw new FactoriaError('FCT_E070', `The database host "${host}" did not resolve to any address.`, { meta: { host } })
    const listed = allow.hosts.has(host)
    for (const { address } of addresses) {
      if (addressAllowed(address)) continue
      if (!listed) throw refused(host, `it resolves to ${address}, which is not in an allowed network`)
      // ANY special address refuses the host: a client could otherwise point a public name at an internal address.
      if (isSpecial(address)) throw refused(host, `it resolves to ${address}, a loopback, link-local, private or reserved address (or one embedded in NAT64, 6to4 or Teredo) whose network is not in allowedHosts`)
    }
    return addresses[0]!.address
  }

  const closeEntry = (entry: Entry, reason: string): Promise<void> => {
    entry.closed = true
    if (entries.get(entry.key) === entry) entries.delete(entry.key)
    if (entries.size === 0 && timer !== undefined) {
      clearInterval(timer)
      timer = undefined
    }
    if (entry.active > 0 && reason !== 'shutdown') return Promise.resolve() // closed when the running work ends
    entry.closing ??= (async () => {
      options.logger?.debug({ connection: entry.label, reason }, 'Closing a runtime database pool')
      try {
        await entry.manager.close()
      } catch (error) {
        options.logger?.warn({ connection: entry.label, err: error instanceof Error ? error.message : String(error) }, 'Closing a runtime database pool failed')
      }
    })()
    return entry.closing
  }

  const sweep = (): void => {
    const now = Date.now()
    // Deleting the current entry while iterating a Map is safe.
    for (const entry of entries.values()) if (entry.active === 0 && now - entry.lastUsed >= idleMs) void closeEntry(entry, 'idle')
  }

  /** Counts running work on `entry`, and closes an evicted entry once it is done. */
  const track = (entry: Entry): { begin(): void; end(): void } => ({
    begin() {
      entry.active++
      entry.lastUsed = Date.now()
    },
    end() {
      entry.active--
      entry.lastUsed = Date.now()
      if (entry.active === 0 && entry.closed) void closeEntry(entry, 'evicted')
    },
  })

  const wrapConnection = (inner: DriverConnection, entry: Entry): DriverConnection => {
    const work = track(entry)
    return {
      dialect: inner.dialect,
      async query(sql, bindings, queryOptions) {
        work.begin()
        try {
          return await inner.query(sql, bindings, queryOptions)
        } finally {
          work.end()
        }
      },
      stream<R extends Row = Row>(sql: string, bindings?: Parameters<DriverConnection['stream']>[1], queryOptions?: Parameters<DriverConnection['stream']>[2]): AsyncIterable<R> {
        return {
          async *[Symbol.asyncIterator]() {
            work.begin()
            try {
              yield* inner.stream<R>(sql, bindings, queryOptions)
            } finally {
              work.end()
            }
          },
        }
      },
      async begin() {
        work.begin()
        try {
          return finishOnce(await inner.begin(), () => work.end())
        } catch (error) {
          work.end()
          throw error
        }
      },
      close: (closeOptions) => inner.close(closeOptions),
    }
  }

  const build = (spec: ConnectionSpec, port: number): ConnectionConfig => {
    if (options.connect !== undefined) return options.connect(spec)
    const common = {
      host: spec.host,
      port,
      ...(spec.database === undefined ? {} : { database: spec.database }),
      ...(spec.user === undefined ? {} : { user: spec.user }),
      ...(spec.password === undefined ? {} : { password: spec.password }),
      pool: { max: poolSize },
    }
    // Driver settings first, the vetted target last: nothing in the settings can change where the pool connects.
    return spec.engine === 'postgres'
      ? postgres({ ...settings(options.postgres), ...common, ...(spec.ssl === undefined ? {} : { ssl: spec.ssl as PostgresOptions['ssl'] }) })
      : mysql({ ...settings(options.mysql), ...common, ...(spec.ssl === undefined ? {} : { ssl: spec.ssl }) })
  }

  /** Points the built-in drivers at the vetted address; the hostname stays the TLS server name. */
  const pin = (spec: ConnectionSpec, port: number, options_: unknown, address: string): unknown => {
    if (options.connect !== undefined || address === spec.host) return options_
    if (spec.engine === 'postgres') {
      const pg = options_ as PostgresOptions
      const ssl = pg.ssl === undefined || pg.ssl === false ? pg.ssl : { ...(pg.ssl === true ? {} : pg.ssl), servername: spec.host }
      return { ...pg, host: address, ...(ssl === undefined ? {} : { ssl }) }
    }
    const my = options_ as MysqlOptions
    // mysql2 calls this for every new connection (and the KILL QUERY canceller); it keeps `host` for TLS.
    const stream = (): ReturnType<typeof connectSocket> => connectSocket({ host: address, port }).setNoDelay(true)
    return { ...my, driverOptions: { ...my.driverOptions, stream } }
  }

  const open = (spec: ConnectionSpec, key: string): Entry => {
    const host = normalizeHost(spec.host)
    const port = spec.port ?? (spec.engine === 'postgres' ? 5432 : 3306)
    const config = build(spec, port)
    const label = describe({ ...spec, host }, port)
    let entry!: Entry
    const loadDriver = config.driver
    const guarded: ConnectionConfig = {
      ...config,
      driver: async (): Promise<DatabaseDriver> => {
        if (entry.closed) throw new FactoriaError('FCT_E070', `The runtime connection ${label} was closed by the registry (evicted or idle); call registry.get() again.`)
        let address: string
        try {
          address = await vet(host)
        } catch (error) {
          // A refused or unresolvable host keeps no pool slot.
          if (entries.get(key) === entry) entries.delete(key)
          throw error
        }
        const inner = await loadDriver()
        return {
          name: inner.name,
          dialect: inner.dialect,
          connect: async (driverOptions) => {
            options.logger?.debug({ connection: label }, 'Opening a runtime database pool')
            return wrapConnection(await inner.connect(pin({ ...spec, host }, port, driverOptions, address)), entry)
          },
        }
      },
    }
    const manager = createDatabaseManager({ default: label, connections: { [label]: guarded } }, options.logger === undefined ? {} : { logger: options.logger })
    entry = { key, label, manager, lastUsed: Date.now(), active: 0, closed: false, closing: undefined }
    return entry
  }

  return {
    get(spec) {
      if (typeof spec?.host !== 'string' || spec.host.trim() === '') throw new FactoriaError('FCT_E070', 'registry.get(): the connection spec needs a host.')
      if (spec.engine !== undefined && spec.engine !== 'mysql' && spec.engine !== 'postgres') throw new FactoriaError('FCT_E070', `registry.get(): engine must be 'mysql' or 'postgres'.`)
      if (spec.port !== undefined && (!Number.isInteger(spec.port) || spec.port < 1 || spec.port > 65_535)) throw new FactoriaError('FCT_E070', 'registry.get(): port must be from 1 to 65535.')
      const host = normalizeHost(spec.host)
      const early = refuseWithoutDns(host)
      if (early !== undefined) throw refused(host, early)
      const key = keyOf(spec)
      let entry = entries.get(key)
      if (entry === undefined) {
        entry = open(spec, key)
        entries.set(key, entry)
        // Least recently used first: Map keeps insertion order, and a hit re-inserts below.
        while (entries.size > maxConnections) {
          const oldest = entries.values().next().value!
          options.logger?.debug({ connection: oldest.label }, 'Evicting the least recently used runtime database pool')
          void closeEntry(oldest, 'evicted')
        }
        if (timer === undefined) {
          timer = setInterval(sweep, Math.min(60_000, Math.max(10, Math.floor(idleMs / 2))))
          timer.unref()
        }
      } else {
        entries.delete(key)
        entries.set(key, entry)
      }
      entry.lastUsed = Date.now()
      return entry.manager
    },
    async close(spec) {
      const entry = entries.get(keyOf(spec))
      if (entry !== undefined) await closeEntry(entry, 'closed')
    },
    async closeAll() {
      if (timer !== undefined) clearInterval(timer)
      timer = undefined
      await Promise.all([...entries.values()].map((entry) => closeEntry(entry, 'shutdown')))
    },
    get size() {
      return entries.size
    },
  }
}
