import { after, describe } from 'node:test'
import { runSearchConformance } from '@factoria-js/search/conformance'
import { typesense } from '../src/index.ts'
import { API_KEY, startEngine, unavailable } from './engine.ts'
import type { Engine } from './engine.ts'

const skip = await unavailable()
let engine: Promise<Engine> | undefined

after(async () => {
  if (engine !== undefined) await (await engine.catch(() => undefined))?.stop()
})

describe('typesense driver', { skip }, () => {
  runSearchConformance({
    name: 'typesense',
    driver: async () => {
      engine ??= startEngine()
      return typesense({ host: (await engine).host, apiKey: API_KEY })
    },
  })
})
