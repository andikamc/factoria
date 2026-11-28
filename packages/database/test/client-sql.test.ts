import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'
import fc from 'fast-check'
import { isFactoriaError } from '@factoria-js/core'
import type { Dialect } from '../src/index.ts'
import { countSql, hasTrailingLimit, mysqlDialect, postgresDialect, singleStatement, sqliteDialect, substituteSqlTokens } from '../src/index.ts'
import { createDialect } from '../src/index.ts'

/** Oracle-shaped dialect: derived tables take no `as` (ADR 0014). Built locally, the package has no Oracle dependency. */
const oracleLike: Dialect = Object.freeze({
  ...createDialect({
    name: 'oracle',
    quote: '"',
    placeholder: (index) => `:${index + 1}`,
    supportsReturning: false,
    transactionalDdl: false,
    columnType: () => 'clob',
    toDriver: (value) => value,
  }),
  subqueryAlias: (quotedAlias: string) => quotedAlias,
})

function rejectsE141(sql: string, dialect: Dialect = mysqlDialect) {
  assert.throws(() => singleStatement(sql, dialect), (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E141' && error.expose === true)
}

describe('singleStatement', () => {
  it('returns one statement unchanged', () => {
    assert.equal(singleStatement('select * from users where id = 1', mysqlDialect), 'select * from users where id = 1')
  })

  it('trims whitespace and removes trailing semicolons with whitespace between them', () => {
    assert.equal(singleStatement('  select 1;;  ;  ', mysqlDialect), 'select 1')
    assert.equal(singleStatement('select 1 ; ; \n', postgresDialect), 'select 1')
  })

  it('keeps comments and strings of the original text', () => {
    assert.equal(singleStatement("select 'a' -- note\n;", mysqlDialect), "select 'a' -- note")
  })

  it('ignores semicolons inside strings, identifiers and every comment form on MySQL', () => {
    assert.equal(singleStatement("select 'a;b', \"c;d\", `e;f` from t", mysqlDialect), "select 'a;b', \"c;d\", `e;f` from t")
    assert.equal(singleStatement('select 1 -- a; b\n', mysqlDialect), 'select 1 -- a; b')
    assert.equal(singleStatement('select 1 # a; b\n', mysqlDialect), 'select 1 # a; b')
    assert.equal(singleStatement('select /* a; b */ 1', mysqlDialect), 'select /* a; b */ 1')
  })

  it('ignores semicolons inside strings, identifiers and comments on standard engines', () => {
    assert.equal(singleStatement("select 'a;b', \"c;d\" from t", postgresDialect), "select 'a;b', \"c;d\" from t")
    assert.equal(singleStatement('select 1 -- a; b', sqliteDialect), 'select 1 -- a; b')
    assert.equal(singleStatement('select /* a; b */ 1', sqliteDialect), 'select /* a; b */ 1')
  })

  it('refuses two statements', () => {
    rejectsE141('select 1; select 2', mysqlDialect)
    rejectsE141('select 1; select 2', postgresDialect)
  })

  it('refuses empty and comment-only queries', () => {
    rejectsE141('')
    rejectsE141('   ;  ')
    rejectsE141('-- only a comment')
    rejectsE141('/* only a comment */ ;', postgresDialect)
    rejectsE141('# only a comment', mysqlDialect)
  })

  it('refuses unterminated strings, identifiers and block comments', () => {
    rejectsE141("select 'abc", mysqlDialect)
    rejectsE141('select "abc', postgresDialect)
    rejectsE141('select `abc', mysqlDialect)
    rejectsE141('select 1 /* open', mysqlDialect)
    rejectsE141('select 1 /* open', postgresDialect)
  })

  it('treats a backslash as an escape only on MySQL', () => {
    assert.equal(singleStatement("select 'it\\'s; ok'", mysqlDialect), "select 'it\\'s; ok'")
    rejectsE141("select 'it\\'s; ok'", postgresDialect)
  })

  it('treats the doubled quote as the escape on every dialect', () => {
    assert.equal(singleStatement("select 'it''s'", postgresDialect), "select 'it''s'")
    assert.equal(singleStatement('select `a``b;c`', mysqlDialect), 'select `a``b;c`')
  })

  it('SECURITY: on postgres and sqlite, # is not a comment, so a second statement is refused', () => {
    rejectsE141('select 1 # 2; drop table x', postgresDialect)
    rejectsE141('select 1 # 2; drop table x', sqliteDialect)
  })

  it('on postgres and sqlite, a backslash does not escape the quote, so the string ends early and the rest is refused', () => {
    // Standard SQL: '\' is the whole string, so `; drop table x; --'` is code and the two statements are refused.
    rejectsE141("select '\\'; drop table x; --'", postgresDialect)
    rejectsE141("select '\\'; drop table x; --'", sqliteDialect)
  })

  it('SECURITY: on postgres, an E string takes backslash escapes, so a quoted semicolon cannot end the statement', () => {
    rejectsE141("select E'\\'';drop table x;--'", postgresDialect)
    rejectsE141("select e'\\'';drop table x;--'", postgresDialect)
    assert.equal(singleStatement("select E'it\\'s; ok'", postgresDialect), "select E'it\\'s; ok'")
    // Only a whole-token E opens an escape string: in `name'…'` the quote starts a standard string.
    rejectsE141("select xe'\\'; select 2", postgresDialect)
    // SQLite has no E strings.
    rejectsE141("select E'it\\'s; ok'", sqliteDialect)
  })

  it('on postgres and sqlite, backticks are ordinary characters and a semicolon inside them is code', () => {
    rejectsE141('select `a`; select 2', sqliteDialect)
    rejectsE141('select `a;b`', sqliteDialect)
    assert.equal(singleStatement('select `a b`', sqliteDialect), 'select `a b`')
  })

  it('on postgres and sqlite, -- is a comment even without a following space', () => {
    assert.equal(singleStatement('select 1 --; drop', postgresDialect), 'select 1 --; drop')
  })

  it('on MySQL, -- without a following space is not a comment, so the semicolon counts', () => {
    rejectsE141('select 1 --; drop table x', mysqlDialect)
  })

  it('refuses PostgreSQL dollar-quoted strings', () => {
    rejectsE141('select $$a$$', postgresDialect)
    rejectsE141('select $tag$a;b$tag$', postgresDialect)
    rejectsE141('select $_t9$x$_t9$', sqliteDialect)
    assert.throws(() => singleStatement('select $$a$$', postgresDialect), { message: 'Dollar-quoted strings are not supported in client SQL.' })
  })

  it('allows $1 parameters and dollar signs that do not open a dollar quote', () => {
    assert.equal(singleStatement('select * from t where id = $1 and x = $2', postgresDialect), 'select * from t where id = $1 and x = $2')
    assert.equal(singleStatement('select $1a$', postgresDialect), 'select $1a$')
    assert.equal(singleStatement('select $', postgresDialect), 'select $')
    assert.equal(singleStatement('select 1 where x = $ab', postgresDialect), 'select 1 where x = $ab')
    assert.equal(singleStatement('select foo$bar$ from t', postgresDialect), 'select foo$bar$ from t')
  })

  it('does not apply the dollar-quote rule on MySQL', () => {
    assert.equal(singleStatement('select $$a$$', mysqlDialect), 'select $$a$$')
  })
})

describe('countSql', () => {
  it('wraps the statement in a derived table with the dialect alias', () => {
    assert.equal(countSql('select id from t', postgresDialect), 'select count(*) as aggregate from (\nselect id from t\n) as "factoria_count"')
    assert.equal(countSql('select id from t', mysqlDialect), 'select count(*) as aggregate from (\nselect id from t\n) as `factoria_count`')
  })

  it('uses the alias hook for an engine that takes no `as` (Oracle)', () => {
    assert.equal(countSql('select id from t', oracleLike), 'select count(*) as aggregate from (\nselect id from t\n) "factoria_count"')
  })

  it('puts a trailing line comment on its own line, so it cannot swallow the parenthesis', () => {
    const wrapped = countSql('select 1 -- note', postgresDialect)
    assert.equal(wrapped, 'select count(*) as aggregate from (\nselect 1 -- note\n) as "factoria_count"')
    assert.ok(wrapped.includes('-- note\n)'))
  })
})

describe('hasTrailingLimit', () => {
  it('is true for LIMIT n, LIMIT n OFFSET m and MySQL LIMIT m, n', () => {
    assert.equal(hasTrailingLimit('select * from t limit 10', postgresDialect), true)
    assert.equal(hasTrailingLimit('select * from t LIMIT 10 OFFSET 20', postgresDialect), true)
    assert.equal(hasTrailingLimit('select * from t limit 20, 10', mysqlDialect), true)
    assert.equal(hasTrailingLimit('select * from t limit 10  \n', sqliteDialect), true)
  })

  it('is false when there is no trailing LIMIT', () => {
    assert.equal(hasTrailingLimit('select * from t', postgresDialect), false)
    assert.equal(hasTrailingLimit('select * from t limit 10 where x = 1', postgresDialect), false)
    assert.equal(hasTrailingLimit('select * from t limit x', postgresDialect), false)
  })

  it('ignores a limit inside a string literal', () => {
    assert.equal(hasTrailingLimit("select 'limit 10'", postgresDialect), false)
    assert.equal(hasTrailingLimit("select * from t where note = 'x' limit 'y'", postgresDialect), false)
  })

  it('ignores a limit inside a trailing comment', () => {
    assert.equal(hasTrailingLimit('select * from t -- limit 10', postgresDialect), false)
    assert.equal(hasTrailingLimit('select * from t /* limit 10 */', postgresDialect), false)
    assert.equal(hasTrailingLimit('select * from t # limit 10', mysqlDialect), false)
  })

  it('treats # as code, not a comment, on postgres', () => {
    assert.equal(hasTrailingLimit('select * from t # limit 10', postgresDialect), true)
  })

  it('stays true for a limit followed by a comment that is itself closed', () => {
    assert.equal(hasTrailingLimit('select * from t limit 5 /* page */', postgresDialect), true)
  })

  it('property: a statement made of a plain name is never a trailing LIMIT', () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[a-z][a-z0-9_]{0,20}$/), (name) => {
        assert.equal(hasTrailingLimit(`select ${name} from t`, postgresDialect), false)
      }),
    )
  })
})

