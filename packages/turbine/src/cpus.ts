import { readFileSync } from '@factoria-js/support/fs'
import { availableCpus } from '@factoria-js/core'

const CPU_MAX_PATH = '/sys/fs/cgroup/cpu.max'

/** The CPUs a cgroup v2 `cpu.max` line allows (`"<quota> <period>"`), or undefined when unlimited or unparsable. */
export function parseCpuLimit(text: string | undefined): number | undefined {
  if (text === undefined) return undefined
  const [quota, period] = text.trim().split(/\s+/)
  if (quota === undefined || period === undefined || quota === 'max') return undefined
  const quotaUs = Number(quota)
  const periodUs = Number(period)
  if (!Number.isFinite(quotaUs) || !Number.isFinite(periodUs) || quotaUs <= 0 || periodUs <= 0) return undefined
  return Math.ceil(quotaUs / periodUs)
}

function readCpuMax(): string | undefined {
  try {
    return readFileSync(CPU_MAX_PATH, 'utf8')
  } catch {
    return undefined
  }
}

/** Workers for `workers: 'auto'`: the available CPUs, capped by a cgroup CPU quota, and at least 1. */
export function defaultWorkers(read: () => string | undefined = readCpuMax): number {
  const cpus = availableCpus()
  const limit = parseCpuLimit(read())
  return Math.max(1, limit === undefined ? cpus : Math.min(cpus, limit))
}
