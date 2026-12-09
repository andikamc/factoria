import { FactoriaError } from '@factoria-js/core'
import type { CircuitBreakerOptions, CircuitState } from './contracts.ts'

/** One circuit. A closed one remembers its recent failures; an open one remembers when it opened. */
interface Circuit {
  state: CircuitState
  failures: number[]
  openedAt: number
  trialsInFlight: number
}

/** Default failure test: a 5xx response, or any error except a refusal (`FCT_E106`) that never left the process. */
function defaultIsFailure(outcome: unknown): boolean {
  if (outcome instanceof Response) return outcome.status >= 500
  return !(outcome instanceof FactoriaError && outcome.code === 'FCT_E106')
}

function refusal(key: string, retryAfterMs: number): FactoriaError {
  return new FactoriaError('FCT_E148', `Outbound request refused: the circuit for ${key} is open after repeated failures.`, {
    meta: { key, retryAfterMs: Math.max(0, Math.ceil(retryAfterMs)) },
  })
}

/** The circuits of one client. In memory only: every client instance keeps its own. */
export interface Circuits {
  /** Runs `run` through the circuit of `url`: fails fast with FCT_E148 while open, otherwise records the outcome. */
  guard(url: URL, run: () => Promise<Response>, signal: AbortSignal | undefined): Promise<Response>
  state(key: string): CircuitState
  states(): Record<string, CircuitState>
}

export function createCircuits(config: CircuitBreakerOptions): Circuits {
  const failureThreshold = Math.max(1, config.failureThreshold ?? 5)
  const windowMs = config.windowMs ?? 60_000
  const coolDownMs = config.coolDownMs ?? 30_000
  const halfOpenMaxCalls = Math.max(1, config.halfOpenMaxCalls ?? 1)
  const isFailure = config.isFailure ?? defaultIsFailure
  const circuits = new Map<string, Circuit>()

  const keyOf = (url: URL): string => (config.key === undefined ? url.origin : config.key(url.href))

  /** An open circuit whose cool-down has passed is half-open from now on. */
  const refresh = (circuit: Circuit, now: number): CircuitState => {
    if (circuit.state === 'open' && now - circuit.openedAt >= coolDownMs) {
      circuit.state = 'half-open'
      circuit.trialsInFlight = 0
    }
    return circuit.state
  }

  const open = (circuit: Circuit, now: number): void => {
    circuit.state = 'open'
    circuit.openedAt = now
    circuit.failures = []
    circuit.trialsInFlight = 0
  }

  /** Before a call: true when it is a half-open trial, false when it is a normal call; throws FCT_E148 to fail fast. */
  const admit = (key: string): boolean => {
    const now = Date.now()
    let circuit = circuits.get(key)
    if (circuit === undefined) {
      circuit = { state: 'closed', failures: [], openedAt: 0, trialsInFlight: 0 }
      circuits.set(key, circuit)
    }
    const state = refresh(circuit, now)
    if (state === 'open') throw refusal(key, circuit.openedAt + coolDownMs - now)
    if (state === 'half-open') {
      if (circuit.trialsInFlight >= halfOpenMaxCalls) throw refusal(key, 0)
      circuit.trialsInFlight += 1
      return true
    }
    return false
  }

  /** After a call. `failed` undefined means neither a success nor a failure (the caller aborted). */
  const settle = (key: string, trial: boolean, failed: boolean | undefined): void => {
    const circuit = circuits.get(key)
    if (circuit === undefined) return
    const now = Date.now()
    if (trial) circuit.trialsInFlight = Math.max(0, circuit.trialsInFlight - 1)
    if (failed === true) {
      if (trial) {
        if (circuit.state === 'half-open') open(circuit, now)
      } else if (circuit.state === 'closed') {
        circuit.failures = circuit.failures.filter((at) => now - at < windowMs)
        circuit.failures.push(now)
        if (circuit.failures.length >= failureThreshold) open(circuit, now)
      }
    } else if (failed === false && trial && circuit.state === 'half-open') {
      circuit.state = 'closed'
      circuit.failures = []
    }
    if (circuit.state === 'closed' && circuit.failures.length === 0) circuits.delete(key)
  }

  const guard = async (url: URL, run: () => Promise<Response>, signal: AbortSignal | undefined): Promise<Response> => {
    const key = keyOf(url)
    const trial = admit(key)
    let failed: boolean | undefined
    try {
      const response = await run()
      failed = isFailure(response)
      return response
    } catch (error) {
      failed = signal?.aborted === true ? undefined : isFailure(error)
      throw error
    } finally {
      settle(key, trial, failed)
    }
  }

  const state = (key: string): CircuitState => {
    const circuit = circuits.get(key)
    return circuit === undefined ? 'closed' : refresh(circuit, Date.now())
  }

  const states = (): Record<string, CircuitState> => {
    const now = Date.now()
    const result: Record<string, CircuitState> = {}
    for (const [key, circuit] of circuits) result[key] = refresh(circuit, now)
    return result
  }

  return { guard, state, states }
}