describe('substituteSqlTokens', () => {
  it('replaces declared tokens in code and leaves unknown bracket tokens alone', () => {
    const sql = 'select [Order Details] from orders_[CLIENT_ID] where tenant = [CLIENT_ID] and other = [OTHER_TOKEN]'
    assert.equal(
      substituteSqlTokens(sql, { CLIENT_ID: 'acme_42' }),
      'select [Order Details] from orders_acme_42 where tenant = acme_42 and other = [OTHER_TOKEN]',
    )
  })

  it('never touches string literals, quoted identifiers or comments', () => {
    const sql = [
      "select '[CLIENT_ID]', 'it''s [CLIENT_ID]', \"[CLIENT_ID]\" from orders_[CLIENT_ID]",
      '-- [CLIENT_ID]',
      '/* block [CLIENT_ID] */',
      'where id = [CLIENT_ID]',
    ].join('\n')
    const expected = [
      "select '[CLIENT_ID]', 'it''s [CLIENT_ID]', \"[CLIENT_ID]\" from orders_42",
      '-- [CLIENT_ID]',
      '/* block [CLIENT_ID] */',
      'where id = 42',
    ].join('\n')
    assert.equal(substituteSqlTokens(sql, { CLIENT_ID: '42' }), expected)
  })

  it('respects dialect rules for MySQL (# comments, backticks, backslash escapes) and Postgres (E strings)', () => {
    const mySql = "select '[CLIENT_ID]', 'it\\'s [CLIENT_ID]', `[CLIENT_ID]` from t_[CLIENT_ID] # [CLIENT_ID]"
    assert.equal(
      substituteSqlTokens(mySql, { CLIENT_ID: 'c1' }, { dialect: mysqlDialect }),
      "select '[CLIENT_ID]', 'it\\'s [CLIENT_ID]', `[CLIENT_ID]` from t_c1 # [CLIENT_ID]",
    )
    const pgSql = "select E'it\\'s [CLIENT_ID]', [CLIENT_ID] from t"
    assert.equal(
      substituteSqlTokens(pgSql, { CLIENT_ID: 'c2' }, { dialect: postgresDialect }),
      "select E'it\\'s [CLIENT_ID]', c2 from t",
    )
  })

  it('refuses token values outside /^[A-Za-z0-9_]+$/ with FCT_E141', () => {
    for (const bad of ['', '1; drop table x', 'a-b', 'a b', "1'"]) {
      assert.throws(
        () => substituteSqlTokens('select * from t_[CLIENT_ID]', { CLIENT_ID: bad }),
        (error: unknown) => isFactoriaError(error) && error.code === 'FCT_E141',
      )
    }
  })
})
