import { defineRoutes } from '@factoria-js/http'

export default defineRoutes((router) => {
  router.get('/ping', () => 'pong')
})
