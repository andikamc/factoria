import { defineRoutes } from '@factoria/http'

export default defineRoutes((router) => {
  router.get('/ping', () => 'pong')
})
