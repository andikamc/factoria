import { availableParallelism, totalmem } from 'node:os'
import { getHeapStatistics } from 'node:v8'
import type { MemoryProbe } from './contracts.ts'

const defaultProbe: MemoryProbe = {
  constrained: () => process.constrainedMemory(),
  total: () => totalmem(),
  heap: () => getHeapStatistics().heap_size_limit,
  cpus: () => availableParallelism(),
}

/**
 * The container's memory limit, or total memory when there is none. Read on every call, so an in-place
 * pod resize is picked up. `constrainedMemory()` is 0 or above physical memory when there is no cgroup limit.
 */
export function containerMemoryBytes(probe: MemoryProbe = defaultProbe): number {
  const total = probe.total()
  const constrained = probe.constrained()
  return constrained !== undefined && Number.isFinite(constrained) && constrained > 0 && constrained <= total ? constrained : total
}

/** The smaller of the container memory limit and the V8 heap limit. */
export function memoryLimitBytes(probe: MemoryProbe = defaultProbe): number {
  return Math.min(containerMemoryBytes(probe), probe.heap())
}

/** CPUs this process may use, read on every call. */
export function availableCpus(probe: MemoryProbe = defaultProbe): number {
  return probe.cpus()
}

/** `base` scaled by `factor`, rounded and clamped to [min, max]. Always an integer. */
export function scaleFromBaseline(base: number, factor: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(base * factor)))
}
