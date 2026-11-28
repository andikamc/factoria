/**
 * `@factoria-js/search/conformance`: the cases every `SearchDriver` must pass. A driver
 * author calls `runSearchConformance({ name, driver: () => myDriver })` from a `node:test` file.
 */
import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'
import type { SearchDriver, SearchIndexDefinition } from './contracts.ts'

export interface SearchConformanceOptions {
  readonly name: string
  readonly driver: () => SearchDriver | Promise<SearchDriver>
}

let counter = 0

export function runSearchConformance(options: SearchConformanceOptions): void {
  const index = (): SearchIndexDefinition => ({ name: `conformance_${process.pid}_${++counter}`, fields: { title: { weight: 3 }, body: { weight: 1 } }, filters: ['region'] })

  describe(`@factoria-js/search conformance: ${options.name}`, () => {
    it('finds documents by every word, ranks title matches first, and applies filters', async () => {
      const driver = await options.driver()
      const definition = index()
      await driver.ensureIndex(definition)
      await driver.ensureIndex(definition)
      await driver.upsert(definition, [
        { id: '1', fields: { title: 'October revenue report', body: 'numbers for the month' }, filters: { region: 'west-java' } },
        { id: '2', fields: { title: 'Weekly notes', body: 'the october revenue was fine' }, filters: { region: 'west-java' } },
        { id: '3', fields: { title: 'October revenue summary', body: 'east side' }, filters: { region: 'bali' } },
        { id: '4', fields: { title: 'Unrelated', body: 'nothing to see here' }, filters: { region: 'west-java' } },
      ])
      const all = await driver.search(definition, { text: 'october revenue', filters: {}, limit: 10, offset: 0 })
      assert.equal(all.total, 3)
      assert.deepEqual(new Set(all.ids), new Set(['1', '2', '3']))
      assert.notEqual(all.ids.at(-1), undefined)
      assert.equal(all.ids.indexOf('2') > all.ids.indexOf('1') && all.ids.indexOf('2') > all.ids.indexOf('3'), true, `a title match outranks a body match: ${all.ids.join(',')}`)
      const filtered = await driver.search(definition, { text: 'october revenue', filters: { region: 'west-java' }, limit: 10, offset: 0 })
      assert.deepEqual(new Set(filtered.ids), new Set(['1', '2']))
      const paged = await driver.search(definition, { text: 'october revenue', filters: {}, limit: 2, offset: 2 })
      assert.equal(paged.ids.length, 1)
      assert.equal(paged.total, 3)
    })

    it('replaces, removes and flushes documents', async () => {
      const driver = await options.driver()
      const definition = index()
      await driver.ensureIndex(definition)
      await driver.upsert(definition, [{ id: '1', fields: { title: 'alpha', body: '' }, filters: { region: 'a' } }])
      await driver.upsert(definition, [{ id: '1', fields: { title: 'beta', body: '' }, filters: { region: 'a' } }])
      assert.deepEqual((await driver.search(definition, { text: 'alpha', filters: {}, limit: 10, offset: 0 })).ids, [])
      assert.deepEqual((await driver.search(definition, { text: 'beta', filters: {}, limit: 10, offset: 0 })).ids, ['1'])
      await driver.remove(definition, ['1'])
      assert.deepEqual((await driver.search(definition, { text: 'beta', filters: {}, limit: 10, offset: 0 })).ids, [])
      await driver.upsert(definition, [{ id: '2', fields: { title: 'gamma', body: '' }, filters: { region: 'a' } }])
      await driver.flush(definition)
      assert.equal((await driver.search(definition, { text: 'gamma', filters: {}, limit: 10, offset: 0 })).total, 0)
    })

    it('treats query syntax in user input as plain words', async () => {
      const driver = await options.driver()
      const definition = index()
      await driver.ensureIndex(definition)
      await driver.upsert(definition, [{ id: '1', fields: { title: 'safe title', body: '' }, filters: { region: 'a' } }])
      for (const hostile of ['" OR 1=1 --', 'title:*', 'NEAR(a b)', "'; drop table x; --", '+safe -title', '']) {
        const result = await driver.search(definition, { text: hostile, filters: {}, limit: 10, offset: 0 })
        assert.ok(Array.isArray(result.ids), hostile)
      }
      assert.deepEqual((await driver.search(definition, { text: '"safe"', filters: {}, limit: 10, offset: 0 })).ids, ['1'])
    })
  })
}
