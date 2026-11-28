import { createApp } from '@factoria-js/core'
import { createHttpServer } from '@factoria-js/http'
import config from '../factoria.config.ts'

const app = createApp(config)
await app.run()
const server = await createHttpServer(app)
const address = await server.listen()
app.logger.info(`listening on port ${address.port}`)
// SIGTERM/SIGINT: /health/ready turns 503, in-flight requests finish, then the process exits.
app.handleSignals()
