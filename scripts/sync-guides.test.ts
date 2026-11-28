import { strict as assert } from 'node:assert'
import { it } from 'node:test'
import { currentGuides, expectedGuides, shippedGuide } from './sync-guides.ts'
import { measure } from './doc-coverage.ts'

it('the guides shipped in @factoria-js/console are the docs/ pages (run: node scripts/sync-guides.ts)', () => {
  const expected = expectedGuides()
  const current = currentGuides()
  assert.deepEqual([...current.keys()].toSorted(), [...expected.keys()].toSorted())
  for (const [key, content] of expected) assert.equal(current.get(key), content, `${key} is out of date`)
  assert.ok(expected.has('how-to/ai-agents.md'))
  assert.ok(!expected.has('how-to/release.md'), 'maintainer-only pages stay out of the package')
})

it('links that leave the guides point to the docs site; links between guides stay relative', () => {
  const out = shippedGuide('how-to', '[db](../../packages/database/README.md#pools) [adr](../adr/0011-x.md) [next](../tutorial/first-app.md) [web](https://x.dev) [cs](../../.changeset/README.md)')
  assert.match(out, /\]\(https:\/\/docs\.factoria\.id\/packages\/database#pools\)/)
  assert.match(out, /\]\(https:\/\/docs\.factoria\.id\/adr\/0011-x\)/)
  assert.match(out, /\]\(\.\.\/tutorial\/first-app\.md\)/)
  assert.match(out, /\]\(https:\/\/x\.dev\)/)
  assert.match(out, /\]\(https:\/\/docs\.factoria\.id\)/)
})

it('doc coverage counts an interface with documented fields as documented', () => {
  const counts = measure()
  assert.ok(Object.keys(counts).length > 40, 'every workspace package is measured')
  assert.ok(!counts.storage?.includes('PutOptions'), 'PutOptions documents its fields')
})
