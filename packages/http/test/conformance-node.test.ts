import { node } from '../src/index.ts'
import { runHttpConformance } from '../src/conformance/index.ts'

// CI entry: the built-in node driver must pass the whole HTTP conformance suite.
runHttpConformance({ driver: () => node() })
