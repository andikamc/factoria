import { runHttpConformance } from '@factoria-js/http/conformance'
import { fastify } from '../src/index.ts'

// the Fastify driver must pass the whole HTTP conformance suite.
runHttpConformance({ driver: () => fastify() })
