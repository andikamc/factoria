import { schema } from '@factoria-js/validator'
import type { Infer } from '@factoria-js/validator'

/**
 * What the post form may send. A field not listed here is dropped, so a request cannot set `id` or
 * `createdAt`. Form fields arrive as strings: `coerceBoolean` reads the checkbox ("1" when ticked).
 */
export const postInput = schema.object({
  title: schema.string().trim().min(3).max(120),
  body: schema.string().trim().min(1),
  publish: schema.coerceBoolean().optional().default(false),
})

export type PostInput = Infer<typeof postInput>
