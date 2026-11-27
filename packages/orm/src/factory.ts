import type { AttributesOf, Factory, FactoryContext, ModelCtor, ModelInstance, QueryClient } from './contracts.ts'

type Defaults<M extends ModelCtor> = (context: FactoryContext) => Partial<AttributesOf<M>>

function build<M extends ModelCtor>(model: M, defaults: Defaults<M>, state: Partial<AttributesOf<M>>, counter: { value: number }): Factory<M> {
  const make = (overrides: Partial<AttributesOf<M>> = {}): InstanceType<M> => {
    const values = { ...defaults({ sequence: ++counter.value }), ...state, ...overrides }
    const instance = new model() as InstanceType<M> & ModelInstance
    return instance.merge(values as Readonly<Record<string, unknown>>) as InstanceType<M>
  }
  return {
    make,
    async create(overrides, client?: QueryClient) {
      return (await (make(overrides) as InstanceType<M> & ModelInstance).save(client)) as InstanceType<M>
    },
    async createMany(count, overrides, client?: QueryClient) {
      const created: InstanceType<M>[] = []
      for (let index = 0; index < count; index++) created.push((await (make(overrides) as InstanceType<M> & ModelInstance).save(client)) as InstanceType<M>)
      return created
    },
    state: (next) => build(model, defaults, { ...state, ...next }, counter),
  }
}

/**
 * A model factory for tests and seeders. `defaults` receives a sequence number so
 * unique columns stay unique: `defineFactory(User, ({ sequence }) => ({ email: \`user\${sequence}@test\` }))`.
 */
export function defineFactory<M extends ModelCtor>(model: M, defaults: Defaults<M>): Factory<M> {
  return build(model, defaults, {}, { value: 0 })
}
