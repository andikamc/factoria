import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { availableCpus, containerMemoryBytes, memoryLimitBytes, scaleFromBaseline } from '../src/index.ts'
import type { MemoryProbe } from '../src/index.ts'

const GiB = 1024 ** 3

function probe(values: Partial<{ constrained: number | undefined; total: number; heap: number; cpus: number }>): MemoryProbe {
  return {
    constrained: () => values.constrained,
    total: () => values.total ?? 16 * GiB,
    heap: () => values.heap ?? 4 * GiB,
    cpus: () => values.cpus ?? 4,
  }
}

describe('containerMemoryBytes', () => {
  it('falls back to total memory when there is no cgroup limit', () => {
    assert.equal(containerMemoryBytes(probe({ constrained: undefined, total: 16 * GiB })), 16 * GiB)
  })

  it('treats a constrained value of 0 as no limit', () => {
    assert.equal(containerMemoryBytes(probe({ constrained: 0, total: 16 * GiB })), 16 * GiB)
  })

  it('treats a non-finite constrained value as no limit', () => {
    assert.equal(containerMemoryBytes(probe({ constrained: Number.NaN, total: 16 * GiB })), 16 * GiB)
    assert.equal(containerMemoryBytes(probe({ constrained: Number.POSITIVE_INFINITY, total: 16 * GiB })), 16 * GiB)
  })

  it('uses the cgroup limit when it is below total memory', () => {
    assert.equal(containerMemoryBytes(probe({ constrained: 512 * 1024 * 1024, total: 16 * GiB })), 512 * 1024 * 1024)
  })

  it('ignores a cgroup limit above total memory', () => {
    assert.equal(containerMemoryBytes(probe({ constrained: 32 * GiB, total: 16 * GiB })), 16 * GiB)
  })

  it('uses the default probe when none is passed', () => {
    const bytes = containerMemoryBytes()
    assert.ok(Number.isFinite(bytes) && bytes > 0)
  })
})

describe('memoryLimitBytes', () => {
  it('is the container limit when the heap is larger', () => {
    assert.equal(memoryLimitBytes(probe({ constrained: 512 * 1024 * 1024, heap: 4 * GiB })), 512 * 1024 * 1024)
  })

  it('is the heap limit when the heap is smaller than the container', () => {
    assert.equal(memoryLimitBytes(probe({ constrained: 8 * GiB, total: 16 * GiB, heap: 2 * GiB })), 2 * GiB)
  })

  it('uses the default probe when none is passed', () => {
    assert.ok(memoryLimitBytes() > 0)
  })
})

describe('availableCpus', () => {
  it('returns the probe CPU count, read on every call', () => {
    const values = { cpus: 2 }
    const live: MemoryProbe = { ...probe({}), cpus: () => values.cpus }
    assert.equal(availableCpus(live), 2)
    values.cpus = 8
    assert.equal(availableCpus(live), 8)
  })

  it('uses the default probe when none is passed', () => {
    assert.ok(availableCpus() >= 1)
  })
})

describe('scaleFromBaseline', () => {
  it('rounds the scaled value to an integer', () => {
    assert.equal(scaleFromBaseline(8, 1.4, 1, 64), 11)
    assert.equal(scaleFromBaseline(8, 1.6, 1, 64), 13)
  })

  it('clamps to the minimum', () => {
    assert.equal(scaleFromBaseline(8, 0.01, 1, 64), 1)
  })

  it('clamps to the maximum', () => {
    assert.equal(scaleFromBaseline(8, 100, 1, 64), 64)
  })

  it('returns the base when the factor is 1', () => {
    assert.equal(scaleFromBaseline(4, 1, 1, 32), 4)
  })
})
