import { after, describe, it } from 'node:test'
import { runDatabaseConformance } from '@factoria-js/database/conformance'
import { mssql } from '../src/index.ts'
import { dockerAvailable, startContainer } from './engine.ts'
import type { RunningContainer } from './engine.ts'

// The SQL Server engine in a throwaway container. On x64 hosts: SQL Server 2022. On arm64 hosts the amd64-only
// SQL Server image cannot start under QEMU ("Invalid mapping of address … in reserved address space"), so the
// native arm64 Azure SQL Edge image (the SQL Server engine) is used; `FCT_MSSQL_IMAGE` overrides either.
// The client is `mssql` over tedious: pure JavaScript TDS, no native addon.
const PASSWORD = 'Fct-Conformance-2026!'
const DATABASE = 'fct_conformance'

if (!(await dockerAvailable())) {
  describe('@factoria-js/mssql conformance', () => {
    if (process.env.FCT_REQUIRE_DOCKER === '1') {
      it('needs docker (FCT_REQUIRE_DOCKER=1)', () => {
        throw new Error('FCT_REQUIRE_DOCKER=1 but the docker daemon is not reachable')
      })
    } else {
      it.skip('skipped: the docker daemon is not reachable')
    }
  })
} else {
  let engine: RunningContainer | undefined

  describe('mssql container', () => {
    after(async () => {
      await engine?.stop()
      engine = undefined
    }, { timeout: 60_000 })

    runDatabaseConformance({
      name: 'mssql',
      timeout: 300_000,
      connection: async () => {
        const image = process.env.FCT_MSSQL_IMAGE ?? (process.arch === 'arm64' ? 'mcr.microsoft.com/azure-sql-edge:latest' : 'mcr.microsoft.com/mssql/server:2022-latest')
        engine = await startContainer({
          engine: 'mssql',
          image,
          port: 1433,
          ...(image.includes('azure-sql-edge') ? {} : { platform: 'linux/amd64' }),
          env: { ACCEPT_EULA: 'Y', MSSQL_SA_PASSWORD: PASSWORD, MSSQL_PID: 'Developer' },
          readyTimeout: 240_000,
          ready: async (host, port) => {
            const { default: sql } = await import('mssql')
            const pool = await new sql.ConnectionPool({ server: host, port, user: 'sa', password: PASSWORD, database: 'master', options: { encrypt: false, trustServerCertificate: true } }).connect()
            try {
              // A fresh database with snapshot reads, so readers never block on another connection's open transaction.
              await pool.request().batch(`if db_id('${DATABASE}') is null create database [${DATABASE}]`)
              await pool.request().batch(`alter database [${DATABASE}] set read_committed_snapshot on with rollback immediate`)
              return true
            } finally {
              await pool.close()
            }
          },
        })
        return mssql({ host: engine.host, port: engine.port, user: 'sa', password: PASSWORD, database: DATABASE })
      },
    })
  })
}
