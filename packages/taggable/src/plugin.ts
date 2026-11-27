import { definePlugin } from '@factoria/core'
import { createTags } from './service.ts'

const taggablePlugin = definePlugin({
  name: '@factoria/taggable',
  register({ container }) {
    container.singleton('tags', () => createTags(() => container.make('db')))
  },
})

/**
 * The `@factoria/taggable` plugin: binds `tags` (the tagging service) over the `'db'` binding.
 * Run `tagsMigration()` first. Needs `database()` in the plugins array.
 */
export function taggable() {
  return taggablePlugin()
}
