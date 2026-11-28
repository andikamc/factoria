/**
 * Type-level acceptance. These lines are checked by `tsc` (pnpm typecheck);
 * each `@ts-expect-error` must be an error, or the typecheck fails. The runtime part only proves
 * the file is loaded by the suite.
 */
import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { schema } from '@factoria-js/validator'
import { User, Post } from './fixtures/models.ts'

async function typeChecks(): Promise<void> {
  // A wrong column name in a query is a tsc error.
  // @ts-expect-error 'nmae' is not a User attribute
  User.query().where('nmae', 'ann')
  // @ts-expect-error the value type follows the column
  User.query().where('active', 'yes')
  // @ts-expect-error relations are not columns
  User.query().where('posts', [])
  // @ts-expect-error only relations can be eager-loaded
  User.query().with('email')
  User.query().with('posts', 'posts.comments', 'roles')
  // @ts-expect-error ordering needs an attribute
  User.query().orderBy('missing')

  const users = await User.query().apply(User.active).with('posts').get()
  const name: string = users[0]!.name
  const titles: string[] = users[0]!.posts.map((post) => post.title)
  const created: Temporal.Instant = users[0]!.createdAt
  const author: string | undefined = (await Post.query().with('author').first())?.author?.name
  void [name, titles, created, author]

  // Mass assignment: raw input is refused at compile time.
  const raw: any = {}
  const body: unknown = {}
  // @ts-expect-error `any` input is refused
  await User.create(raw)
  // @ts-expect-error `unknown` input is refused
  await User.create(body)
  // @ts-expect-error a required attribute is missing
  await User.create({ name: 'ann' })
  // Allowed: written in code, validator output, or fill(input, allowList).
  await User.create({ name: 'ann', email: 'ann@example.test' })
  const parsed = schema.object({ name: schema.string(), email: schema.string() })['~standard'].validate(body)
  if (!('then' in parsed) && parsed.issues === undefined) await User.create(parsed.value)
  // oxlint mistakes Model.fill for Array#fill (here and below).
  // eslint-disable-next-line unicorn/no-array-fill-with-reference-type
  const filled = User.fill(body, ['name', 'email'])
  // @ts-expect-error fill() keeps only listed attributes
  void filled.isAdmin
  // @ts-expect-error fill() lists attributes only
  // eslint-disable-next-line unicorn/no-array-fill-with-reference-type
  User.fill(body, ['nope'])
}

test('ORM type checks are compiled by tsc', () => {
  assert.equal(typeof typeChecks, 'function')
})
