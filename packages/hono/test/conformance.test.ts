import { runHttpConformance } from '@factoria-js/http/conformance'
import { hono } from '../src/index.ts'

// the Hono driver must pass the whole HTTP conformance suite.
runHttpConformance({ driver: () => hono() })
