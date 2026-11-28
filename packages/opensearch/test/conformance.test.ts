import { after, describe } from 'node:test'
import { runSearchConformance } from '@factoria-js/search/conformance'
import { opensearch } from '../src/index.ts'
import { startEngine, unavailable } from './engine.ts'
import type { Engine } from './engine.ts'

const skip = await unavailable()
let engine: Promise<Engine> | undefined

after(async () => {
  if (engine !== undefined) await (await engine.catch(() => undefined))?.stop()
})

describe('opensearch driver', { skip }, () => {
  runSearchConformance({
    name: 'opensearch',
    driver: async () => {
      engine ??= startEngine()
      return opensearch({ node: (await engine).node })
    },
  })
})
