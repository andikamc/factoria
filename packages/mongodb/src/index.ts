import type { Model, ModelDefinition, Schema } from './contracts.ts'
import { bindModel } from './manager.ts'

export type * from './contracts.ts'
export { field } from './fields.ts'
export { createMongoManager } from './manager.ts'
export { mongo } from './plugin.ts'

/** Declares a typed document collection; bind it to a manager with `manager.model(definition)`. */
export function defineDocument<S extends Schema>(name: string, schema: S): ModelDefinition<S> {
  return {
    name,
    schema,
    bind: (manager): Model<S> => bindModel(manager, name, schema),
  }
}
