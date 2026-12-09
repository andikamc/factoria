import { strict as assert } from 'node:assert'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from '@factoria-js/support/fs'
import { join } from 'node:path'
import { it } from 'node:test'
import { createDatabaseManager, createMigrator, defineDatabaseConfig, importLaravelMigration, laravelMigrationName, sqlite } from '../src/index.ts'

/** The migrations of the Laravel 12 application skeleton (laravel/laravel, branch 12.x), unmodified. */
const FIXTURES = join(import.meta.dirname, 'fixtures', 'laravel')

it('acceptance: one Laravel migration set imports and runs', async () => {
  // Inside the package, so the generated files resolve @factoria-js/database like an app's migrations do.
  const dir = mkdtempSync(join(import.meta.dirname, '.laravel-'))
  const db = createDatabaseManager(defineDatabaseConfig({ default: 'main', connections: { main: sqlite({ file: join(dir, 'app.db') }) } }))
  try {
    const files = readdirSync(FIXTURES).filter((file) => file.endsWith('.php')).toSorted()
    assert.equal(files.length, 3)
    for (const file of files) {
      const result = importLaravelMigration(readFileSync(join(FIXTURES, file), 'utf8'))
      assert.deepEqual(result.unsupported, [], `${file} converts completely`)
      writeFileSync(join(dir, laravelMigrationName(file)), result.source)
    }
    const migrator = createMigrator({ database: db, migrations: dir })
    const run = await migrator.migrate()
    assert.equal(run.ran.length, 3)
    for (const table of ['users', 'password_reset_tokens', 'sessions', 'cache', 'cache_locks', 'jobs', 'job_batches', 'failed_jobs']) {
      assert.ok(await db.schema.hasTable(table), `${table} exists`)
    }
    await db.from('users').insert({ name: 'Ann', email: 'ann@example.test', password: 'x' })
    await assert.rejects(() => db.from('users').insert({ name: 'Dup', email: 'ann@example.test', password: 'x' }), 'email stays unique')
    const indexes = await db.rawQuery("select name from sqlite_master where type = 'index' and tbl_name = 'sessions'")
    assert.ok(indexes.rows.length >= 2, 'the ->index() columns got indexes')
    await migrator.rollback()
    assert.equal(await db.schema.hasTable('users'), false, 'down() drops the tables again')
  } finally {
    await db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('keeps what it cannot convert as a TODO line and reports it', () => {
  const php = `<?php
return new class extends Migration {
  public function up(): void {
    Schema::table('users', function (Blueprint $table) {
      $table->string('nickname', 40)->nullable()->after('name');
      $table->geometry('location');
      $table->dropColumn(['legacy', 'old']);
      $table->foreignId('team_id')->constrained()->cascadeOnDelete();
    });
  }
  public function down(): void { Schema::table('users', function (Blueprint $table) { $table->dropColumn('nickname'); }); }
};`
  const result = importLaravelMigration(php)
  assert.deepEqual(result.unsupported, ["users: $table->geometry('location')"])
  assert.match(result.source, /t\.string\("nickname", 40\)\.nullable\(\)/)
  assert.match(result.source, /\/\/ TODO\(laravel\): \$table->geometry\('location'\)/)
  assert.match(result.source, /schema\.dropColumn\("users", "legacy"\)/)
  assert.match(result.source, /t\.bigInteger\("team_id"\)\.references\("teams", "id", "cascade"\)/)
})
