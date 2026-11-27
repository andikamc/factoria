import { definePlugin } from '@factoria/core'
import type { ImageOptimizer, ImageOptimizerOptions } from './contracts.ts'
import { createImageOptimizer } from './optimize.ts'

declare module '@factoria/core' {
  interface ContainerBindings {
    imageOptimizer: ImageOptimizer
  }
}

const imageOptimizerPlugin = definePlugin<ImageOptimizerOptions>({
  name: '@factoria/image-optimizer',
  register({ container, config, logger }) {
    container.singleton('imageOptimizer', () => createImageOptimizer({ logger, ...config }))
  },
})

/**
 * The `@factoria/image-optimizer` plugin: binds the `imageOptimizer` service. Invalid options throw right here.
 */
export function imageOptimizer(options: ImageOptimizerOptions = {}) {
  // Fails fast on bad options; the service itself is made in register().
  createImageOptimizer(options)
  return imageOptimizerPlugin(options)
}
