import { defineRoutes, staticFile } from '@factoria-js/http'
import { home } from './controllers/home.ts'
import { postsController } from './controllers/post.ts'
import { shareLayoutData } from './middleware/share-layout-data.ts'

/**
 * Every route of the app. `fct route:list` prints them with their names and middleware.
 * - a single route: `router.get(path, handler)`;
 * - a controller groups a resource under one prefix and names its routes (`posts.index`, `posts.store`, …);
 * - a group applies middleware (or a prefix) to everything inside it.
 */
export default defineRoutes((router) => {
  router.get('/ping', () => 'pong')
  // The client helpers of layouts/app.tpl.html, served from public/ in the project root.
  router.get('/app.js', () => staticFile('public', 'app.js', { contentType: 'text/javascript; charset=utf-8' }))
  router.group({ use: [shareLayoutData] }, (pages) => {
    pages.get('/', home)
    pages.controller(postsController)
  })
})
