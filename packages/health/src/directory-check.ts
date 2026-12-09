import { stat } from '@factoria-js/support/fs/promises'
import type { HealthCheckFunction } from './contracts.ts'

/**
 * A readiness check that passes when `path` exists and is a directory, for example a views folder
 * missing from the image. The failure message names the path.
 */
export function directoryCheck(path: string): HealthCheckFunction {
  return async () => {
    try {
      const info = await stat(path)
      return info.isDirectory() ? { ok: true } : { ok: false, message: `${path} is not a directory` }
    } catch {
      return { ok: false, message: `${path} does not exist` }
    }
  }
}
